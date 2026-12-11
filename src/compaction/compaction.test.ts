import { expect, it } from "bun:test";
import type { ModelMessage } from "ai";
import { answer, scriptedModel } from "../test-helpers";
import {
	type CompactionInput,
	compactionProblem,
	estimateTokens,
	pairSafeStart,
	pipeline,
	runCompaction,
	type Strategy,
	SUMMARY_HEAD,
	slidingWindow,
	summarize,
} from "./index";

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const said = (text: string): ModelMessage => ({ role: "assistant", content: text });
const call = (id: string): ModelMessage => ({
	role: "assistant",
	content: [{ type: "tool-call", toolCallId: id, toolName: "t", input: {} }],
});
const result = (id: string): ModelMessage => ({
	role: "tool",
	content: [{ type: "tool-result", toolCallId: id, toolName: "t", output: { type: "text", value: "r" } }],
});
const system: ModelMessage = { role: "system", content: "be brief" };

/** a conversation: system, an old turn, then the latest user turn with two tool steps */
const chat: ModelMessage[] = [
	system,
	user("old question"),
	said("old answer"),
	user("new question"),
	call("c1"),
	result("c1"),
	call("c2"),
	result("c2"),
];

const input = (o: Partial<CompactionInput> = {}): CompactionInput => ({
	messages: chat,
	contextWindow: 10, // tiny, so every threshold is reached
	state: undefined,
	model: scriptedModel(answer("unused")),
	...o,
});

const strategy = (compact: Strategy["compact"]): Strategy => ({ name: "test", compact });

it("leaves the messages alone, with no event, when a strategy returns null", async () => {
	const r = await runCompaction(
		strategy(async () => null),
		input({ state: 1 }),
	);
	expect(r).toEqual({ messages: chat, state: 1 });
});

it("keeps the history and records the error when a strategy throws", async () => {
	const r = await runCompaction(
		strategy(async () => {
			throw new Error("boom");
		}),
		input(),
	);
	expect(r.messages).toBe(chat);
	expect(r.event).toEqual({ type: "compaction", strategy: "test", error: "boom" });
});

it("goes on with an abort of the run as a throw", async () => {
	const stop = new AbortController();
	stop.abort(new Error("stopped"));
	await expect(
		runCompaction(
			strategy(async () => {
				throw new Error("aborted");
			}),
			input({ signal: stop.signal }),
		),
	).rejects.toThrow("stopped");
});

it.each([
	["not messages", [{ role: "nobody" }], "the result is not a list of AI SDK messages"],
	["no system message", chat.slice(1), "the result drops a system message"],
	["no latest user message", [system, user("old question")], "the result drops the latest user message"],
	["a split pair", [system, user("new question"), result("c1")], "splits a tool call from its result (result c1)"],
	["a call without its result", [system, user("new question"), call("c9")], "(call c9)"],
])("refuses a result with %s", async (_, messages, error) => {
	const r = await runCompaction(
		strategy(async () => ({ messages: messages as ModelMessage[] })),
		input(),
	);
	expect(r.messages).toBe(chat);
	expect(r.event?.error).toContain(error);
});

it("does not blame a strategy for a pair the history had split already", () => {
	const before = [user("q"), result("x")];
	expect(compactionProblem(before, before)).toBeUndefined();
});

it("records the strategy's event with token estimates, and keeps state and persist", async () => {
	const next = [system, user("new question")];
	const r = await runCompaction(
		strategy(async () => ({ messages: next, state: { n: 1 }, event: { why: "test" }, persist: [user("s")] })),
		input(),
	);
	expect(r).toEqual({
		messages: next,
		state: { n: 1 },
		persist: [user("s")],
		event: {
			type: "compaction",
			strategy: "test",
			why: "test",
			before: estimateTokens(chat),
			after: estimateTokens(next),
		},
	});
});

it("moves a cut back so it does not open with tool results", () => {
	expect(pairSafeStart(chat, 5)).toBe(4);
	expect(pairSafeStart(chat, 3)).toBe(3);
});

it("slidingWindow keeps the system, the latest user message and the newest messages, pair-safe", async () => {
	const r = await runCompaction(slidingWindow({ maxMessages: 3 }), input());
	// the last 3 start at c1's result, so the cut moves back to its call
	expect(r.messages).toEqual([system, user("new question"), call("c1"), result("c1"), call("c2"), result("c2")]);
	expect(r.event).toMatchObject({ strategy: "slidingWindow", dropped: 2 });
	const two = await runCompaction(slidingWindow({ maxMessages: 2 }), input());
	expect(two.messages).toEqual([system, user("new question"), call("c2"), result("c2")]);
});

it("slidingWindow waits for its threshold", async () => {
	const r = await runCompaction(slidingWindow({ maxMessages: 3 }), input({ contextWindow: 1_000_000 }));
	expect(r.event).toBeUndefined();
	expect(r.messages).toBe(chat);
});

it("uses the last call's usage over the estimate", async () => {
	const usage = { inputTokens: 900, outputTokens: 100 } as CompactionInput["usage"];
	const r = await runCompaction(
		slidingWindow({ maxMessages: 3, threshold: 0.5 }),
		input({ contextWindow: 2000, usage }),
	);
	expect(r.event).toMatchObject({ dropped: 2 });
});

it("summarize replaces older messages with one summary and keeps the last steps", async () => {
	const model = scriptedModel(answer("they asked twice"));
	const r = await runCompaction(summarize({ keepSteps: 1 }), input({ model }));
	const summary = user(`${SUMMARY_HEAD}they asked twice`);
	expect(r.messages).toEqual([system, summary, user("new question"), call("c2"), result("c2")]);
	expect(r.persist).toEqual([summary]);
	expect(r.event).toMatchObject({ strategy: "summarize", summarized: 5 });
	// the summarizer got the covered messages as text, not the system message
	const sent = JSON.stringify(model.doGenerateCalls[0]?.prompt);
	expect(sent).toContain("old question");
	expect(sent).toContain("call t");
	expect(sent).not.toContain("be brief");
});

it("summarize uses its own model when given one", async () => {
	const own = scriptedModel(answer("cheap summary"));
	const r = await runCompaction(summarize({ model: own }), input());
	expect(own.doGenerateCalls).toHaveLength(1);
	expect(r.persist?.[0]?.content).toBe(`${SUMMARY_HEAD}cheap summary`);
});

it("summarize falls back when the model writes nothing", async () => {
	const r = await runCompaction(summarize(), input({ model: scriptedModel(answer("  ")) }));
	expect(r.messages).toBe(chat);
	expect(r.event?.error).toBe("the model returned an empty summary");
});

it("summarize skips a history with too little to cover", async () => {
	const r = await runCompaction(summarize(), input({ messages: [user("hi")] }));
	expect(r.event).toBeUndefined();
});

it("pipeline runs stages in order, each on what the last left, with per-stage thresholds", async () => {
	const seen: number[] = [];
	const count = (name: string): Strategy => ({
		name,
		compact: async (i) => {
			seen.push(i.messages.length);
			return null;
		},
	});
	const r = await runCompaction(
		pipeline([
			slidingWindow({ maxMessages: 2 }),
			count("after"),
			{ strategy: count("never"), threshold: 1e9 },
			strategy(async () => {
				throw new Error("bad stage");
			}),
		]),
		input(),
	);
	expect(seen).toEqual([4]);
	expect(r.messages).toHaveLength(4);
	expect(r.event).toMatchObject({
		strategy: "pipeline",
		stages: [
			{ strategy: "slidingWindow", dropped: 4 },
			{ strategy: "test", error: "bad stage" },
		],
	});
});

it("pipeline keeps each stage's state apart, and the last persist", async () => {
	const stateful = (name: string): Strategy => ({
		name,
		compact: async (i) => ({ messages: i.messages, state: `${name}:${String(i.state)}` }),
	});
	const p = pipeline([stateful("a"), stateful("b")]);
	const first = await runCompaction(p, input());
	expect(first.state).toEqual(["a:undefined", "b:undefined"]);
	const second = await runCompaction(p, input({ state: first.state }));
	expect(second.state).toEqual(["a:a:undefined", "b:b:undefined"]);
});
