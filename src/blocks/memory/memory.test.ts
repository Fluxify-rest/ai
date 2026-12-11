import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { RunRecord } from "../../lib/memory";
import memory from "./memory";

type Call = { q: string; params: unknown[] };

/** a SQL adapter that records every statement and answers with `answer` */
function sqlDb(variant: "PostgreSQL" | "MySQL", answer: (c: Call) => unknown = () => []) {
	const calls: Call[] = [];
	const client = {
		raw: async (q: string, params: unknown[] = []) => {
			const call = { q, params };
			calls.push(call);
			return answer(call);
		},
	};
	return { calls, ctx: { integrations: { db: { kind: `database/${variant}`, client } } } };
}

const user = (text: string) => ({ role: "user", content: text });
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const run: RunRecord = {
	steps: [],
	usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as RunRecord["usage"],
	finishReason: "stop",
};

const params = (extra: Record<string, unknown> = {}) => ({ database: "db", threadId: "chat-1", ...extra });

it("loads the newest messages, oldest first, for the Agent", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL", () => [
		{ seq: 3, content: reply("3") },
		{ seq: 2, content: JSON.stringify(user("2")) }, // MySQL can hand JSON back as text
	]);
	const r = await runBlock(memory, { params: params({ lastN: 2 }), input: { op: "load" }, ctx });
	expect(r.error).toBeUndefined();
	expect(r.output).toEqual([user("2"), reply("3")]);
	expect(calls).toEqual([
		{
			q: "SELECT m.seq, m.content FROM ai_messages m JOIN ai_threads t ON t.id = m.thread_id WHERE m.thread_id = $1 AND m.seq >= COALESCE((SELECT MAX(s.seq) FROM ai_messages s WHERE s.thread_id = $1 AND s.meta->>'summary' = 'true'), 0) ORDER BY m.seq DESC LIMIT 2",
			params: ["chat-1"],
		},
	]);
});

it("only reads the resource's own thread", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	await runBlock(memory, { params: params({ operation: "load", resourceId: "user-9" }), ctx });
	expect(calls[0]!.q).toContain("WHERE m.thread_id = $1 AND t.resource_id = $2 AND m.seq >= COALESCE(");
	expect(calls[0]!.params).toEqual(["chat-1", "user-9"]);
});

it("loads the newest messages that fit the token budget, page by page", async () => {
	// 150 messages of 14 estimated tokens each, newest first
	const rows = Array.from({ length: 150 }, (_, i) => ({
		seq: 150 - i,
		content: user(`m${150 - i}`.padEnd(25, ".")),
	}));
	const { calls, ctx } = sqlDb("PostgreSQL", ({ params: p }) =>
		p.length === 1 ? rows.slice(0, 100) : rows.slice(100),
	);
	const r = await runBlock(memory, {
		params: params({ operation: "load", strategy: "token budget", tokenBudget: 14 * 109 + 5 }),
		ctx,
	});
	const loaded = r.output as { content: string }[];
	expect(loaded).toHaveLength(109);
	expect(loaded[0]!.content).toStartWith("m42.");
	expect(loaded.at(-1)!.content).toStartWith("m150.");
	expect(calls[1]!.q).toContain("AND m.seq < $2");
	expect(calls[1]!.params).toEqual(["chat-1", 51]);
});

it("never starts with a tool result whose call was cut off", async () => {
	const tool = { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "t" }] };
	const { ctx } = sqlDb("PostgreSQL", () => [
		{ seq: 3, content: reply("ok") },
		{ seq: 2, content: user("next") },
		{ seq: 1, content: tool },
	]);
	const r = await runBlock(memory, { params: params({ operation: "load" }), ctx });
	expect(r.output).toEqual([user("next"), reply("ok")]);
});

it("saves the Agent's new messages in one statement that numbers them", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL", ({ q }) =>
		q.startsWith("SELECT resource_id") ? [{ resource_id: "user-9" }] : [],
	);
	const r = await runBlock(memory, {
		params: params({ resourceId: "user-9" }),
		input: { op: "save", messages: [user("hi"), reply("hello")], run },
		ctx,
	});
	expect(r.error).toBeUndefined();
	expect(r.output).toEqual({ threadId: "chat-1", saved: 2 });
	expect(calls.map((c) => c.q.split(" (")[0])).toEqual([
		"INSERT INTO ai_threads",
		"SELECT resource_id FROM ai_threads WHERE id = $1",
		"INSERT INTO ai_messages",
	]);
	expect(calls[0]!.q).toContain("ON CONFLICT (id) DO UPDATE SET updated_at = now()");
	const insert = calls[2]!;
	expect(insert.q).toContain("SELECT v.id, $1, b.m + v.ord, v.role, CAST(CAST(v.content AS text) AS jsonb)");
	expect(insert.q).toContain("COALESCE(MAX(seq), 0) AS m FROM ai_messages WHERE thread_id = $1");
	expect(insert.params[0]).toBe("chat-1");
	expect(insert.params.filter((p) => typeof p === "string" && p.startsWith("{"))).toEqual([
		JSON.stringify(user("hi")),
		JSON.stringify(reply("hello")),
	]);
});

it("refuses to write to another resource's thread", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL", ({ q }) =>
		q.startsWith("SELECT resource_id") ? [{ resource_id: "someone-else" }] : [],
	);
	const r = await runBlock(memory, {
		params: params({ resourceId: "user-9" }),
		input: { op: "save", messages: [user("hi")], run },
		ctx,
	});
	expect(r.error?.message).toBe("thread 'chat-1' belongs to another resource");
	expect(calls.some((c) => c.q.startsWith("INSERT INTO ai_messages"))).toBe(false);
});

it("tries again when another save took the same numbers", async () => {
	let conflicts = 1;
	const { calls, ctx } = sqlDb("PostgreSQL", ({ q }) => {
		if (q.startsWith("INSERT INTO ai_messages") && conflicts-- > 0)
			throw new Error('duplicate key value violates unique constraint "ai_messages_thread_id_seq_key"');
		return [];
	});
	const r = await runBlock(memory, { params: params(), input: { op: "save", messages: [user("hi")], run }, ctx });
	expect(r.error).toBeUndefined();
	expect(calls.filter((c) => c.q.startsWith("INSERT INTO ai_messages"))).toHaveLength(2);
});

it("saves the run with Save runs on", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	await runBlock(memory, {
		params: params({ saveRuns: true }),
		input: { op: "save", messages: [user("hi")], run },
		ctx,
	});
	expect(calls[0]!.q).toBe("SELECT 1 FROM ai_runs WHERE 1 = 0");
	const insert = calls.at(-1)!;
	expect(insert.q).toStartWith("INSERT INTO ai_runs (id, thread_id, steps, usage, finish_reason) VALUES");
	expect(insert.params.slice(1)).toEqual(["chat-1", "[]", JSON.stringify(run.usage), "stop"]);
});

it("fails before writing anything when Save runs has no runs table", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL", ({ q }) => {
		if (q.includes("ai_runs")) throw new Error('relation "ai_runs" does not exist');
		return [];
	});
	const r = await runBlock(memory, {
		params: params({ saveRuns: true }),
		input: { op: "save", messages: [user("hi")], run },
		ctx,
	});
	expect(r.error?.message).toBe(
		"the runs table ai_runs does not exist: run Memory Migration with Include runs table on, or turn Save runs off",
	);
	expect(calls).toHaveLength(1);
});

it("says to run the migration when the tables are missing", async () => {
	const { ctx } = sqlDb("MySQL", () => {
		throw new Error("Table 'app.ai_threads' doesn't exist");
	});
	const r = await runBlock(memory, { params: params({ operation: "load" }), ctx });
	expect(r.error?.message).toStartWith(
		"the memory tables with prefix 'ai_' are missing: run Memory Migration first",
	);
});

it("writes MySQL's own SQL", async () => {
	const { calls, ctx } = sqlDb("MySQL");
	await runBlock(memory, {
		params: params({ saveRuns: true }),
		input: { op: "save", messages: [user("hi")], run },
		ctx,
	});
	const all = calls.map((c) => c.q).join("\n");
	expect(all).toContain("ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP(3)");
	expect(all).toContain("CAST(v.content AS JSON)");
	expect(all).toContain("`usage`");
	expect(all).not.toContain("jsonb");
});

it("saves on its own, from the Messages and Run params", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, {
		params: params({ operation: "save", messages: [user("a"), reply("b")], run, saveRuns: true }),
		ctx,
	});
	expect(r.output).toEqual({ threadId: "chat-1", saved: 2 });
	expect(calls.at(-1)!.q).toStartWith("INSERT INTO ai_runs");
});

it("needs a run to save one", async () => {
	const { ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, {
		params: params({ operation: "save", messages: [user("a")], saveRuns: true }),
		ctx,
	});
	expect(r.error?.message).toBe("Save runs is on, but no run was given");
});

it("refuses messages that are not a list", async () => {
	const { ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, { params: params({ operation: "save", messages: "hi" }), ctx });
	expect(r.error?.message).toBe("messages must be a list of AI SDK messages");
});

it("says how to use agent mode when the input is not an Agent's request", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, { params: params(), input: { text: "hi" }, ctx });
	expect(r.error?.message).toStartWith('agent mode expects { op: "load" } or { op: "save" }');
	expect(calls).toEqual([]);
});

/** just enough of a MongoDB Db for the memory block, kept in arrays */
function mongoDb() {
	const data: Record<string, Record<string, any>[]> = {};
	const docs = (name: string) => {
		data[name] ??= [];
		return data[name];
	};
	const get = (doc: Record<string, any>, key: string) => key.split(".").reduce((v, k) => v?.[k], doc);
	const matches = (doc: Record<string, any>, filter: Record<string, any>) =>
		Object.entries(filter).every(([k, v]) => {
			const x = get(doc, k);
			if (!v || typeof v !== "object") return x === v;
			return (!("$lt" in v) || x < v.$lt) && (!("$gte" in v) || x >= v.$gte);
		});
	const db = {
		listCollections: ({ name }: { name: string }) => ({ hasNext: async () => name in data }),
		collection: (name: string) => ({
			findOne: async (filter: object, o?: { sort?: object }) => {
				const found = docs(name).filter((d) => matches(d, filter));
				if (o?.sort) found.sort((a, b) => b.seq - a.seq);
				return found[0] ?? null;
			},
			findOneAndUpdate: async ({ _id }: { _id: string }, u: Record<string, any>) => {
				const doc = docs(name).find((d) => d._id === _id) ?? { _id, ...u.$setOnInsert };
				if (!docs(name).includes(doc)) docs(name).push(doc);
				for (const [k, v] of Object.entries(u.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
				Object.assign(doc, u.$set);
				return doc;
			},
			insertMany: async (rows: object[]) => docs(name).push(...rows),
			insertOne: async (row: object) => docs(name).push(row),
			find: (filter: object) => {
				let found = docs(name).filter((d) => matches(d, filter));
				const cursor = {
					sort: () => ((found = [...found].sort((a, b) => b.seq - a.seq)), cursor),
					limit: (n: number) => ((found = found.slice(0, n)), cursor),
					toArray: async () => found,
				};
				return cursor;
			},
		}),
	};
	return {
		data,
		ctx: { integrations: { db: { kind: "database/MongoDB", client: { raw: async () => db } } } },
	};
}

it("numbers messages from the thread's counter on MongoDB, and loads them back", async () => {
	const { data, ctx } = mongoDb();
	const save = (messages: object[]) =>
		runBlock(memory, { params: params({ resourceId: "u1" }), input: { op: "save", messages, run }, ctx });
	await save([user("1"), reply("2")]);
	await save([user("3")]);
	expect(data.ai_messages!.map((m) => [m.seq, m.content.role])).toEqual([
		[1, "user"],
		[2, "assistant"],
		[3, "user"],
	]);
	expect(data.ai_threads).toMatchObject([{ _id: "chat-1", resource_id: "u1", last_seq: 3 }]);
	const r = await runBlock(memory, { params: params({ resourceId: "u1", lastN: 2 }), input: { op: "load" }, ctx });
	expect(r.output).toEqual([reply("2"), user("3")]);
	const other = await runBlock(memory, { params: params({ resourceId: "u2" }), input: { op: "load" }, ctx });
	expect(other.output).toEqual([]);
});

it("needs the runs collection on MongoDB for Save runs", async () => {
	const { data, ctx } = mongoDb();
	const r = await runBlock(memory, {
		params: params({ saveRuns: true }),
		input: { op: "save", messages: [user("1")], run },
		ctx,
	});
	expect(r.error?.message).toStartWith("the runs table ai_runs does not exist");
	expect(data).toEqual({});
});

const summary = user("Summary of the earlier conversation:\nthey said hi");

it("starts loading at the latest summary unless Start at summary is off", async () => {
	const { calls, ctx } = sqlDb("MySQL");
	await runBlock(memory, { params: params({ operation: "load" }), ctx });
	expect(calls[0]!.q).toContain("s.meta->>'$.summary' = 'true'");
	await runBlock(memory, { params: params({ operation: "load", fromSummary: false }), ctx });
	expect(calls[1]!.q).not.toContain("summary");
});

it("saves the Agent's persist first, flagged as a summary", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, {
		params: params(),
		input: { op: "save", messages: [user("hi")], run, persist: [summary] },
		ctx,
	});
	expect(r.output).toEqual({ threadId: "chat-1", saved: 2 });
	const insert = calls.find((c) => c.q.startsWith("INSERT INTO ai_messages"))!;
	expect(insert.q).toContain("(id, thread_id, seq, role, content, meta)");
	// per row: id, role, content, meta
	expect(insert.params.slice(1)).toEqual([
		expect.any(String),
		"user",
		JSON.stringify(summary),
		'{"summary":true}',
		expect.any(String),
		"user",
		JSON.stringify(user("hi")),
		null,
	]);
});

it("saves a summary on its own, from the Summary param", async () => {
	const { calls, ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, {
		params: params({ operation: "save", messages: [], summary: [summary] }),
		ctx,
	});
	expect(r.output).toEqual({ threadId: "chat-1", saved: 1 });
	expect(calls.find((c) => c.q.startsWith("INSERT INTO ai_messages"))!.params).toContain('{"summary":true}');
});

it("flags summaries on MongoDB and loads from the latest one", async () => {
	const { data, ctx } = mongoDb();
	const save = (input: object) => runBlock(memory, { params: params(), input: { op: "save", run, ...input }, ctx });
	await save({ messages: [user("1"), reply("2")] });
	await save({ messages: [user("3"), reply("4")], persist: [summary] });
	expect(data.ai_messages!.map((m) => [m.seq, m.meta])).toEqual([
		[1, null],
		[2, null],
		[3, { summary: true }],
		[4, null],
		[5, null],
	]);
	const load = (extra = {}) => runBlock(memory, { params: params(extra), input: { op: "load" }, ctx });
	expect((await load()).output).toEqual([summary, user("3"), reply("4")]);
	expect((await load({ fromSummary: false })).output).toHaveLength(5);
});

it("goes on through source when it runs on its own", async () => {
	const { ctx } = sqlDb("PostgreSQL");
	const r = await runBlock(memory, { params: params({ operation: "load" }), ctx });
	expect(r.handle).toBe("source");
	expect(r.output).toEqual([]);
});

it("tries the thread upsert again after a MySQL deadlock", async () => {
	let upserts = 0;
	const { ctx } = sqlDb("MySQL", ({ q }) => {
		if (q.startsWith("INSERT INTO ai_threads") && upserts++ === 0)
			throw new Error("Deadlock found when trying to get lock; try restarting transaction");
		return [];
	});
	const r = await runBlock(memory, { params: params(), input: { op: "save", messages: [user("hi")], run }, ctx });
	expect(r.error).toBeUndefined();
	expect(upserts).toBe(2);
});
