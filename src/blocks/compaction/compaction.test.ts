import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { ModelMessage } from "ai";
import { type CompactionInput, runCompaction, type Strategy, SUMMARY_HEAD } from "../../compaction";
import type { MemoryRequest } from "../../lib/memory";
import { aiIntegration, answer, callTools, scriptedModel } from "../../test-helpers";
import agent from "../agent/agent";
import compactor from "./compactor";
import custom from "./custom";

const user = (text: string): ModelMessage => ({ role: "user", content: text });
const said = (text: string): ModelMessage => ({ role: "assistant", content: text });
const history = [user("q1"), said("a1"), user("q2"), said("a2")];

const input = (o: Partial<CompactionInput> = {}): CompactionInput => ({
	messages: [...history, user("q3")],
	contextWindow: 10,
	state: undefined,
	model: scriptedModel(answer("x")),
	...o,
});

/** runs Compactor or Custom Compaction in agent mode; `o` is runBlock's options */
async function strategyOf(block: typeof compactor | typeof custom, o: Record<string, unknown>) {
	const r = await runBlock(block as typeof custom, { ...o, keepAlive: true } as never);
	expect(r.error).toBeUndefined();
	return { r, strategy: r.output as Strategy };
}

it("Compactor hands the Agent a sliding window", async () => {
	const { r, strategy } = await strategyOf(compactor, { params: { maxMessages: 1 } });
	expect(strategy.name).toBe("slidingWindow");
	expect((await strategy.compact(input()))?.messages).toEqual([user("q3")]);
	r.end();
});

it("Compactor runs on its own before an LLM Call", async () => {
	const r = await runBlock(compactor, {
		params: { operation: "run", maxMessages: 2, contextWindow: 10, messages: [...history, user("q3")] },
	});
	expect(r.handle).toBe("source");
	expect(r.output).toMatchObject({
		messages: [said("a2"), user("q3")],
		event: { type: "compaction", strategy: "slidingWindow", dropped: 3 },
		persist: [],
	});
	expect(r.spans.map((s) => s.name)).toContain("compaction slidingWindow");
});

it("Compactor summarizes on its own with its AI integration, and returns the summary to persist", async () => {
	const model = scriptedModel(answer("talked twice"));
	const r = await runBlock(compactor, {
		params: { operation: "run", strategy: "summarize", llm: "ai1", model: "cheap", contextWindow: 10, keepSteps: 0, messages: [...history, user("q3")] },
		ctx: { integrations: { ai1: aiIntegration(model).fake } },
	});
	const summary = user(`${SUMMARY_HEAD}talked twice`);
	expect(r.output).toMatchObject({ messages: [summary, user("q3")], persist: [summary] });
	// the summary call is traced like any model call
	expect(r.spans.map((s) => s.name)).toContain("chat mock-1");
});

it("Compactor needs an AI integration to summarize on its own", async () => {
	const r = await runBlock(compactor, { params: { operation: "run", strategy: "summarize", messages: [] } });
	expect(r.error?.message).toBe("set an AI integration to summarize outside an Agent");
});

it("Custom Compaction hands the chain { messages, usage, contextWindow } and takes its messages", async () => {
	const { r, strategy } = await strategyOf(custom, {
		params: { name: "mine" },
		handles: { compact: (req: unknown) => (req as { messages: ModelMessage[] }).messages.slice(-1) },
	});
	expect(strategy.name).toBe("mine");
	expect(await strategy.compact(input())).toEqual({ messages: [user("q3")] });
	expect(r.handleCalls[0]?.input).toEqual({ messages: [...history, user("q3")], contextWindow: 10 });
	r.end();
});

it("Custom Compaction runs a function from Code instead of the chain", async () => {
	const { r, strategy } = await strategyOf(custom, {
		params: { code: "js:return ({ messages }) => messages.slice(-2)" },
		handles: { compact: () => [] },
	});
	expect(await strategy.compact(input())).toEqual({ messages: [said("a2"), user("q3")] });
	expect(r.handleCalls).toHaveLength(0);
	r.end();
});

it("Custom Compaction passes a full result on, and null leaves the messages", async () => {
	const result = { messages: [user("q3")], persist: [user("summary")] };
	let answerWith: unknown = result;
	const { r, strategy } = await strategyOf(custom, { params: {}, handles: { compact: () => answerWith } });
	expect(await strategy.compact(input())).toEqual(result);
	answerWith = null;
	expect(await strategy.compact(input())).toBeNull();
	r.end();
});

it("Custom Compaction waits for its threshold", async () => {
	const { r, strategy } = await strategyOf(custom, { params: { threshold: 0.5 }, handles: { compact: () => [] } });
	expect(await strategy.compact(input({ contextWindow: 1_000_000 }))).toBeNull();
	expect(r.handleCalls).toHaveLength(0);
	r.end();
});

it("Custom Compaction refuses Code that is not a function", async () => {
	const r = await runBlock(custom, { params: { code: "js:return 3" } });
	expect(r.error?.message).toContain("Code must return a function");
});

/** an Agent with `strategies` on its compaction handle and a memory that loads `history` */
async function runAgent(turns: Parameters<typeof scriptedModel>, strategies: Strategy[], params = {}) {
	const model = scriptedModel(...turns);
	const saved: MemoryRequest[] = [];
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "q3", contextWindow: 10, ...params },
		handles: {
			compaction: strategies.map((s) => ({ label: s.name, run: () => s })),
			memory: (req) => {
				if ((req as MemoryRequest).op === "load") return history;
				saved.push(req as MemoryRequest);
			},
			tools: [
				{
					label: "t",
					run: () => ({ name: "t", inputSchema: { type: "object", properties: {} }, call: async () => "r" }),
				},
			],
		},
		ctx: { integrations: { ai1: aiIntegration(model).fake } },
	});
	const sent = model.doGenerateCalls.map((c) => c.prompt.map((m) => m.role));
	return { r, out: r.output as any, saved, sent };
}

const keepLast = (n: number, name = `last${n}`): Strategy => ({
	name,
	compact: async (i) => ({ messages: i.messages.slice(-n) }),
});

it("compacts before every step, and the model gets the compacted messages from then on", async () => {
	const { r, out, sent } = await runAgent([callTools(["t", {}]), answer("done")], [keepLast(3)]);
	expect(r.error).toBeUndefined();
	// step 0: the 3 newest of [q1 a1 q2 a2 q3]
	expect(sent[0]).toEqual(["user", "assistant", "user"]);
	// step 1: the 3 newest of [q2 a2 q3 call result]
	expect(sent[1]).toEqual(["user", "assistant", "tool"]);
	expect(out.steps[0].compactions).toMatchObject([{ type: "compaction", strategy: "last3" }]);
	expect(out.steps[1].compactions).toMatchObject([{ strategy: "last3" }]);
	expect(r.spans.filter((s) => s.name === "compaction last3")).toHaveLength(2);
});

it("runs many strategies as a pipeline, in handle order", async () => {
	const order: string[] = [];
	const spy = (name: string): Strategy => ({
		name,
		compact: async () => {
			order.push(name);
			return null;
		},
	});
	const { out } = await runAgent([answer("done")], [spy("first"), spy("second")]);
	expect(order).toEqual(["first", "second"]);
	expect(out.steps[0].compactions).toBeUndefined();
});

it("keeps the history when a strategy fails, and says so in the step", async () => {
	const { r, out, sent } = await runAgent(
		[answer("done")],
		[{ name: "bad", compact: async () => ({ messages: [said("no user left")] }) }],
	);
	expect(r.handle).toBe("success");
	expect(sent[0]).toHaveLength(5);
	expect(out.steps[0].compactions).toMatchObject([{ strategy: "bad", error: "the result drops the latest user message" }]);
});

it("saves the run as before, plus the summary to persist", async () => {
	const summary = user(`${SUMMARY_HEAD}earlier`);
	const { saved } = await runAgent(
		[answer("done")],
		[{ name: "sum", compact: async (i) => ({ messages: [summary, ...i.messages.slice(-1)], persist: [summary] }) }],
	);
	expect(saved).toHaveLength(1);
	// every message of the run, compacted or not, and the summary
	expect(saved[0]).toMatchObject({ op: "save", persist: [summary] });
	expect(saved[0]?.op === "save" && saved[0].messages.map((m) => m.role)).toEqual(["user", "assistant"]);
});

it("hands the strategy the run's model and the last step's usage", async () => {
	const seen: CompactionInput[] = [];
	await runAgent(
		[callTools(["t", {}]), answer("done")],
		[{ name: "spy", compact: async (i) => (seen.push(i), null) }],
	);
	expect(seen[0]?.usage).toBeUndefined();
	expect(seen[1]?.usage).toMatchObject({ inputTokens: 5, outputTokens: 2 });
	expect(seen[1]?.model).toBeDefined();
	expect(seen[0]?.contextWindow).toBe(10);
});

it("works with real Compactor and Custom Compaction blocks", async () => {
	const { r: c1, strategy: window } = await strategyOf(compactor, { params: { maxMessages: 1 } });
	const { r: c2, strategy: own } = await strategyOf(custom, { params: { name: "noop" }, handles: { compact: () => null } });
	const { out, sent } = await runAgent([answer("done")], [window, own]);
	c1.end();
	c2.end();
	expect(sent[0]).toEqual(["user"]);
	expect(out.steps[0].compactions).toMatchObject([{ strategy: "pipeline", stages: [{ strategy: "slidingWindow" }] }]);
});

it("the docs' trimming example passes every rule", async () => {
	const code =
		'js:return ({ messages }) => messages.map((m, i) => m.role === "tool" && i < messages.length - 10 ? { ...m, content: m.content.map((p) => ({ ...p, output: { type: "text", value: "[trimmed]" } })) } : m)';
	const { r, strategy } = await strategyOf(custom, { params: { code } });
	const steps = Array.from({ length: 8 }, (_, i): ModelMessage[] => [
		{ role: "assistant", content: [{ type: "tool-call", toolCallId: `c${i}`, toolName: "t", input: {} }] },
		{ role: "tool", content: [{ type: "tool-result", toolCallId: `c${i}`, toolName: "t", output: { type: "text", value: "x".repeat(500) } }] },
	]).flat();
	const messages = [user("go"), ...steps];
	const out = await runCompaction(strategy, input({ messages }));
	expect(out.event).toMatchObject({ strategy: "custom" });
	expect(out.event?.error).toBeUndefined();
	expect(out.event?.after as number).toBeLessThan(out.event?.before as number);
	r.end();
});
