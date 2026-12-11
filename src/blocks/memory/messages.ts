import type { DatabaseAdapter } from "@fluxify/sdk/integrations";
import type { ModelMessage } from "ai";
import { messageTokens } from "../../compaction";
import type { RunRecord } from "../../lib/memory";
import { errorMessage } from "../../lib/schema";
import { type Dialect, mongo, type Tables } from "../../lib/store";

// Reading and appending a thread's messages. `seq` is given out by the database:
// SQL inserts a batch with one INSERT … SELECT MAX(seq) + n (the unique (thread_id, seq)
// key turns a race into a retry), MongoDB bumps a counter on the thread document.
// A compaction's summary is a message like any other, with `{ "summary": true }` as its meta.

export type LoadOptions = {
	threadId: string;
	resourceId?: string;
	/** newest `lastN` messages, or the newest that fit in `tokenBudget` */
	lastN?: number;
	tokenBudget?: number;
	/** start at the latest summary, when the thread has one */
	fromSummary?: boolean;
};

export type SaveOptions = {
	threadId: string;
	resourceId?: string;
	messages: ModelMessage[];
	/** saved before `messages`, flagged as summaries */
	summary?: ModelMessage[];
	run?: RunRecord;
};

/** what a summary's meta holds */
export const SUMMARY_META = { summary: true };

type Row = { seq: number; content: unknown };

const parse = (content: unknown) =>
	(typeof content === "string" ? JSON.parse(content) : content) as ModelMessage;

/** rows of the thread, newest first, older than `before` */
function page(dialect: Dialect, db: DatabaseAdapter, t: Tables, o: LoadOptions) {
	let from: number | undefined;
	return async (before: number | null, limit: number): Promise<Row[]> => {
		if (dialect === "MongoDB") {
			const m = await mongo(db);
			if (o.resourceId) {
				const thread = await m.collection(t.threads).findOne({ _id: o.threadId as never });
				if (thread?.resource_id !== o.resourceId) return [];
			}
			if (o.fromSummary && from === undefined) {
				const latest = await m
					.collection(t.messages)
					.findOne(
						{ thread_id: o.threadId, "meta.summary": true },
						{ sort: { seq: -1 }, projection: { seq: 1 } },
					);
				from = Number(latest?.seq ?? 0);
			}
			const seq = {
				...(before !== null && { $lt: before }),
				...(from !== undefined && { $gte: from }),
			};
			const filter = { thread_id: o.threadId, ...(Object.keys(seq).length && { seq }) };
			return (await m
				.collection(t.messages)
				.find(filter, { projection: { seq: 1, content: 1 } })
				.sort({ seq: -1 })
				.limit(limit)
				.toArray()) as unknown as Row[];
		}
		const params: unknown[] = [o.threadId];
		let where = "m.thread_id = $1";
		if (o.resourceId) {
			params.push(o.resourceId);
			where += ` AND t.resource_id = $${params.length}`;
		}
		if (before !== null) {
			params.push(before);
			where += ` AND m.seq < $${params.length}`;
		}
		// ponytail: scans the thread's rows for the flag; an index on it if threads get huge
		if (o.fromSummary) {
			const flag =
				dialect === "PostgreSQL" ? "s.meta->>'summary' = 'true'" : "s.meta->>'$.summary' = 'true'";
			where += ` AND m.seq >= COALESCE((SELECT MAX(s.seq) FROM ${t.messages} s WHERE s.thread_id = $1 AND ${flag}), 0)`;
		}
		return db.raw(
			`SELECT m.seq, m.content FROM ${t.messages} m JOIN ${t.threads} t ON t.id = m.thread_id WHERE ${where} ORDER BY m.seq DESC LIMIT ${limit}`,
			params,
		);
	};
}

export async function loadMessages(
	dialect: Dialect,
	db: DatabaseAdapter,
	t: Tables,
	o: LoadOptions,
): Promise<ModelMessage[]> {
	const read = page(dialect, db, t, o);
	const size = o.lastN ?? 100;
	const picked: ModelMessage[] = [];
	let used = 0;
	let before: number | null = null;
	pages: for (;;) {
		const rows = await read(before, size);
		for (const row of rows) {
			const message = parse(row.content);
			if (o.tokenBudget !== undefined) {
				used += messageTokens(message);
				if (used > o.tokenBudget) break pages;
			}
			picked.push(message);
		}
		if (o.lastN !== undefined || rows.length < size) break;
		before = Number(rows[rows.length - 1]?.seq);
	}
	picked.reverse();
	// a tool result whose call was cut off would be refused by the provider
	while (picked[0]?.role === "tool") picked.shift();
	return picked;
}

/** what MySQL and PostgreSQL each need around the same statements */
const sqlFor = (dialect: Dialect) =>
	dialect === "PostgreSQL"
		? {
				text: (p: string) => `CAST(${p} AS text)`,
				json: (p: string) => `CAST(CAST(${p} AS text) AS jsonb)`,
				upsertThread: "ON CONFLICT (id) DO UPDATE SET updated_at = now()",
				usage: "usage",
			}
		: {
				text: (p: string) => p,
				json: (p: string) => `CAST(${p} AS JSON)`,
				upsertThread: "ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP(3)",
				usage: "`usage`",
			};

const RETRYABLE = /duplicate key|duplicate entry|unique constraint|deadlock/i;

/**
 * Runs a statement again after it lost a race with another save: a taken `seq`,
 * or a MySQL deadlock between saves to one thread (its upsert and its insert).
 * ponytail: inside a PostgreSQL transaction the first conflict aborts it
 */
async function retrying(db: DatabaseAdapter, q: string, params: unknown[]) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await db.raw(q, params);
		} catch (error) {
			if (attempt >= 20 || !RETRYABLE.test(errorMessage(error))) throw error;
			await Bun.sleep(Math.random() * 10 * attempt);
		}
	}
}

const missingRuns = (t: Tables) =>
	new Error(
		`the runs table ${t.runs} does not exist: run Memory Migration with Include runs table on, or turn Save runs off`,
	);

const wrongResource = (threadId: string) =>
	new Error(`thread '${threadId}' belongs to another resource`);

async function saveSql(dialect: Dialect, db: DatabaseAdapter, t: Tables, o: SaveOptions) {
	const d = sqlFor(dialect);
	if (o.run)
		await db.raw(`SELECT 1 FROM ${t.runs} WHERE 1 = 0`).catch(() => Promise.reject(missingRuns(t)));
	await retrying(
		db,
		`INSERT INTO ${t.threads} (id, resource_id) VALUES ($1, $2) ${d.upsertThread}`,
		[o.threadId, o.resourceId ?? null],
	);
	if (o.resourceId) {
		const [thread] = await db.raw(`SELECT resource_id FROM ${t.threads} WHERE id = $1`, [
			o.threadId,
		]);
		if (thread?.resource_id !== o.resourceId) throw wrongResource(o.threadId);
	}
	const list = rowsOf(o);
	if (list.length) {
		const params: unknown[] = [o.threadId];
		const p = (value: unknown) => `$${params.push(value)}`;
		const rows = list
			.map(
				({ message: m, meta }, i) =>
					`SELECT ${d.text(p(crypto.randomUUID()))} AS id, ${i + 1} AS ord, ${d.text(p(m.role))} AS role, ${d.text(p(JSON.stringify(m)))} AS content, ${d.text(p(meta && JSON.stringify(meta)))} AS meta`,
			)
			.join(" UNION ALL ");
		const insert = `INSERT INTO ${t.messages} (id, thread_id, seq, role, content, meta) SELECT v.id, $1, b.m + v.ord, v.role, ${d.json("v.content")}, ${d.json("v.meta")} FROM (${rows}) v CROSS JOIN (SELECT COALESCE(MAX(seq), 0) AS m FROM ${t.messages} WHERE thread_id = $1) b`;
		await retrying(db, insert, params);
	}
	if (o.run)
		await db.raw(
			`INSERT INTO ${t.runs} (id, thread_id, steps, ${d.usage}, finish_reason) VALUES ($1, $2, ${d.json("$3")}, ${d.json("$4")}, $5)`,
			[
				crypto.randomUUID(),
				o.threadId,
				JSON.stringify(o.run.steps),
				JSON.stringify(o.run.usage),
				o.run.finishReason,
			],
		);
}

async function saveMongo(db: DatabaseAdapter, t: Tables, o: SaveOptions) {
	const m = await mongo(db);
	if (o.run && !(await m.listCollections({ name: t.runs }, { nameOnly: true }).hasNext()))
		throw missingRuns(t);
	const now = new Date();
	const list = rowsOf(o);
	const n = list.length;
	const thread = await m.collection(t.threads).findOneAndUpdate(
		{ _id: o.threadId as never },
		{
			$inc: { last_seq: n },
			$set: { updated_at: now },
			$setOnInsert: { resource_id: o.resourceId ?? null, meta: null, created_at: now },
		},
		{ upsert: true, returnDocument: "after" },
	);
	if (o.resourceId && thread?.resource_id !== o.resourceId) throw wrongResource(o.threadId);
	const last = Number(thread?.last_seq);
	if (n)
		await m.collection(t.messages).insertMany(
			list.map(({ message: content, meta }, i) => ({
				_id: crypto.randomUUID() as never,
				thread_id: o.threadId,
				seq: last - n + i + 1,
				role: content.role,
				content,
				meta,
				created_at: now,
			})),
		);
	if (o.run)
		await m.collection(t.runs).insertOne({
			_id: crypto.randomUUID() as never,
			thread_id: o.threadId,
			steps: o.run.steps,
			usage: o.run.usage,
			finish_reason: o.run.finishReason,
			meta: null,
			created_at: now,
		});
}

/** the rows to write: the summaries, flagged, then the messages */
const rowsOf = (o: SaveOptions) => [
	...(o.summary ?? []).map((message) => ({
		message,
		meta: SUMMARY_META as typeof SUMMARY_META | null,
	})),
	...o.messages.map((message) => ({ message, meta: null })),
];

/** appends the summaries and messages in order, and the run when one is given */
export async function saveMessages(
	dialect: Dialect,
	db: DatabaseAdapter,
	t: Tables,
	o: SaveOptions,
) {
	if (dialect === "MongoDB") await saveMongo(db, t, o);
	else await saveSql(dialect, db, t, o);
	return { threadId: o.threadId, saved: o.messages.length + (o.summary?.length ?? 0) };
}
