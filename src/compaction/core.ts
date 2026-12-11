// The contract every compaction strategy follows, the runner that enforces
// its rules, and the helpers to write a strategy.
import type { LanguageModel, LanguageModelUsage, ModelMessage } from "ai";
import { modelMessageSchema } from "ai";

export type CompactionInput = {
	/** what the next model call would send, oldest first */
	messages: ModelMessage[];
	/** the last model call's token usage, when there was one and the messages have not changed since */
	usage?: LanguageModelUsage;
	/** the model's context window, in tokens */
	contextWindow: number;
	/** what this strategy returned as `state` last time in this run, undefined at first */
	state: unknown;
	/** the model of the run, for a strategy that asks one (summarize) */
	model: LanguageModel;
	signal?: AbortSignal;
};

export type CompactionResult = {
	/** the messages to send instead */
	messages: ModelMessage[];
	/** kept for this strategy's next call in the same run */
	state?: unknown;
	/** what happened, added to the run's compaction event */
	event?: Record<string, unknown>;
	/** messages to store with the conversation, like a summary: Memory saves them flagged in `meta` */
	persist?: ModelMessage[];
};

export interface Strategy {
	name: string;
	/** the compacted messages, or null to leave them as they are */
	compact(input: CompactionInput): Promise<CompactionResult | null>;
}

/** what a compaction did, as `onStep`, the SSE `step` event and the trace see it */
export type CompactionEvent = {
	type: "compaction";
	strategy: string;
	/** estimated tokens before and after */
	before?: number;
	after?: number;
	/** set when the strategy threw or returned messages that break a rule: the history was kept */
	error?: string;
	[key: string]: unknown;
};

export const isStrategy = (value: unknown): value is Strategy =>
	typeof (value as Strategy | null)?.compact === "function" &&
	typeof (value as Strategy).name === "string";

/** ponytail: about 4 characters a token; a tokenizer per provider if budgets must be exact */
export const messageTokens = (m: ModelMessage) => Math.ceil((JSON.stringify(m)?.length ?? 0) / 4);

/** estimated tokens of a list of messages */
export const estimateTokens = (messages: ModelMessage[]) =>
	messages.reduce((n, m) => n + messageTokens(m), 0);

/** tokens in use: the last call's input and output when known, else the estimate */
export function usedTokens(input: Pick<CompactionInput, "messages" | "usage">) {
	const u = input.usage;
	return u?.inputTokens ? u.inputTokens + (u.outputTokens ?? 0) : estimateTokens(input.messages);
}

/** whether the tokens in use reached `threshold` (a share, like 0.8) of the context window */
export const overThreshold = (input: CompactionInput, threshold: number) =>
	usedTokens(input) >= threshold * input.contextWindow;

/**
 * The index to start a kept tail at, at or before `index`, so it does not open
 * with tool results whose tool call would be cut off: it moves back to the
 * assistant message that made the calls.
 */
export function pairSafeStart(messages: ModelMessage[], index: number) {
	let i = Math.max(0, Math.min(index, messages.length));
	while (i > 0 && messages[i]?.role === "tool") i--;
	return i;
}

/** index of the first message of the last `steps` assistant turns, or -1 when there are fewer */
export function keepFrom(messages: ModelMessage[], steps: number) {
	for (let i = messages.length - 1, seen = 0; i >= 0; i--)
		if (messages[i]?.role === "assistant" && ++seen === steps) return i;
	return -1;
}

/** tool call ids without a result, and tool result ids without a call before them */
function orphans(messages: ModelMessage[]) {
	const calls = new Set<string>();
	const found = new Set<string>();
	for (const m of messages) {
		if (typeof m.content === "string") continue;
		for (const part of m.content as { type: string; toolCallId?: string }[]) {
			const id = part.toolCallId as string;
			if (part.type === "tool-call") calls.add(id);
			else if (part.type === "tool-result") {
				if (calls.has(id)) calls.delete(id);
				else found.add(`result ${id}`);
			}
		}
	}
	return new Set([...[...calls].map((id) => `call ${id}`), ...found]);
}

const same = (a: ModelMessage, b: ModelMessage) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Why `after` may not replace `before`, or undefined when it may: it must be
 * valid AI SDK messages, keep every system message and the latest user
 * message, and split no tool call from its result (a pair `before` had split
 * already does not count).
 */
export function compactionProblem(before: ModelMessage[], after: unknown): string | undefined {
	const parsed = modelMessageSchema.array().safeParse(after);
	if (!parsed.success) return "the result is not a list of AI SDK messages";
	const list = after as ModelMessage[];
	if (before.some((m) => m.role === "system" && !list.some((n) => same(m, n))))
		return "the result drops a system message";
	const user = before.findLast((m) => m.role === "user");
	if (user && !list.some((n) => same(user, n))) return "the result drops the latest user message";
	const already = orphans(before);
	const broken = [...orphans(list)].filter((o) => !already.has(o));
	if (broken.length) return `the result splits a tool call from its result (${broken[0]})`;
	return undefined;
}

export type CompactionOutcome = {
	messages: ModelMessage[];
	state: unknown;
	/** none when the strategy left the messages alone */
	event?: CompactionEvent;
	persist?: ModelMessage[];
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs one strategy and enforces the rules every strategy follows: a throw or
 * a result that breaks a rule keeps the messages as they were and records the
 * error in the event. Only an abort of the run itself goes on as a throw.
 */
export async function runCompaction(
	strategy: Strategy,
	input: CompactionInput,
): Promise<CompactionOutcome> {
	const keep = (error: string): CompactionOutcome => ({
		messages: input.messages,
		state: input.state,
		event: { type: "compaction", strategy: strategy.name, error },
	});
	let result: CompactionResult | null;
	try {
		result = await strategy.compact(input);
	} catch (error) {
		input.signal?.throwIfAborted();
		return keep(errorMessage(error));
	}
	if (!result) return { messages: input.messages, state: input.state };
	const problem = compactionProblem(input.messages, result.messages);
	if (problem) return keep(problem);
	const state = result.state === undefined ? input.state : result.state;
	const changed = result.messages !== input.messages;
	if (!changed && !result.event)
		return { messages: input.messages, state, persist: result.persist };
	return {
		messages: result.messages,
		state,
		persist: result.persist,
		event: {
			...result.event,
			type: "compaction",
			strategy: strategy.name,
			before: estimateTokens(input.messages),
			after: estimateTokens(result.messages),
		},
	};
}
