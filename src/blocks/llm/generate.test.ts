import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import { MockLanguageModelV4 } from "ai/test";
import block from "./generate";

/** an `ai` integration whose model answers `text` with fixed token counts */
function fakeAi(text: string) {
	const model = new MockLanguageModelV4({
		modelId: "mock-1",
		doGenerate: {
			content: [{ type: "text", text }],
			finishReason: { unified: "stop", raw: "stop" },
			usage: {
				inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
				outputTokens: { total: 3, text: 3, reasoning: 0 },
			},
			warnings: [],
		},
	});
	return { model, fake: { kind: "ai", client: { languageModel: () => model } } };
}

it("returns the model's text, usage and finish reason", async () => {
	const { model, fake } = fakeAi("Paris");
	const r = await runBlock(block, {
		params: { llm: "ai1", prompt: "Capital of France?", system: "Answer in one word." },
		ctx: { integrations: { ai1: fake } },
	});
	expect(r.error).toBeUndefined();
	expect(r.handle).toBe("source");
	expect(r.output).toMatchObject({
		text: "Paris",
		finishReason: "stop",
		usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
	});
	// the system prompt and the prompt reach the model
	expect(model.doGenerateCalls[0]!.prompt).toMatchObject([
		{ role: "system", content: "Answer in one word." },
		{ role: "user", content: [{ type: "text", text: "Capital of France?" }] },
	]);
	expect(r.spans).toMatchObject([
		{
			name: "chat mock-1",
			outcome: "success",
			attributes: {
				"gen_ai.operation.name": "chat",
				"gen_ai.request.model": "mock-1",
				"gen_ai.usage.input_tokens": 7,
				"gen_ai.usage.output_tokens": 3,
			},
		},
	]);
});

it("sends no system message when the system prompt is empty", async () => {
	const { model, fake } = fakeAi("hi");
	await runBlock(block, { params: { llm: "ai1", prompt: "hello" }, ctx: { integrations: { ai1: fake } } });
	expect(model.doGenerateCalls[0]!.prompt.map((m) => m.role)).toEqual(["user"]);
});

it("needs a prompt", async () => {
	const r = await runBlock(block, { params: { llm: "ai1" } as never, ctx: { integrations: { ai1: fakeAi("x").fake } } });
	expect(r.error?.message).toBe("param 'prompt' is required");
});
