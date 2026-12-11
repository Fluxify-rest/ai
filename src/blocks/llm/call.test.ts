import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import { aiIntegration, aiModels, answer, httpError, scriptedModel } from "../../test-helpers";
import block from "./call";

function setup(...turns: Parameters<typeof scriptedModel>) {
	const model = scriptedModel(...turns);
	const ai = aiIntegration(model);
	return { model, ai, ctx: { integrations: { ai1: ai.fake } } };
}

it("returns the text, usage, finish reason and reply messages", async () => {
	const { model, ctx } = setup(answer("Paris"));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "Capital of France?", system: "One word." },
		ctx,
	});
	expect(r.error).toBeUndefined();
	expect(r.handle).toBe("success");
	expect(r.output).toMatchObject({
		text: "Paris",
		finishReason: "stop",
		usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
		response: { messages: [{ role: "assistant", content: [{ type: "text", text: "Paris" }] }] },
	});
	expect(r.output).not.toHaveProperty("object");
	expect(model.doGenerateCalls[0]!.prompt).toMatchObject([
		{ role: "system", content: "One word." },
		{ role: "user", content: [{ type: "text", text: "Capital of France?" }] },
	]);
});

it("records one chat span with GenAI attributes and no content by default", async () => {
	const { ctx } = setup(answer("Paris"));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", temperature: 0.2, maxTokens: 50 },
		ctx,
	});
	expect(r.spans).toHaveLength(1);
	expect(r.spans[0]).toMatchObject({
		name: "chat mock-1",
		outcome: "success",
		attributes: {
			"gen_ai.operation.name": "chat",
			"gen_ai.provider.name": "mock-provider",
			"gen_ai.request.model": "mock-1",
			"gen_ai.request.temperature": 0.2,
			"gen_ai.request.max_tokens": 50,
			"gen_ai.response.id": "resp-1",
			"gen_ai.response.finish_reasons": ["stop"],
			"gen_ai.usage.input_tokens": 7,
			"gen_ai.usage.output_tokens": 3,
		},
	});
	expect(r.spans[0]!.attributes).not.toHaveProperty("gen_ai.input.messages");
	expect(r.spans[0]!.attributes).not.toHaveProperty("gen_ai.output.messages");
});

it("records the prompt and the answer when asked to", async () => {
	const { ctx } = setup(answer("Paris"));
	const r = await runBlock(block, { params: { llm: "ai1", prompt: "hi", recordContent: true }, ctx });
	const attrs = r.spans[0]!.attributes!;
	expect(JSON.parse(attrs["gen_ai.input.messages"] as string)).toMatchObject([{ role: "user" }]);
	expect(JSON.parse(attrs["gen_ai.output.messages"] as string)).toEqual([
		{ type: "text", text: "Paris" },
	]);
});

it("sends messages, then the prompt, with the model and settings asked for", async () => {
	const { model, ai, ctx } = setup(answer("ok"));
	await runBlock(block, {
		params: {
			llm: "ai1",
			model: "gpt-x",
			messages: [
				{ role: "user", content: "earlier" },
				{ role: "assistant", content: "reply" },
			],
			prompt: "now",
			topP: 0.5,
			seed: 7,
			stop: ["END"],
		},
		ctx,
	});
	expect(ai.ids).toEqual(["gpt-x"]);
	const call = model.doGenerateCalls[0]!;
	expect(call.prompt.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
	expect(call).toMatchObject({ topP: 0.5, seed: 7, stopSequences: ["END"] });
});

it("uses the integration's default model when none is set", async () => {
	const { ai, ctx } = setup(answer("ok"));
	await runBlock(block, { params: { llm: "ai1", prompt: "x" }, ctx });
	expect(ai.ids).toEqual([undefined]);
});

it("needs a prompt or messages", async () => {
	const { ctx } = setup(answer("x"));
	const r = await runBlock(block, { params: { llm: "ai1" }, ctx });
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("set a prompt or messages");
});

it("refuses messages that are not a list", async () => {
	const { ctx } = setup(answer("x"));
	const r = await runBlock(block, { params: { llm: "ai1", messages: "hi" }, ctx });
	expect(r.error?.message).toBe("messages must be a list of AI SDK messages");
});

const schema = {
	type: "object",
	properties: { total: { type: "number" } },
	required: ["total"],
};

it("returns an object that matches the schema", async () => {
	const { model, ctx } = setup(answer('{"total":42}'));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "invoice", outputMode: "object", schema },
		ctx,
	});
	expect(r.output).toMatchObject({ object: { total: 42 } });
	expect(model.doGenerateCalls[0]!.responseFormat).toMatchObject({ type: "json", schema });
	expect(r.spans[0]!.attributes).toMatchObject({ "gen_ai.output.type": "json" });
});

it("asks again when the object does not match, up to Retries", async () => {
	const { model, ctx } = setup(answer('{"total":"many"}'), answer('{"total":3}'));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "x", outputMode: "object", schema },
		ctx,
	});
	expect(r.output).toMatchObject({ object: { total: 3 } });
	expect(model.doGenerateCalls).toHaveLength(2);
});

it("fails when every try gives a wrong object", async () => {
	const { model, ctx } = setup(answer('{"total":"many"}'));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "x", outputMode: "object", schema, retries: 1 },
		ctx,
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toContain("did not match schema");
	expect(model.doGenerateCalls).toHaveLength(2);
});

it("refuses a schema that is not JSON Schema", async () => {
	const { ctx } = setup(answer("{}"));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "x", outputMode: "object", schema: { type: "nonsense" } },
		ctx,
	});
	expect(r.error?.message).toStartWith("the object schema is not a valid JSON Schema");
});

it("leaves by failure when the model fails", async () => {
	const { ctx } = setup(() => {
		throw new Error("quota exceeded");
	});
	const r = await runBlock(block, { params: { llm: "ai1", prompt: "x", retries: 0 }, ctx });
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("quota exceeded");
	expect(r.spans[0]).toMatchObject({ name: "chat mock-1", outcome: "failure" });
});

it("streams the text to the SSE handle", async () => {
	const { model, ctx } = setup(answer("Hello world"));
	const r = await runBlock(block, { params: { llm: "ai1", prompt: "x", sse: "int_1:conv" }, ctx });
	expect(r.error).toBeUndefined();
	expect(model.doStreamCalls).toHaveLength(1);
	expect(r.output).toMatchObject({ text: "Hello world", usage: { totalTokens: 10 } });
	expect(r.sse.sent.map((e) => [e.event, e.data])).toEqual([
		["text-delta", "Hello "],
		["text-delta", "world"],
		["finish", expect.stringContaining('"finishReason":"stop"')],
	]);
	// the stream stays open for later blocks
	expect(r.sse.closed).toEqual([]);
	expect(r.spans).toMatchObject([
		{ name: "chat mock-1", outcome: "success", attributes: { "gen_ai.usage.output_tokens": 3 } },
	]);
});

it("can only be called sync", async () => {
	await expect(
		runBlock(block, { params: { llm: "ai1", prompt: "x" }, invoke: "queued" }),
	).rejects.toThrow("cannot be invoked queued");
});

// fallback models: "" is the primary, "b" and "c" are the fallbacks
function fallbackSetup(turns: Record<string, Parameters<typeof scriptedModel>[number]>) {
	const models = Object.fromEntries(
		Object.entries(turns).map(([id, turn]) => [id, scriptedModel(turn)]),
	);
	return { models, ctx: { integrations: { ai1: aiModels(models) } } };
}

it("fails over to the fallback when the primary fails, and says which model answered", async () => {
	const { models, ctx } = fallbackSetup({ "": httpError(503), b: answer("from b") });
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: ["b"], retries: 0 },
		ctx,
	});
	expect(r.error).toBeUndefined();
	expect(r.output).toMatchObject({
		text: "from b",
		model: { provider: "mock-provider", modelId: "mock-1", index: 1 },
	});
	expect(models[""]!.doGenerateCalls).toHaveLength(1);
	expect(r.spans.map((s) => s.name)).toEqual(["chat mock-1", "chat mock-1"]);
	expect(r.spans[0]).toMatchObject({ outcome: "failure" });
	expect(r.spans[1]!.attributes).toMatchObject({
		"fluxify.ai.fallback.index": 1,
		"fluxify.ai.fallback.error": "http 503",
	});
	expect(r.spans[0]!.attributes).not.toHaveProperty("fluxify.ai.fallback.index");
});

it("takes a fallback from another integration", async () => {
	const { models, ctx } = fallbackSetup({ "": httpError(429) });
	const other = scriptedModel(answer("from other"));
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: [{ llm: "ai2", model: "x" }], retries: 0 },
		ctx: { integrations: { ai1: ctx.integrations.ai1, ai2: aiModels({ x: other }) } },
	});
	expect(r.output).toMatchObject({ text: "from other", model: { index: 1 } });
	expect(models[""]!.doGenerateCalls).toHaveLength(1);
});

it("does not fail over on a 400", async () => {
	const { models, ctx } = fallbackSetup({ "": httpError(400), b: answer("never") });
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: ["b"], retries: 0 },
		ctx,
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("http 400");
	expect(models.b!.doGenerateCalls).toHaveLength(0);
});

it("does not fail over on an abort", async () => {
	const controller = new AbortController();
	const { models, ctx } = fallbackSetup({
		"": () => {
			controller.abort();
			throw new Error("socket closed");
		},
		b: answer("never"),
	});
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: ["b"], retries: 0 },
		ctx: { ...ctx, vars: { abortSignal: controller.signal } as never },
	});
	expect(r.handle).toBe("failure");
	expect(models.b!.doGenerateCalls).toHaveLength(0);
});

it("surfaces the last error when every model fails", async () => {
	const { ctx } = fallbackSetup({ "": httpError(503), b: httpError(500), c: httpError(429) });
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: ["b", "c"], retries: 0 },
		ctx,
	});
	expect(r.handle).toBe("failure");
	expect(r.error?.message).toBe("http 429");
});

it("fails over when a stream cannot open", async () => {
	const { ctx } = fallbackSetup({ "": httpError(503), b: answer("from b") });
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: ["b"], retries: 0, sse: "int_1:chat" },
		ctx,
	});
	expect(r.output).toMatchObject({ text: "from b", model: { index: 1 } });
});

it("rejects a fallback that is neither a model id nor an object", async () => {
	const { ctx } = fallbackSetup({ "": answer("x") });
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "hi", fallbackModels: [3] },
		ctx,
	});
	expect(r.error?.message).toStartWith("a fallback model is a model id");
});
