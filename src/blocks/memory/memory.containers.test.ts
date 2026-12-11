// Memory and Memory Migration against real PostgreSQL, MySQL and MongoDB.
// Needs Docker; runs only with CONTAINERS=1 (`bun run test:containers`).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { Db } from "mongodb";
import {
	containersEnabled,
	freshPrefix,
	startMongo,
	startMysql,
	startPostgres,
	type TestDb,
} from "../../test-containers";
import migration from "./migration";

const starters = { PostgreSQL: startPostgres, MySQL: startMysql, MongoDB: startMongo };
const dbs: Partial<Record<keyof typeof starters, TestDb>> = {};

beforeAll(async () => {
	if (!containersEnabled) return;
	const started = await Promise.allSettled(Object.values(starters).map((start) => start()));
	for (const r of started) if (r.status === "fulfilled") dbs[r.value.variant] = r.value;
	const failed = started.find((r) => r.status === "rejected");
	if (failed) throw failed.reason;
}, 300_000);

afterAll(async () => {
	await Promise.all(Object.values(dbs).map((db) => db.stop()));
});

/** the memory tables (collections) with this prefix that exist */
async function tables(db: TestDb, prefix: string): Promise<string[]> {
	if (db.variant === "MongoDB") {
		const mongo = (await db.fake.client.raw()) as Db;
		const found = await mongo.listCollections({}, { nameOnly: true }).toArray();
		return found.map((c) => c.name).filter((n) => n.startsWith(prefix)).sort();
	}
	const schema = db.variant === "MySQL" ? "DATABASE()" : "current_schema()";
	const rows = (await db.fake.client.raw(
		`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ${schema} AND table_name LIKE $1`,
		[`${prefix}%`],
	)) as { name: string }[];
	return rows.map((r) => r.name).sort();
}

async function versions(db: TestDb, prefix: string): Promise<number[]> {
	if (db.variant === "MongoDB") {
		const mongo = (await db.fake.client.raw()) as Db;
		const docs = await mongo.collection(`${prefix}schema_version`).find().toArray();
		return docs.map((d) => d.version);
	}
	const rows = (await db.fake.client.raw(`SELECT version FROM ${prefix}schema_version`)) as {
		version: number;
	}[];
	return rows.map((r) => Number(r.version));
}

const migrate = (db: TestDb, params: Record<string, unknown>) =>
	runBlock(migration, {
		params: { database: "db", ...params },
		ctx: { integrations: { db: db.fake } },
	});

for (const variant of Object.keys(starters) as (keyof typeof starters)[]) {
	describe.skipIf(!containersEnabled)(variant, () => {
		const db = () => dbs[variant] as TestDb;

		it("migrates, and migrating again changes nothing", async () => {
			const prefix = freshPrefix();
			const first = await migrate(db(), { tablePrefix: prefix });
			expect(first.error).toBeUndefined();
			const second = await migrate(db(), { tablePrefix: prefix });
			expect(second.error).toBeUndefined();
			expect(second.output).toEqual(first.output);
			expect(await tables(db(), prefix)).toEqual(
				[`${prefix}messages`, `${prefix}schema_version`, `${prefix}threads`].sort(),
			);
			expect(await versions(db(), prefix)).toEqual([1]);
		});

		it("creates nothing on a dry run", async () => {
			const prefix = freshPrefix();
			const r = await migrate(db(), { tablePrefix: prefix, dryRun: true, includeRuns: true });
			expect(r.error).toBeUndefined();
			expect((r.output as { statements: string[] }).statements.length).toBeGreaterThan(4);
			expect(await tables(db(), prefix)).toEqual([]);
		});

		it("adds the runs table on a later run with it turned on", async () => {
			const prefix = freshPrefix();
			await migrate(db(), { tablePrefix: prefix });
			expect(await tables(db(), prefix)).not.toContain(`${prefix}runs`);
			const r = await migrate(db(), { tablePrefix: prefix, includeRuns: true });
			expect(r.error).toBeUndefined();
			expect(await tables(db(), prefix)).toContain(`${prefix}runs`);
			expect(await versions(db(), prefix)).toEqual([1]);
		});
	});
}
