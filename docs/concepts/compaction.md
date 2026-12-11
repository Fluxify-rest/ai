---
title: Compaction
description: How fluxify/ai keeps a long conversation inside the model's context window, the strategy contract, the rules every strategy follows, the built-in strategies, and how to write your own as a chain, in code or as an npm import.
---

# Compaction

A conversation grows with every turn and every tool step. Compaction shortens what is sent to the model once it gets close to the context window, so long chats and long agent runs keep working, and stay fast and cheap.

It is a strategy that runs before each step of an [Agent](/blocks/agent): wire [Compactor](/blocks/compactor) or [Custom Compaction](/blocks/custom-compaction) blocks to its **Compaction** handle. A Compactor also runs on its own, before an [LLM Call](/blocks/llm-call).

## What it changes, and what it does not

- It changes what the model is **sent**, from that step on.
- It does not change what is **stored**: the Agent saves every message of the run to [Memory](/blocks/memory) as before. A summary is saved as one more message, flagged, so the next load can start from it. See [Summaries in Memory](#summaries-in-memory).
- It is visible: each compaction lands in the step's `compactions` (On step, the SSE `step` event, `steps`) and in the trace as a `compaction <strategy>` step. See [Events and Transparency](/concepts/events) and [Tracing](/concepts/tracing).

## The strategy contract

Every strategy, built in or yours, is the same small object:

```ts
interface Strategy {
  name: string;
  /** the compacted messages, or null to leave them as they are */
  compact(input: CompactionInput): Promise<CompactionResult | null>;
}

type CompactionInput = {
  messages: ModelMessage[];      // what the next model call would send, oldest first
  usage?: LanguageModelUsage;    // the last model call's token usage, when there was one
  contextWindow: number;         // the Agent's Context window, in tokens
  state: unknown;                // what this strategy returned as state last time in this run
  model: LanguageModel;          // the run's model, for a strategy that asks one
  signal?: AbortSignal;
};

type CompactionResult = {
  messages: ModelMessage[];      // the messages to send instead
  state?: unknown;               // kept for this strategy's next call in the same run
  event?: Record<string, unknown>; // added to the compaction event
  persist?: ModelMessage[];      // messages to keep with the conversation, like a summary
};
```

`messages` are [AI SDK messages](https://ai-sdk.dev/docs/reference/ai-sdk-core/model-message), the same ones the Agent's **Messages** param and Memory use.

## The rules every strategy follows

The runner checks every result before the Agent uses it. A result must:

1. be a valid list of AI SDK messages,
2. keep every system message,
3. keep the latest user message,
4. never split a tool call from its result: no result without its call before it, no call without its result. A pair the history had split already does not count.

A strategy that throws, or returns something that breaks a rule, leaves the conversation as it was. The run goes on, and the event records why:

```json
{ "type": "compaction", "strategy": "custom", "error": "the result drops the latest user message" }
```

Only a stopped run (the caller left) ends the run.

## When a strategy runs

Each strategy has a **threshold**: a share of the context window, like `0.8`. Below it, the strategy leaves the messages alone. The tokens in use are the last model call's input plus output tokens, or before the first call an estimate of about four characters a token.

Several strategies on one Agent run as a **pipeline**, in handle order. Each one gets what the one before left, and a failing one is skipped while the next still runs. Their events come together in one `pipeline` event:

```json
{
  "type": "compaction", "strategy": "pipeline", "before": 98000, "after": 7100,
  "stages": [{ "type": "compaction", "strategy": "summarize", "summarized": 41, "before": 98000, "after": 7100 }]
}
```

## The built-in strategies

| Strategy | Block | What it does |
| :--- | :--- | :--- |
| `slidingWindow` | Compactor, **sliding window** | Keeps the newest messages that fit in a token budget (default half the window) or a message count, plus the system messages and the latest user message. Default threshold `0.7` |
| `summarize` | Compactor, **summarize** | Replaces the older messages with one summary written by the run's model or a cheaper one, and returns it as `persist`. Keeps the last few steps word for word. Default threshold `0.8` |
| `pipeline` | Several blocks on the handle | Runs strategies in order, each with an optional threshold of its own |

## Summaries in Memory

A strategy's `persist` (the `summarize` built-in returns its summary there) reaches the memory chain in the Agent's save request: `{ op: "save", messages, run, persist }`. [Memory](/blocks/memory) saves it right before the run's messages, with `{ "summary": true }` in the message's `meta`, and on the next load starts at the latest summary:

```
saved:   q1 a1 q2 a2 … [summary] q9 a9
loaded:                [summary] q9 a9
```

- Every message stays stored. Turn Memory's **Start at summary** off to load past summaries.
- Without an Agent: run a Compactor with **Operation** `run`, then Memory **save** with **Summary** set to the Compactor's `persist`.
- Your own memory chain gets `persist` too, and can store it however it likes.

## Write your own

### As a chain

Wire a [Custom Compaction](/blocks/custom-compaction) block and build the strategy from blocks on its **Compact** handle. The chain gets `{ messages, usage, contextWindow }` and returns the messages, `{ messages, persist }`, or `null`.

```
Agent ── compaction → Custom Compaction (Name: drop-old-searches, Threshold: 0.6)
                        └─ compact → JS Runner (…returns input.messages without old search results)
```

### In code

Put a function in Custom Compaction's **Code** param instead. The code runs once when the agent starts and returns the function, which then runs before each step:

```js
return ({ messages }) =>
  messages.map((m, i) =>
    m.role === "tool" && i < messages.length - 10
      ? { ...m, content: m.content.map((p) => ({ ...p, output: { type: "text", value: "[trimmed]" } })) }
      : m,
  );
```

### From npm

The contract, the runner, the built-ins and the helpers ship as `@fluxify/ai/compaction`, for your own plugin's blocks or any code that imports npm packages:

```ts
import {
  type Strategy,
  estimateTokens,   // about four characters a token
  keepFrom,         // index of the first message of the last n steps
  overThreshold,    // has the input reached a share of the window?
  pairSafeStart,    // move a cut back so it does not open with tool results
  pipeline,
  runCompaction,    // run a strategy with the rules enforced
  slidingWindow,
  summarize,
} from "@fluxify/ai/compaction";

/** keeps the system messages, the latest user turn and the last 3 steps */
export const lastSteps: Strategy = {
  name: "lastSteps",
  async compact(input) {
    const { messages } = input;
    if (!overThreshold(input, 0.75)) return null;
    const from = pairSafeStart(messages, keepFrom(messages, 3));
    const user = messages.findLastIndex((m) => m.role === "user");
    if (from <= 0) return null;
    return {
      messages: [
        ...messages.filter((m) => m.role === "system"),
        ...(user >= 0 && user < from ? [messages[user]] : []),
        ...messages.slice(from).filter((m) => m.role !== "system"),
      ],
    };
  },
};

// the same rules the Agent enforces
const r = await runCompaction(pipeline([lastSteps, slidingWindow({ threshold: 0.95 })]), {
  messages, contextWindow: 128_000, state: undefined, model,
});
```

A block of your own that outputs a `Strategy` (with `invoke: ["sync"]`, since the output holds a function) can be wired to the Agent's **Compaction** handle like a Compactor.

## Related

- [Compactor](/blocks/compactor) and [Custom Compaction](/blocks/custom-compaction): the blocks.
- [Agent](/blocks/agent): runs strategies before each step.
- [Memory](/blocks/memory): keeps every message, and the summary.
