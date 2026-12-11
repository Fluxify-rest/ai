import { type BlockContext, type ParamValues, param } from "@fluxify/sdk/blocks";
import {
	generateText,
	type ModelMessage,
	Output,
	type StepResult,
	streamText,
	type TextStreamPart,
	type ToolChoice,
	type ToolSet,
} from "ai";
import { errorMessage, validatedSchema } from "./schema";
import { tracedModel } from "./telemetry";

/** the params LLM Call and Agent share */
export const modelParams = {
	llm: param.integration({ kind: "ai", label: "AI integration", required: true }),
	model: param.string({
		label: "Model",
		description: "A model id of the provider. Empty: the integration's default model",
	}),
	system: param.string({ label: "System prompt" }),
	prompt: param.string({ label: "Prompt", description: "Sent as the last user message" }),
	messages: param.js({
		label: "Messages",
		description: "Code that returns AI SDK messages to send before the prompt",
	}),
	outputMode: param.select({ label: "Output", options: ["text", "object"], default: "text" }),
	schema: param.json({
		label: "Object schema",
		description: "The JSON Schema the answer must match",
		default: { type: "object", properties: {} },
		visibleWhen: { outputMode: "object" },
	}),
	sse: param.string({
		label: "SSE handle",
		description: "Streams the answer to a route that called sse.connect: its connection id",
		tab: "Streaming",
	}),
	temperature: param.number({ label: "Temperature", min: 0, max: 2, tab: "Settings" }),
	maxTokens: param.number({ label: "Max output tokens", min: 1, integer: true, tab: "Settings" }),
	topP: param.number({ label: "Top P", min: 0, max: 1, tab: "Settings" }),
	stop: param.array({ label: "Stop sequences", of: "stop sequence", tab: "Settings" }),
	seed: param.number({ label: "Seed", integer: true, tab: "Settings" }),
	retries: param.number({
		label: "Retries",
		description:
			"Tries again after a failed request (and, on LLM Call, an answer that does not match the schema)",
		default: 2,
		min: 0,
		max: 10,
		integer: true,
		tab: "Settings",
	}),
	recordContent: param.boolean({
		label: "Record content in traces",
		description:
			"Adds prompts, answers and tool arguments to the trace. Off: only names, models and token counts",
		default: false,
		tab: "Settings",
	}),
};

export type ModelValues = ParamValues<typeof modelParams>;

/** what the run sends besides the history: `messages`, then `prompt` as a user message */
export function inputMessages(p: ModelValues): ModelMessage[] {
	const list = p.messages ?? [];
	if (!Array.isArray(list)) throw new Error("messages must be a list of AI SDK messages");
	return p.prompt ? [...list, { role: "user", content: p.prompt }] : list;
}

type Extra = {
	messages: ModelMessage[];
	tools?: ToolSet;
	stopWhen?: Parameters<typeof generateText>[0]["stopWhen"];
	toolChoice?: ToolChoice<ToolSet>;
	toolCallConcurrency?: number;
	providerOptions?: Parameters<typeof generateText>[0]["providerOptions"];
	onStepEnd?: (step: StepResult<ToolSet>) => Promise<void>;
	prepareStep?: Parameters<typeof generateText<ToolSet>>[0]["prepareStep"];
	repairToolCall?: Parameters<typeof generateText<ToolSet>>[0]["repairToolCall"];
	toolApproval?: Parameters<typeof generateText<ToolSet>>[0]["toolApproval"];
	signal?: AbortSignal;
};

/** `ctx.signal`, or the same signal as `vars.abortSignal` where only that is set */
const runSignal = (ctx: BlockContext) =>
	ctx.signal ?? (ctx.vars as { abortSignal?: AbortSignal }).abortSignal;

/**
 * One generation (one model call, or a tool loop when `tools` are given):
 * streamed to the SSE handle when one is set, traced per model call.
 */
export async function callModel(ctx: BlockContext, p: ModelValues, extra: Extra) {
	if (!extra.messages.length) throw new Error("set a prompt or messages");
	const ai = await ctx.integrations.get<"ai">(p.llm);
	const signals = [runSignal(ctx), p.sse ? ctx.sse.signal(p.sse) : undefined, extra.signal].filter(
		(s): s is AbortSignal => !!s,
	);
	const abortSignal = signals.length ? AbortSignal.any(signals) : undefined;
	const options = {
		model: tracedModel(ctx, ai.languageModel(p.model || undefined), p.recordContent),
		instructions: p.system || undefined,
		messages: extra.messages,
		tools: extra.tools,
		stopWhen: extra.stopWhen,
		toolChoice: extra.toolChoice,
		toolCallConcurrency: extra.toolCallConcurrency,
		providerOptions: extra.providerOptions,
		onStepEnd: extra.onStepEnd,
		prepareStep: extra.prepareStep,
		repairToolCall: extra.repairToolCall,
		toolApproval: extra.toolApproval,
		temperature: p.temperature,
		maxOutputTokens: p.maxTokens,
		topP: p.topP,
		stopSequences: p.stop?.length ? p.stop.map(String) : undefined,
		seed: p.seed,
		maxRetries: p.retries,
		abortSignal,
		...(p.outputMode === "object" && {
			output: Output.object({ schema: validatedSchema(p.schema, "the object schema") }),
		}),
	};
	if (!p.sse) {
		const r = await generateText(options);
		return {
			text: r.text,
			object: p.outputMode === "object" ? r.output : undefined,
			steps: r.steps,
			usage: r.totalUsage,
			finishReason: r.finishReason,
			messages: r.responseMessages,
		};
	}
	const r = streamText({ ...options, onError: () => {} });
	for await (const part of r.fullStream) await forward(ctx, p.sse, part);
	abortSignal?.throwIfAborted();
	return {
		text: await r.text,
		object: p.outputMode === "object" ? await r.output : undefined,
		steps: await r.steps,
		usage: await r.totalUsage,
		finishReason: await r.finishReason,
		messages: await r.responseMessages,
	};
}

/** the stream parts a client sees, as SSE events of the same name */
async function forward(ctx: BlockContext, handle: string, part: TextStreamPart<ToolSet>) {
	const send = (event: string, data: unknown) => ctx.sse.send(handle, data, { event });
	const call = (c: { toolCallId: string; toolName: string }) => ({
		toolCallId: c.toolCallId,
		toolName: c.toolName,
	});
	switch (part.type) {
		case "text-delta":
			return send("text-delta", part.text);
		case "tool-call":
			return send("tool-call", { ...call(part), input: part.input });
		case "tool-result":
			return send("tool-result", { ...call(part), output: part.output });
		case "tool-error":
			return send("tool-error", { ...call(part), error: errorMessage(part.error) });
		case "finish":
			return send("finish", { finishReason: part.finishReason, usage: part.totalUsage });
		case "error":
			throw part.error;
	}
}
