import type { LanguageModelUsage, ModelMessage } from "ai";
import type { CompactionEvent } from "../compaction";

// The Agent's `memory` handle. The Agent runs the chain wired to it twice:
//   { op: "load" }                    before the run: the chain returns the history, a ModelMessage[]
//   { op: "save", messages, run, persist? }
//                                     after the run: the chain stores `messages`, and `persist` (a
//                                     compaction's summary) flagged as one; its value is ignored
// `messages` is what the run added: the new input (messages, then the prompt) and the model's reply.
// Any chain can answer this, the Memory block or the user's own blocks.

/** one step of an agent run, as `onStep`, the SSE `step` event and `steps[]` give it */
export type StepEvent = {
	stepNumber: number;
	text: string;
	toolCalls: { toolCallId: string; toolName: string; input: unknown }[];
	toolResults: { toolCallId: string; toolName: string; output: unknown }[];
	toolErrors: { toolCallId: string; toolName: string; error: string }[];
	finishReason: string;
	usage: LanguageModelUsage;
	/** the compactions that ran before this step, when any did */
	compactions?: CompactionEvent[];
};

export type RunRecord = { steps: StepEvent[]; usage: LanguageModelUsage; finishReason: string };

export type MemoryRequest =
	| { op: "load" }
	| { op: "save"; messages: ModelMessage[]; run: RunRecord; persist?: ModelMessage[] };
