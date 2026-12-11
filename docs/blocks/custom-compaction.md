---
title: Custom Compaction
description: The Custom Compaction block is your own compaction strategy for an Agent, written as a chain or as a function in code.
---

# Custom Compaction

A compaction strategy you write: the chain wired to **Compact**, or a function in **Code**, gets the messages and returns the ones to send instead. Wire it to an [Agent](/blocks/agent)'s **Compaction** handle.

## When to use it

- Drop or shorten what only your app knows is safe to drop: old search results, large tool outputs, a log the model already read.
- Mix it with [Compactor](/blocks/compactor) blocks on the same handle: they run one after another, in handle order.
- Writing a plugin or code that imports npm packages instead? Import the same contract from `@fluxify/ai/compaction`. See [Compaction](/concepts/compaction#from-npm).

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name | No | `custom` | Names the strategy in events and the trace. Letters, digits, `_` and `-` |
| Threshold | No | Every step | Run only once this share of the context window is in use, from `0` to `1` |
| Code | No | | Code that returns a function `({ messages, usage, contextWindow }) => messages`. Used instead of the chain |
| **Compact** handle (right) | Without Code | | A chain that gets `{ messages, usage, contextWindow }` and returns the messages |

## Outputs

| Handle | When | Input to the next block |
| :--- | :--- | :--- |
| **Compact** (right) | Before a step, once the threshold is reached | `{ messages, usage, contextWindow }` |

The block ends its chain: it hands the strategy to the Agent and has no output handle of its own.

## Example

Trim tool results older than the last 10 messages, with code:

```
Agent ── compaction → Custom Compaction (Threshold: 0.6, Code: …)
```

```js
return ({ messages }) =>
  messages.map((m, i) =>
    m.role === "tool" && i < messages.length - 10
      ? { ...m, content: m.content.map((p) => ({ ...p, output: { type: "text", value: "[trimmed]" } })) }
      : m,
  );
```

The calls and results stay paired, so the result passes every rule. The same with a chain:

```
Agent ── compaction → Custom Compaction (Threshold: 0.6)
                        └─ compact → JS Runner (the same function's body, on input.messages)
```

## How it behaves

- Return the new list of AI SDK messages, `{ messages, persist }` to also keep a summary with the conversation, or `null` to leave it as it is.
- `usage` is the last model call's token usage, when there was one. `contextWindow` is the Agent's **Context window**.
- A result that drops a system message or the latest user message, splits a tool call from its result, or is not a list of messages is refused: the conversation stays as it was and the step's `compactions` holds the error. So does a chain or code that fails. To drop messages, keep the system messages and the latest user message, and cut right before an assistant or user message, never between a tool call and its result.
- **Code** runs once, when the agent starts, and must return a function. The function then runs before each step.
- Each run shows in the [trace](/concepts/tracing) as a `compaction <name>` step.

## Related blocks

- [Compactor](/blocks/compactor): the built-in sliding window and summary.
- [Agent](/blocks/agent): runs it through its **Compaction** handle.
