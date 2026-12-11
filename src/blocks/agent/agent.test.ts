import { expect, it } from "bun:test";
import { fakeSse, runBlock } from "@fluxify/sdk/testing";
import type { MemoryRequest } from "../../lib/memory";
import type { AgentTool } from "../../lib/tools";
import { aiIntegration, aiModels, answer, callTools, httpError, scriptedModel } from "../../test-helpers";
import toolBlock from "../tools/tool";
import agent from "./agent";

const objectSchema = { type: "object", properties: { id: { type: "string" } } };

/** a branch of the tools handle that hands one tool */
const branch = (name: string, call: AgentTool["call"], inputSchema: unknown = objectSchema) => ({
	label: name,
	run: (): AgentTool => ({ name, description: `the ${name} tool`, inputSchema, call }),
});

function setup(...turns: Parameters<typeof scriptedModel>) {
	const model = scriptedModel(...turns);
	return { model, ctx: { integrations: { ai1: aiIntegration(model).fake } } };
}

it("runs a multi-step tool loop and returns every step", async () => {
	const { model, ctx } = setup(callTools(["get_order", { id: "A-17" }]), answer("A-17 shipped"));
	const calls: unknown[] = [];
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "Where is A-17?" },
		handles: {
			tools: [
				branch("get_order", async (input) => {
					calls.push(input);
					return { status: "shipped" };
				}),
			],
		},
		ctx,
	});
	expect(r.error).toBeUndefined();
	expect(r.handle).toBe("success");
	expect(calls).toEqual([{ id: "A-17" }]);
	const out = r.output as Record<string, any>;
	expect(out.text).toBe("A-17 shipped");
	expect(out.finishReason).toBe("stop");
	expect(out.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
	expect(out.steps).toMatchObject([
		{
			stepNumber: 0,
			toolCalls: [{ toolCallId: "c1", toolName: "get_order", input: { id: "A-17" } }],
			toolResults: [{ toolCallId: "c1", output: { status: "shipped" } }],
			toolErrors: [],
			finishReason: "tool-calls",
		},
		{ stepNumber: 1, text: "A-17 shipped", toolCalls: [], finishReason: "stop" },
	]);
	expect(out.response.messages.map((m: { role: string }) => m.role)).toEqual([
		"assistant",
		"tool",
		"assistant",
	]);
	// the model saw the tool and, on step 2, its result
	expect(model.doGenerateCalls[0]!.tools).toMatchObject([
		{ type: "function", name: "get_order", description: "the get_order tool", inputSchema: objectSchema },
	]);
	expect(model.doGenerateCalls[1]!.prompt.at(-1)).toMatchObject({
		role: "tool",
		content: [{ type: "tool-result", output: { type: "json", value: { status: "shipped" } } }],
	});
});

it("traces the run, each model call and each tool call", async () => {
	const { ctx } = setup(callTools(["get_order", { id: "A" }]), answer("done"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", recordContent: true },
		handles: { tools: [branch("get_order", async () => "ok")] },
		ctx,
	});
	const [agentSpan] = r.spans.filter((s) => s.name === "invoke_agent");
	expect(agentSpan).toMatchObject({
		outcome: "success",
		attributes: {
			"gen_ai.operation.name": "invoke_agent",
			"gen_ai.request.model": "mock-1",
			"gen_ai.usage.input_tokens": 12,
			"gen_ai.response.finish_reasons": ["stop"],
		},
	});
	const children = r.spans.filter((s) => s.parent === agentSpan!.id).map((s) => s.name);
	expect(children).toEqual(["chat mock-1", "execute_tool get_order", "chat mock-1"]);
	expect(r.spans.find((s) => s.name === "execute_tool get_order")).toMatchObject({
		attributes: {
			"gen_ai.operation.name": "execute_tool",
			"gen_ai.tool.name": "get_order",
			"gen_ai.tool.call.id": "c1",
			"gen_ai.tool.call.arguments": '{"id":"A"}',
			"gen_ai.tool.call.result": '"ok"',
		},
	});
});

it("sends a failing tool's error back to the model and keeps going", async () => {
	const { model, ctx } = setup(callTools(["get_order", { id: "A" }]), answer("sorry"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [
				branch("get_order", async () => {
					throw new Error("db down");
				}),
			],
		},
		ctx,
	});
	expect(r.handle).toBe("success");
	expect((r.output as any).steps[0].toolErrors).toEqual([
		{ toolCallId: "c1", toolName: "get_order", error: "db down" },
	]);
	expect(model.doGenerateCalls[1]!.prompt.at(-1)).toMatchObject({
		content: [{ type: "tool-result", output: { type: "error-text" } }],
	});
	expect(r.spans.find((s) => s.name === "execute_tool get_order")?.outcome).toBe("failure");
});

it("sends arguments that break the input schema back as an error, without calling the tool", async () => {
	const { ctx } = setup(callTools(["get_order", { id: 5 }]), answer("ok"));
	let called = false;
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [
				branch(
					"get_order",
					async () => {
						called = true;
					},
					{ type: "object", properties: { id: { type: "string" } }, required: ["id"] },
				),
			],
		},
		ctx,
	});
	expect(r.handle).toBe("success");
	expect(called).toBe(false);
	expect((r.output as any).steps[0].toolErrors).toHaveLength(1);
});

it("works with a real Tool block, and an MCP-style list of tools", async () => {
	const { ctx } = setup(callTools(["lookup", { id: "1" }], ["search", { q: "x" }]), answer("ok"));
	const toolRun = await runBlock(toolBlock, {
		params: { name: "lookup", inputSchema: objectSchema },
		handles: { execute: (input) => ({ looked: input }) },
		keepAlive: true,
	});
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [
				{ label: "lookup", run: () => toolRun.output },
				{ label: "mcp", run: () => [branch("search", async () => ["hit"]).run()] },
			],
		},
		ctx,
	});
	toolRun.end();
	expect((r.output as any).steps[0].toolResults).toMatchObject([
		{ toolName: "lookup", output: { looked: { id: "1" } } },
		{ toolName: "search", output: ["hit"] },
	]);
});

it("skips a tool block that failed, with a warning", async () => {
	const { ctx } = setup(answer("ok"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [
				{
					label: "broken",
					run: () => {
						throw new Error("bad");
					},
				},
			],
		},
		ctx,
	});
	expect(r.handle).toBe("success");
	expect(r.logs).toMatchObject([{ level: "warn" }]);
});

it("fails when two tools share a name", async () => {
	const { ctx } = setup(answer("ok"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: { tools: [branch("t", async () => 1), branch("t", async () => 2)] },
		ctx,
	});
	expect(r.error?.message).toBe(
		"two tools are named 't': tool 't' on the Tools handle and tool 't' on the Tools handle",
	);
});

it("stops at max steps", async () => {
	const { model, ctx } = setup(callTools(["t", {}]));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", maxSteps: 2 },
		handles: { tools: [branch("t", async () => 1)] },
		ctx,
	});
	expect(model.doGenerateCalls).toHaveLength(2);
	expect(r.output).toMatchObject({ finishReason: "tool-calls" });
	expect((r.output as any).steps).toHaveLength(2);
});

it("stops right after a stop tool was called", async () => {
	const { model, ctx } = setup(callTools(["finish", {}]), answer("never"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", stopOnTools: ["finish"] },
		handles: { tools: [branch("finish", async () => "done")] },
		ctx,
	});
	expect(model.doGenerateCalls).toHaveLength(1);
	expect((r.output as any).steps[0].toolResults[0].output).toBe("done");
});

it("passes the tool choice to the model", async () => {
	const { model, ctx } = setup(answer("ok"));
	await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", toolChoice: "required", maxSteps: 1 },
		handles: { tools: [branch("t", async () => 1)] },
		ctx,
	});
	expect(model.doGenerateCalls[0]!.toolChoice).toEqual({ type: "required" });
});

/** two tool calls in one step; resolves with how many ran at once at most */
async function concurrency(parallelToolCalls: boolean) {
	const { model, ctx } = setup(callTools(["t", {}], ["t", {}]), answer("ok"));
	let running = 0;
	let most = 0;
	const slow = async () => {
		most = Math.max(most, ++running);
		await Bun.sleep(20);
		running--;
		return 1;
	};
	await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", parallelToolCalls },
		handles: { tools: [branch("t", slow)] },
		ctx,
	});
	return { most, providerOptions: model.doGenerateCalls[0]!.providerOptions };
}

it("runs a step's tool calls at the same time by default", async () => {
	const { most, providerOptions } = await concurrency(true);
	expect(most).toBe(2);
	expect(providerOptions).toBeUndefined();
});

it("runs them one at a time, and asks the provider for one, with parallel calls off", async () => {
	const { most, providerOptions } = await concurrency(false);
	expect(most).toBe(1);
	expect(providerOptions).toEqual({
		openai: { parallelToolCalls: false },
		anthropic: { disableParallelToolUse: true },
	});
});

it("runs On step after every step, in order", async () => {
	const { ctx } = setup(callTools(["t", {}]), answer("ok"));
	const seen: unknown[] = [];
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [branch("t", async () => 1)],
			onStep: async (step) => {
				await Bun.sleep(5);
				seen.push(step);
			},
		},
		ctx,
	});
	expect(seen).toMatchObject([
		{ stepNumber: 0, toolCalls: [{ toolName: "t" }] },
		{ stepNumber: 1, text: "ok" },
	]);
	expect(seen).toEqual((r.output as any).steps);
});

it("fails the run when On step fails, without another step", async () => {
	const { model, ctx } = setup(callTools(["t", {}]), answer("ok"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [branch("t", async () => 1)],
			onStep: () => {
				throw new Error("audit log is down");
			},
		},
		ctx,
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("audit log is down");
	expect(model.doGenerateCalls).toHaveLength(1);
});

it("loads history from memory first and saves the new turn after", async () => {
	const { model, ctx } = setup(answer("4"));
	const requests: MemoryRequest[] = [];
	const history = [
		{ role: "user", content: "2+1?" },
		{ role: "assistant", content: "3" },
	];
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "2+2?" },
		handles: {
			memory: (req) => {
				requests.push(req as MemoryRequest);
				return (req as MemoryRequest).op === "load" ? history : { saved: 2 };
			},
		},
		ctx,
	});
	expect(r.handle).toBe("success");
	expect(model.doGenerateCalls[0]!.prompt.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
	expect(requests).toMatchObject([
		{ op: "load" },
		{
			op: "save",
			messages: [
				{ role: "user", content: "2+2?" },
				{ role: "assistant", content: [{ type: "text", text: "4" }] },
			],
			run: { finishReason: "stop", steps: [{ text: "4" }], usage: { totalTokens: 10 } },
		},
	]);
});

it("refuses a memory chain that loads something other than a list", async () => {
	const { ctx } = setup(answer("x"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: { memory: () => "not messages" },
		ctx,
	});
	expect(r.error?.message).toContain("must return a list of messages");
});

it("saves nothing when nothing is wired to memory", async () => {
	const { ctx } = setup(answer("x"));
	const r = await runBlock(agent, { params: { llm: "ai1", prompt: "x" }, ctx });
	expect(r.handle).toBe("success");
	expect(r.handleCalls).toEqual([]);
});

it("stops when the run is aborted", async () => {
	const { model, ctx } = setup(callTools(["t", {}]), answer("never"));
	const controller = new AbortController();
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x" },
		handles: {
			tools: [
				branch("t", async () => {
					controller.abort();
					return 1;
				}),
			],
		},
		ctx: { ...ctx, vars: { abortSignal: controller.signal } as never },
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.name).toBe("AbortError");
	expect(model.doGenerateCalls).toHaveLength(1);
});

it("returns an object after a tool loop", async () => {
	const { ctx } = setup(callTools(["t", {}]), answer('{"id":"A"}'));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", outputMode: "object", schema: objectSchema },
		handles: { tools: [branch("t", async () => 1)] },
		ctx,
	});
	expect(r.output).toMatchObject({ object: { id: "A" }, text: '{"id":"A"}' });
});

it("streams text, tool calls, tool results and steps", async () => {
	const { ctx } = setup(callTools(["t", { id: "1" }]), answer("all done"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", sse: "int_1:chat" },
		handles: { tools: [branch("t", async () => "r1")] },
		ctx,
	});
	expect(r.error).toBeUndefined();
	expect(r.sse.sent.map((e) => e.event)).toEqual([
		"tool-call",
		"tool-result",
		"step",
		"text-delta",
		"text-delta",
		"step",
		"finish",
	]);
	expect(JSON.parse(r.sse.sent[0]!.data)).toEqual({ toolCallId: "c1", toolName: "t", input: { id: "1" } });
	expect(JSON.parse(r.sse.sent[1]!.data)).toEqual({ toolCallId: "c1", toolName: "t", output: "r1" });
	expect(JSON.parse(r.sse.sent[2]!.data)).toMatchObject({ stepNumber: 0 });
	expect((r.output as any).steps).toHaveLength(2);
});

it("stops streaming when the client leaves", async () => {
	const { model, ctx } = setup(callTools(["t", {}]), answer("never"));
	const sse = fakeSse({ onSend: (e) => e.event === "tool-result" && sse.disconnect(e.handle) });
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", sse: "int_1:chat" },
		handles: { tools: [branch("t", async () => 1)] },
		ctx: { ...ctx, sse },
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("SSE stream closed");
	// the model is handed the aborted signal, so a real provider stops at once
	expect(model.doStreamCalls.at(-1)!.abortSignal?.aborted).toBe(true);
});

it("fails over per step and stays on the fallback for the rest of the run", async () => {
	const primary = scriptedModel(httpError(503));
	const backup = scriptedModel(callTools(["t", {}]), answer("done"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", fallbackModels: ["b"], retries: 0 },
		handles: { tools: [branch("t", async () => "r1")] },
		ctx: { integrations: { ai1: aiModels({ "": primary, b: backup }) } },
	});
	expect(r.error).toBeUndefined();
	expect(r.output).toMatchObject({ text: "done", model: { index: 1 } });
	// the primary was tried once: step 2 went straight to the fallback, with the conversation so far
	expect(primary.doGenerateCalls).toHaveLength(1);
	expect(backup.doGenerateCalls).toHaveLength(2);
	expect(backup.doGenerateCalls[1]!.prompt.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
	const chats = r.spans.filter((s) => s.name.startsWith("chat"));
	expect(chats.map((s) => s.attributes?.["fluxify.ai.fallback.index"])).toEqual([undefined, 1, 1]);
	expect(chats[2]!.attributes).toMatchObject({ "fluxify.ai.fallback.error": "http 503" });
});

it("fails over in a later step, keeping the steps before it", async () => {
	const primary = scriptedModel(callTools(["t", {}]), httpError(500));
	const backup = scriptedModel(answer("done"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", fallbackModels: ["b"], retries: 0 },
		handles: { tools: [branch("t", async () => "r1")] },
		ctx: { integrations: { ai1: aiModels({ "": primary, b: backup }) } },
	});
	expect(r.output).toMatchObject({ text: "done", model: { index: 1 } });
	expect(backup.doGenerateCalls[0]!.prompt.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
});

it("does not fail over on a 400 or an abort", async () => {
	const bad = scriptedModel(httpError(400));
	const backup = scriptedModel(answer("never"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", fallbackModels: ["b"], retries: 0 },
		ctx: { integrations: { ai1: aiModels({ "": bad, b: backup }) } },
	});
	expect(r.error?.message).toBe("http 400");
	const controller = new AbortController();
	const aborted = scriptedModel(() => {
		controller.abort();
		throw new Error("closed");
	});
	const r2 = await runBlock(agent, {
		params: { llm: "ai1", prompt: "x", fallbackModels: ["b"], retries: 0 },
		ctx: { integrations: { ai1: aiModels({ "": aborted, b: backup }) }, vars: { abortSignal: controller.signal } as never },
	});
	expect(r2.handle).toBe("failure");
	expect(backup.doGenerateCalls).toHaveLength(0);
});
