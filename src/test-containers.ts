// Real databases in Docker for the `*.containers.test.ts` files (CONTAINERS=1 only).
// The approach of Fluxify's packages/adapters/containerTestHelpers.ts: remove a stale
// container by name, pull, start on a random host port (retried: ports collide),
// poll until the service answers queries, and always remove it afterwards.
// It drives the docker CLI, so no Docker client package is needed.
import { $, SQL } from "bun";
import { MongoClient } from "mongodb";
import mysql from "mysql2/promise";

export const containersEnabled = process.env.CONTAINERS === "1";

const randomPort = () => 20_000 + Math.floor(Math.random() * 35_000);

async function startContainer(o: {
	name: string;
	image: string;
	port: number;
	env: Record<string, string>;
	args?: string[];
	/** resolves once the service answers; throws while it does not yet */
	ready: (port: number) => Promise<unknown>;
}) {
	await $`docker rm -f ${o.name}`.quiet().nothrow();
	if ((await $`docker image inspect ${o.image}`.quiet().nothrow()).exitCode !== 0)
		await $`docker pull ${o.image}`.quiet();
	const env = Object.entries(o.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	let port = 0;
	let lastError = "";
	for (let attempt = 0; attempt < 3 && !port; attempt++) {
		const p = randomPort();
		const r =
			await $`docker run -d --name ${o.name} -p ${p}:${o.port} ${env} ${o.image} ${o.args ?? []}`
				.quiet()
				.nothrow();
		if (r.exitCode === 0) port = p;
		else {
			lastError = r.stderr.toString();
			await $`docker rm -f ${o.name}`.quiet().nothrow();
		}
	}
	if (!port) throw new Error(`could not start ${o.image}: ${lastError}`);
	const stop = async () => void (await $`docker rm -f ${o.name}`.quiet().nothrow());
	// a container that accepts TCP is not yet a database that accepts queries
	for (let i = 0; ; i++) {
		try {
			await o.ready(port);
			return { port, stop };
		} catch (error) {
			if (i >= 180) {
				await stop();
				throw error;
			}
			await Bun.sleep(500);
		}
	}
}

const PASSWORD = "memory-test-pw";

/** what `ctx.integrations` hands the block: the variant, and an adapter with the real `raw` */
export type TestDb = {
	variant: "PostgreSQL" | "MySQL" | "MongoDB";
	fake: { kind: string; client: { raw: (q?: unknown, params?: unknown[]) => Promise<unknown> } };
	stop: () => Promise<void>;
};

/** PostgreSQL through Bun's SQL, as Fluxify's adapter queries it */
export async function startPostgres(): Promise<TestDb> {
	let sql: SQL | undefined;
	const c = await startContainer({
		name: "fluxify-ai-memory-pg",
		image: "postgres:17-alpine",
		port: 5432,
		env: { POSTGRES_PASSWORD: PASSWORD },
		ready: async (port) => {
			sql ??= new SQL(`postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`);
			await sql`SELECT 1`;
		},
	});
	const db = sql as SQL;
	return {
		variant: "PostgreSQL",
		fake: {
			kind: "database/PostgreSQL",
			client: { raw: async (q, params = []) => [...(await db.unsafe(q as string, params))] },
		},
		stop: async () => {
			await db.close();
			await c.stop();
		},
	};
}

/** MySQL through mysql2, with `$n` placeholders mapped to `?` as Fluxify's adapter does */
export async function startMysql(): Promise<TestDb> {
	let pool: mysql.Pool | undefined;
	const c = await startContainer({
		name: "fluxify-ai-memory-mysql",
		image: "mysql:8.4",
		port: 3306,
		env: { MYSQL_ROOT_PASSWORD: PASSWORD, MYSQL_DATABASE: "memory" },
		ready: async (port) => {
			pool ??= mysql.createPool({
				uri: `mysql://root:${PASSWORD}@127.0.0.1:${port}/memory`,
				connectionLimit: 20,
				timezone: "Z",
				// a throwaway local container: fetching its key over plain TCP is fine here
				allowPublicKeyRetrieval: true,
			});
			await pool.query("SELECT 1");
		},
	});
	const db = pool as mysql.Pool;
	return {
		variant: "MySQL",
		fake: {
			kind: "database/MySQL",
			client: {
				raw: async (q, params = []) => {
					const ordered: unknown[] = [];
					const text = (q as string).replace(/\$(\d+)/g, (_, n) => {
						ordered.push(params[Number(n) - 1]);
						return "?";
					});
					const [rows] = await db.query(text, ordered);
					return rows;
				},
			},
		},
		stop: async () => {
			await db.end();
			await c.stop();
		},
	};
}

/** MongoDB, standalone; `raw()` is the driver's Db, as Fluxify's adapter hands it out */
export async function startMongo(): Promise<TestDb> {
	let client: MongoClient | undefined;
	const c = await startContainer({
		name: "fluxify-ai-memory-mongo",
		image: "mongo:8",
		port: 27017,
		env: {},
		ready: async (port) => {
			// a client whose first connect failed stays closed ("Topology is closed"): start anew
			await client?.close().catch(() => {});
			client = new MongoClient(`mongodb://127.0.0.1:${port}`, { serverSelectionTimeoutMS: 1000 });
			await client.db("admin").command({ ping: 1 });
		},
	});
	const mongo = client as MongoClient;
	const db = mongo.db("memory");
	return {
		variant: "MongoDB",
		fake: { kind: "database/MongoDB", client: { raw: async () => db } },
		stop: async () => {
			await mongo.close();
			await c.stop();
		},
	};
}

/** a table prefix no other test uses */
export const freshPrefix = () => `t${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}_`;
