import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import migration from "./migration";

/** a SQL adapter that records every statement */
function sqlDb(variant: "PostgreSQL" | "MySQL") {
	const ran: string[] = [];
	const client = { raw: async (q: string) => (ran.push(q), []) };
	return { ran, ctx: { integrations: { db: { kind: `database/${variant}`, client } } } };
}

/** a MongoDB adapter whose Db records what it was asked; `existing` collections are there already */
function mongoDb(existing: string[] = []) {
	const ran: string[] = [];
	const db = {
		listCollections: ({ name }: { name: string }) => ({
			hasNext: async () => existing.includes(name),
		}),
		createCollection: async (name: string) => ran.push(`create ${name}`),
		collection: (name: string) => ({
			createIndex: async (keys: object, o: object) =>
				ran.push(`index ${name} ${JSON.stringify(keys)} ${JSON.stringify(o)}`),
			updateOne: async (filter: object, update: object, o: object) =>
				ran.push(`updateOne ${name} ${JSON.stringify([filter, update, o])}`),
		}),
	};
	const client = { raw: async () => db };
	return { ran, ctx: { integrations: { db: { kind: "database/MongoDB", client } } } };
}

it("lists the PostgreSQL statements without running them on a dry run", async () => {
	const { ran, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(migration, { params: { database: "db", dryRun: true }, ctx });
	expect(r.error).toBeUndefined();
	expect(ran).toEqual([]);
	const { statements, dryRun } = r.output as { statements: string[]; dryRun: boolean };
	expect(dryRun).toBe(true);
	expect(statements).toHaveLength(5);
	expect(statements[0]).toStartWith("CREATE TABLE IF NOT EXISTS ai_threads (id VARCHAR(255) PRIMARY KEY");
	expect(statements[2]).toContain("UNIQUE (thread_id, seq)");
	expect(statements.join("\n")).not.toContain("ai_runs");
	expect(statements.at(-1)).toBe(
		"INSERT INTO ai_schema_version (version) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM ai_schema_version)",
	);
});

it("runs every statement, in order", async () => {
	const { ran, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(migration, { params: { database: "db" }, ctx });
	expect(ran).toEqual((r.output as { statements: string[] }).statements);
	expect(r.output).toMatchObject({ dryRun: false });
});

it("adds the runs table when asked, with the prefix", async () => {
	const { ran, ctx } = sqlDb("PostgreSQL");
	await runBlock(migration, { params: { database: "db", tablePrefix: "bot_", includeRuns: true }, ctx });
	expect(ran.filter((s) => s.includes("bot_runs"))).toEqual([
		expect.stringContaining("CREATE TABLE IF NOT EXISTS bot_runs"),
		"CREATE INDEX IF NOT EXISTS bot_runs_thread_id ON bot_runs (thread_id, created_at)",
	]);
	expect(ran.every((s) => !s.includes(" ai_"))).toBe(true);
});

it("writes MySQL's own DDL", async () => {
	const { ran, ctx } = sqlDb("MySQL");
	await runBlock(migration, { params: { database: "db", includeRuns: true }, ctx });
	const all = ran.join("\n");
	expect(all).toContain("content JSON NOT NULL");
	expect(all).toContain("UNIQUE KEY ai_messages_thread_seq (thread_id, seq)");
	expect(all).toContain("`usage` JSON NULL");
	expect(all).not.toContain("JSONB");
	expect(ran.at(-1)).toContain("FROM DUAL WHERE NOT EXISTS");
});

it("creates the missing MongoDB collections and the indexes", async () => {
	const { ran, ctx } = mongoDb(["ai_threads"]);
	const r = await runBlock(migration, { params: { database: "db", includeRuns: true }, ctx });
	expect(r.error).toBeUndefined();
	expect(ran).toEqual([
		'index ai_threads {"resource_id":1} {"unique":false}',
		"create ai_messages",
		'index ai_messages {"thread_id":1,"seq":1} {"unique":true}',
		"create ai_runs",
		'index ai_runs {"thread_id":1,"created_at":1} {"unique":false}',
		"create ai_schema_version",
		'updateOne ai_schema_version [{"_id":"memory"},{"$setOnInsert":{"version":1}},{"upsert":true}]',
	]);
	expect((r.output as { statements: string[] }).statements).toEqual([
		'db.createCollection("ai_threads")',
		'db.ai_threads.createIndex({"resource_id":1})',
		'db.createCollection("ai_messages")',
		'db.ai_messages.createIndex({"thread_id":1,"seq":1}, { unique: true })',
		'db.createCollection("ai_runs")',
		'db.ai_runs.createIndex({"thread_id":1,"created_at":1})',
		'db.createCollection("ai_schema_version")',
		'db.ai_schema_version.updateOne({ _id: "memory" }, { $setOnInsert: { version: 1 } }, { upsert: true })',
	]);
});

it("refuses a prefix that is not a plain name", async () => {
	const { ran, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(migration, {
		params: { database: "db", tablePrefix: "x; DROP TABLE users; --" },
		ctx,
	});
	expect(r.error?.message).toContain("must match");
	expect(ran).toEqual([]);
});
