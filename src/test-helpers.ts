// Fakes shared by the block tests. Not shipped: only src/index.ts and what it imports are built.
import type { LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

const usage = (input: number, output: number) => ({
	inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: output, text: output, reasoning: 0 },
});

/** a model turn that answers `text` */
export const answer = (text: string, input = 7, output = 3): LanguageModelV4GenerateResult => ({
	content: [{ type: "text", text }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: usage(input, output),
	response: { id: "resp-1", modelId: "mock-1" },
	warnings: [],
});

/** a model turn that calls tools: `[toolName, input]` pairs, ids `c1`, `c2`… */
export const callTools = (...calls: [string, unknown][]): LanguageModelV4GenerateResult => ({
	content: calls.map(([toolName, input], i) => ({
		type: "tool-call",
		toolCallId: `c${i + 1}`,
		toolName,
		input: JSON.stringify(input),
	})),
	finishReason: { unified: "tool-calls", raw: "tool_calls" },
	usage: usage(5, 2),
	warnings: [],
});

/** the same turn as stream parts */
function streamParts(r: LanguageModelV4GenerateResult): LanguageModelV4StreamPart[] {
	const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
	for (const c of r.content) {
		if (c.type === "text") {
			parts.push({ type: "text-start", id: "t" });
			// two deltas, so a test sees the text arrive in pieces
			const half = Math.ceil(c.text.length / 2);
			for (const delta of [c.text.slice(0, half), c.text.slice(half)])
				if (delta) parts.push({ type: "text-delta", id: "t", delta });
			parts.push({ type: "text-end", id: "t" });
		} else if (c.type === "tool-call") parts.push(c);
	}
	parts.push({ type: "finish", finishReason: r.finishReason, usage: r.usage });
	return parts;
}

type Turn = LanguageModelV4GenerateResult | (() => LanguageModelV4GenerateResult);

/**
 * A model that plays `turns` in order, generating or streaming. A turn that is
 * a function runs at that call, and may throw.
 */
export function scriptedModel(...turns: Turn[]) {
	let i = 0;
	const next = () => {
		const turn = turns[Math.min(i++, turns.length - 1)] as Turn;
		return typeof turn === "function" ? turn() : turn;
	};
	return new MockLanguageModelV4({
		modelId: "mock-1",
		doGenerate: async () => next(),
		doStream: async () => ({
			stream: simulateReadableStream({ chunks: streamParts(next()), chunkDelayInMs: null }),
		}),
	});
}

/** an `ai` integration fake whose every model is `model`; `ids` records the model ids asked for */
export function aiIntegration(model: MockLanguageModelV4) {
	const ids: (string | undefined)[] = [];
	return {
		ids,
		fake: {
			kind: "ai",
			client: {
				languageModel: (id?: string) => {
					ids.push(id);
					return model;
				},
			},
		},
	};
}

/** an `ai` integration fake that hands out the model of the id asked for (the primary: `""`) */
export const aiModels = (models: Record<string, MockLanguageModelV4>) => ({
	kind: "ai",
	client: { languageModel: (id?: string) => models[id ?? ""] },
});

/** a model turn that fails like a provider does, with an HTTP status */
export const httpError = (statusCode: number) => () => {
	throw new APICallError({
		message: `http ${statusCode}`,
		url: "https://api.test",
		requestBodyValues: {},
		statusCode,
	});
};
