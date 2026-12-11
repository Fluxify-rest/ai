import { type BlockContext, param } from "@fluxify/sdk/blocks";
import type { DatabaseAdapter } from "@fluxify/sdk/integrations";
import type { Db } from "mongodb";

// The memory tables, shared by Memory and Memory Migration. SQL goes through the
// adapter's `raw` with `$n` placeholders (the MySQL adapter maps them to `?`), so it
// joins a transaction a DB Transaction block opened. MongoDB's `raw()` is the driver's Db.

export const SCHEMA_VERSION = 1;
export const PREFIX_PATTERN = "^[a-z][a-z0-9_]{0,39}$";

export const storeParams = {
	database: param.integration({
		kind: "database",
		variants: ["PostgreSQL", "MySQL", "MongoDB"],
		label: "Database",
		required: true,
	}),
	tablePrefix: param.string({
		label: "Table prefix",
		description: "Lowercase letters, digits and _: <prefix>threads, <prefix>messages…",
		default: "ai_",
		pattern: PREFIX_PATTERN,
	}),
};

export type Dialect = "PostgreSQL" | "MySQL" | "MongoDB";
export type Tables = ReturnType<typeof tableNames>;

export function tableNames(prefix: string) {
	// the names go into SQL as they are, so they are checked here too, not only by the param
	if (!new RegExp(PREFIX_PATTERN).test(prefix))
		throw new Error(`table prefix '${prefix}' must match ${PREFIX_PATTERN}`);
	return {
		threads: `${prefix}threads`,
		messages: `${prefix}messages`,
		runs: `${prefix}runs`,
		version: `${prefix}schema_version`,
	};
}

/** the database integration and which kind it is */
export async function openStore(ctx: BlockContext, id: string) {
	const { variant, client } = await ctx.integrations.connection(id);
	if (variant !== "PostgreSQL" && variant !== "MySQL" && variant !== "MongoDB")
		throw new Error(`memory needs PostgreSQL, MySQL or MongoDB, not ${variant}`);
	return { dialect: variant as Dialect, db: client as DatabaseAdapter };
}

export const mongo = (db: DatabaseAdapter) => db.raw() as Promise<Db>;

/** one migration statement: its text (what a dry run returns) and how to run it */
export type Statement = { text: string; run: (db: DatabaseAdapter) => Promise<unknown> };

const sql = (text: string): Statement => ({ text, run: (db) => db.raw(text) });

function postgres(t: Tables, runs: boolean): Statement[] {
	const ts = "TIMESTAMPTZ NOT NULL DEFAULT now()";
	const thread = `thread_id VARCHAR(255) NOT NULL REFERENCES ${t.threads} (id) ON DELETE CASCADE`;
	return [
		`CREATE TABLE IF NOT EXISTS ${t.threads} (id VARCHAR(255) PRIMARY KEY, resource_id VARCHAR(255), meta JSONB, created_at ${ts}, updated_at ${ts})`,
		`CREATE INDEX IF NOT EXISTS ${t.threads}_resource_id ON ${t.threads} (resource_id)`,
		`CREATE TABLE IF NOT EXISTS ${t.messages} (id VARCHAR(36) PRIMARY KEY, ${thread}, seq INTEGER NOT NULL, role VARCHAR(32) NOT NULL, content JSONB NOT NULL, meta JSONB, created_at ${ts}, UNIQUE (thread_id, seq))`,
		...(runs
			? [
					`CREATE TABLE IF NOT EXISTS ${t.runs} (id VARCHAR(36) PRIMARY KEY, ${thread}, steps JSONB NOT NULL, usage JSONB, finish_reason VARCHAR(32), meta JSONB, created_at ${ts})`,
					`CREATE INDEX IF NOT EXISTS ${t.runs}_thread_id ON ${t.runs} (thread_id, created_at)`,
				]
			: []),
		`CREATE TABLE IF NOT EXISTS ${t.version} (version INTEGER NOT NULL)`,
		`INSERT INTO ${t.version} (version) SELECT ${SCHEMA_VERSION} WHERE NOT EXISTS (SELECT 1 FROM ${t.version})`,
	].map(sql);
}

function mysql(t: Tables, runs: boolean): Statement[] {
	const ts = "TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)";
	const fk = (table: string) =>
		`CONSTRAINT ${table}_thread FOREIGN KEY (thread_id) REFERENCES ${t.threads} (id) ON DELETE CASCADE`;
	return [
		`CREATE TABLE IF NOT EXISTS ${t.threads} (id VARCHAR(255) NOT NULL PRIMARY KEY, resource_id VARCHAR(255) NULL, meta JSON NULL, created_at ${ts}, updated_at ${ts}, INDEX ${t.threads}_resource_id (resource_id))`,
		`CREATE TABLE IF NOT EXISTS ${t.messages} (id VARCHAR(36) NOT NULL PRIMARY KEY, thread_id VARCHAR(255) NOT NULL, seq INT NOT NULL, role VARCHAR(32) NOT NULL, content JSON NOT NULL, meta JSON NULL, created_at ${ts}, UNIQUE KEY ${t.messages}_thread_seq (thread_id, seq), ${fk(t.messages)})`,
		...(runs
			? [
					// `usage` is a reserved word in MySQL
					`CREATE TABLE IF NOT EXISTS ${t.runs} (id VARCHAR(36) NOT NULL PRIMARY KEY, thread_id VARCHAR(255) NOT NULL, steps JSON NOT NULL, \`usage\` JSON NULL, finish_reason VARCHAR(32) NULL, meta JSON NULL, created_at ${ts}, INDEX ${t.runs}_thread_id (thread_id, created_at), ${fk(t.runs)})`,
				]
			: []),
		`CREATE TABLE IF NOT EXISTS ${t.version} (version INT NOT NULL)`,
		`INSERT INTO ${t.version} (version) SELECT ${SCHEMA_VERSION} FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM ${t.version})`,
	].map(sql);
}

function mongodb(t: Tables, runs: boolean): Statement[] {
	const collection = (name: string): Statement => ({
		text: `db.createCollection("${name}")`,
		run: async (adapter) => {
			const db = await mongo(adapter);
			if (await db.listCollections({ name }, { nameOnly: true }).hasNext()) return;
			// another migration may create it between the check and here
			await db.createCollection(name).catch((e) => {
				if (e?.codeName !== "NamespaceExists") throw e;
			});
		},
	});
	const index = (name: string, keys: Record<string, 1>, unique = false): Statement => ({
		text: `db.${name}.createIndex(${JSON.stringify(keys)}${unique ? ", { unique: true }" : ""})`,
		run: async (adapter) => (await mongo(adapter)).collection(name).createIndex(keys, { unique }),
	});
	return [
		collection(t.threads),
		index(t.threads, { resource_id: 1 }),
		collection(t.messages),
		index(t.messages, { thread_id: 1, seq: 1 }, true),
		...(runs ? [collection(t.runs), index(t.runs, { thread_id: 1, created_at: 1 })] : []),
		collection(t.version),
		{
			text: `db.${t.version}.updateOne({ _id: "memory" }, { $setOnInsert: { version: ${SCHEMA_VERSION} } }, { upsert: true })`,
			run: async (adapter) =>
				(await mongo(adapter))
					.collection<{ _id: string; version: number }>(t.version)
					.updateOne(
						{ _id: "memory" },
						{ $setOnInsert: { version: SCHEMA_VERSION } },
						{ upsert: true },
					),
		},
	];
}

/** every statement of the migration; each one is safe to run again */
export function migration(dialect: Dialect, t: Tables, runs: boolean): Statement[] {
	if (dialect === "PostgreSQL") return postgres(t, runs);
	if (dialect === "MySQL") return mysql(t, runs);
	return mongodb(t, runs);
}
