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
import memory from "./memory";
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

const user = (text: string) => ({ role: "user", content: text });
const run = {
	steps: [{ stepNumber: 0, text: "hi", toolCalls: [], toolResults: [], toolErrors: [], finishReason: "stop" }],
	usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
	finishReason: "stop",
};

const remember = (db: TestDb, params: Record<string, unknown>, input?: unknown) =>
	runBlock(memory, {
		params: { database: "db", threadId: "chat-1", ...params },
		input,
		ctx: { integrations: { db: db.fake } },
	});

async function count(db: TestDb, table: string) {
	if (db.variant === "MongoDB") return ((await db.fake.client.raw()) as Db).collection(table).countDocuments();
	const [row] = (await db.fake.client.raw(`SELECT COUNT(*) AS n FROM ${table}`)) as { n: number }[];
	return Number(row?.n);
}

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

		it("saves a conversation and loads it back as it was", async () => {
			const tablePrefix = freshPrefix();
			await migrate(db(), { tablePrefix });
			const messages = [
				user("Where is A-17?"),
				{
					role: "assistant",
					content: [{ type: "tool-call", toolCallId: "c1", toolName: "get_order", input: { id: "A-17" } }],
				},
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "c1",
							toolName: "get_order",
							output: { type: "json", value: { status: "shipped", "ü-note": "naïve ✓" } },
						},
					],
				},
				{ role: "assistant", content: [{ type: "text", text: "It shipped." }] },
			];
			const saved = await remember(db(), { tablePrefix, resourceId: "u1" }, { op: "save", messages, run });
			expect(saved.error).toBeUndefined();
			expect(saved.output).toEqual({ threadId: "chat-1", saved: 4 });

			const loaded = await remember(db(), { tablePrefix, resourceId: "u1" }, { op: "load" });
			expect(loaded.output).toEqual(messages);
			// the newest two: the tool result would lead without its call, so it is dropped
			const lastTwo = await remember(db(), { tablePrefix, operation: "load", lastN: 2 });
			expect(lastTwo.output).toEqual([messages[3]]);
			// another resource sees nothing and cannot write
			const other = await remember(db(), { tablePrefix, resourceId: "u2", operation: "load" });
			expect(other.output).toEqual([]);
			const steal = await remember(db(), { tablePrefix, resourceId: "u2" }, { op: "save", messages, run });
			expect(steal.error?.message).toBe("thread 'chat-1' belongs to another resource");
			expect(await count(db(), `${tablePrefix}messages`)).toBe(4);
		});

		it("saves a summary flagged in meta, and loads from the latest one", async () => {
			const tablePrefix = freshPrefix();
			await migrate(db(), { tablePrefix });
			const summary = (n: number) => user(`Summary of the earlier conversation:\nsummary ${n}`);
			const save = (input: object) => remember(db(), { tablePrefix }, { op: "save", run, ...input });
			await save({ messages: [user("1"), user("2")] });
			await save({ messages: [user("3")], persist: [summary(1)] });
			// on its own, from the Summary param
			const own = await remember(db(), { tablePrefix, operation: "save", messages: [user("4")], summary: [summary(2)] });
			expect(own.output).toEqual({ threadId: "chat-1", saved: 2 });
			await save({ messages: [user("5")] });

			const load = (extra: object) => remember(db(), { tablePrefix, operation: "load", ...extra });
			expect((await load({})).output).toEqual([summary(2), user("4"), user("5")]);
			expect((await load({ strategy: "token budget", tokenBudget: 100_000 })).output).toEqual([
				summary(2),
				user("4"),
				user("5"),
			]);
			expect(((await load({ fromSummary: false })).output as unknown[]).length).toBe(7);
			// a thread with no summary loads as before
			const fresh = await remember(db(), { tablePrefix, threadId: "chat-2" }, { op: "save", messages: [user("x")], run });
			expect(fresh.error).toBeUndefined();
			expect((await load({ threadId: "chat-2" })).output).toEqual([user("x")]);
		});

		it("keeps every batch in order when saves to one thread run at once", async () => {
			const tablePrefix = freshPrefix();
			await migrate(db(), { tablePrefix });
			const batches = Array.from({ length: 10 }, (_, b) => ["a", "b", "c"].map((x) => user(`${b}${x}`)));
			const results = await Promise.all(
				batches.map((messages) => remember(db(), { tablePrefix }, { op: "save", messages, run })),
			);
			expect(results.map((r) => r.error)).toEqual(Array(10).fill(undefined));

			const loaded = (await remember(db(), { tablePrefix, operation: "load", lastN: 1000 })).output as {
				content: string;
			}[];
			expect(loaded).toHaveLength(30);
			// each batch is three neighbours, a then b then c
			for (let i = 0; i < 30; i += 3) {
				const batch = loaded[i]!.content[0];
				expect(loaded.slice(i, i + 3).map((m) => m.content)).toEqual([`${batch}a`, `${batch}b`, `${batch}c`]);
			}
			expect(new Set(loaded.map((m) => m.content)).size).toBe(30);
		});

		it("saves runs only once the runs table exists", async () => {
			const tablePrefix = freshPrefix();
			await migrate(db(), { tablePrefix });
			const save = () => remember(db(), { tablePrefix, saveRuns: true }, { op: "save", messages: [user("hi")], run });

			const refused = await save();
			expect(refused.error?.message).toBe(
				`the runs table ${tablePrefix}runs does not exist: run Memory Migration with Include runs table on, or turn Save runs off`,
			);
			// nothing was half written
			expect(await count(db(), `${tablePrefix}messages`)).toBe(0);

			await migrate(db(), { tablePrefix, includeRuns: true });
			expect((await save()).error).toBeUndefined();
			expect(await count(db(), `${tablePrefix}runs`)).toBe(1);
			// Save runs off writes no run
			await remember(db(), { tablePrefix }, { op: "save", messages: [user("again")], run });
			expect(await count(db(), `${tablePrefix}runs`)).toBe(1);
			expect(await count(db(), `${tablePrefix}messages`)).toBe(2);
		});

		it("says to run the migration when nothing was migrated", async () => {
			const tablePrefix = freshPrefix();
			const r = await remember(db(), { tablePrefix, operation: "load" });
			if (variant === "MongoDB") expect(r.output).toEqual([]);
			else expect(r.error?.message).toStartWith(`the memory tables with prefix '${tablePrefix}' are missing`);
		});
	});
}
