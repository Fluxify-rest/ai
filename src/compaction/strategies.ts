// The built-in strategies. Each one runs only once its threshold (a share of
// the context window) is reached, and keeps the rules the runner enforces.
import { generateText, type LanguageModel, type ModelMessage } from "ai";
import {
	type CompactionEvent,
	isStrategy,
	keepFrom,
	messageTokens,
	overThreshold,
	pairSafeStart,
	runCompaction,
	type Strategy,
} from "./core";

const isSystem = (m: ModelMessage) => m.role === "system";

/**
 * Keeps the newest messages that fit in `maxTokens` (default half the context
 * window) and, when set, `maxMessages`, plus every system message and the
 * latest user message. Drops the rest.
 */
export function slidingWindow(
	o: { threshold?: number; maxMessages?: number; maxTokens?: number } = {},
): Strategy {
	return {
		name: "slidingWindow",
		async compact(input) {
			if (!overThreshold(input, o.threshold ?? 0.7)) return null;
			const { messages } = input;
			const budget =
				o.maxTokens ?? (o.maxMessages ? Number.POSITIVE_INFINITY : input.contextWindow / 2);
			const most = o.maxMessages ?? Number.POSITIVE_INFINITY;
			let start = messages.length;
			let used = 0;
			let count = 0;
			for (let i = messages.length - 1; i >= 0; i--) {
				const m = messages[i] as ModelMessage;
				if (isSystem(m)) continue;
				used += messageTokens(m);
				if (used > budget || ++count > most) break;
				start = i;
			}
			start = pairSafeStart(messages, start);
			const user = messages.findLastIndex((m) => m.role === "user");
			const next = [
				...messages.filter(isSystem),
				...(user >= 0 && user < start ? [messages[user] as ModelMessage] : []),
				...messages.slice(start).filter((m) => !isSystem(m)),
			];
			const dropped = messages.length - next.length;
			return dropped > 0 ? { messages: next, event: { dropped } } : null;
		},
	};
}

/** how a summary starts, so a later summary and a reader can tell it apart */
export const SUMMARY_HEAD = "Summary of the earlier conversation:\n";

const SUMMARY_PROMPT = `You compact a conversation between a user and an AI agent. Write a short summary another agent can continue from:
- Goal: what the user wants.
- Decisions made, and facts learned from tools: ids, names, numbers, errors.
- Current state: what is done.
- Open problems and next steps.
Plain text, no preamble.`;

type Part = {
	type: string;
	text?: string;
	toolName?: string;
	input?: unknown;
	output?: { value?: unknown };
};

const clip = (value: unknown, max = 1500) => {
	const s = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
	return s.length > max ? `${s.slice(0, max)}…` : s;
};

/** the covered messages as plain text, so the summary call needs no tools */
const transcript = (messages: ModelMessage[]) =>
	messages
		.map((m) => {
			if (typeof m.content === "string")
				return `${m.role}: ${clip(m.content, m.content.startsWith(SUMMARY_HEAD) ? 8000 : 1500)}`;
			const parts = (m.content as Part[]).map((p) =>
				p.type === "text" || p.type === "reasoning"
					? clip(p.text)
					: p.type === "tool-call"
						? `call ${p.toolName} ${clip(p.input)}`
						: p.type === "tool-result"
							? `result ${p.toolName}: ${clip(p.output?.value ?? p.output)}`
							: `[${p.type}]`,
			);
			return `${m.role}: ${parts.join("\n")}`;
		})
		.join("\n\n");

/**
 * Replaces everything before the latest user message, and all but the last
 * `keepSteps` steps after it, with one summary written by `model` (default
 * the run's). The summary comes back as `persist`, so Memory can store it.
 */
export function summarize(
	o: { threshold?: number; model?: LanguageModel; keepSteps?: number; prompt?: string } = {},
): Strategy {
	return {
		name: "summarize",
		async compact(input) {
			if (!overThreshold(input, o.threshold ?? 0.8)) return null;
			const { messages } = input;
			const user = messages.findLastIndex((m) => m.role === "user");
			if (user < 0) return null;
			const recent = keepFrom(messages.slice(user + 1), o.keepSteps ?? 3);
			const cut = recent < 0 ? user : user + 1 + recent;
			const covered = messages.slice(0, cut).filter((m) => !isSystem(m));
			if (covered.length < 2) return null;
			const { text } = await generateText({
				model: o.model ?? input.model,
				instructions: o.prompt || SUMMARY_PROMPT,
				messages: [{ role: "user", content: transcript(covered) }],
				abortSignal: input.signal,
			});
			if (!text.trim()) throw new Error("the model returned an empty summary");
			const summary: ModelMessage = { role: "user", content: SUMMARY_HEAD + text.trim() };
			return {
				messages: [
					...messages.filter(isSystem),
					summary,
					...(cut > user ? [messages[user] as ModelMessage] : []),
					...messages.slice(cut).filter((m) => !isSystem(m)),
				],
				persist: [summary],
				event: { summarized: covered.length },
			};
		},
	};
}

/** a pipeline stage: a strategy, optionally only from `threshold` of the context window on */
export type Stage = Strategy | { strategy: Strategy; threshold?: number };

/**
 * Runs the strategies in order, each on what the one before left. Each stage
 * goes through the runner, so one that fails is skipped and the next still runs.
 */
export function pipeline(stages: Stage[]): Strategy {
	return {
		name: "pipeline",
		async compact(input) {
			const states = Array.isArray(input.state) ? [...input.state] : [];
			let { messages, usage } = input;
			const events: CompactionEvent[] = [];
			let persist: ModelMessage[] | undefined;
			for (const [i, stage] of stages.entries()) {
				const { strategy, threshold } = isStrategy(stage)
					? { strategy: stage, threshold: undefined }
					: stage;
				const at = { ...input, messages, usage, state: states[i] };
				if (threshold !== undefined && !overThreshold(at, threshold)) continue;
				const r = await runCompaction(strategy, at);
				states[i] = r.state;
				if (r.event) events.push(r.event);
				// the last call's usage no longer matches
				if (r.messages !== messages) usage = undefined;
				messages = r.messages;
				persist = r.persist ?? persist;
			}
			return {
				messages,
				state: states,
				persist,
				...(events.length && { event: { stages: events } }),
			};
		},
	};
}
