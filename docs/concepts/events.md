---
title: Events and Transparency
description: Every way to see what an AI block did while it runs and after it, the On step handle, streamed SSE events and the full outputs, with the shape of each event.
---

# Events and transparency

These blocks hide nothing. Everything a model or an agent did reaches you in one of three ways:

| Where | When | Good for |
| :--- | :--- | :--- |
| The block's **output** | After the run | Saving, logging, returning it in the response |
| The Agent's **On step** handle | After each step, during the run | Your own logic per step: audit logs, cost limits, alerts |
| **SSE events** | While the model writes | Showing progress to the user live |

Memory follows the same rule: it is stored in [tables you own](/concepts/memory-schema), and the Agent reaches it only through its **Memory** handle.

## The step

One step is one model call, plus the tools it asked for. The Agent's `steps` output, the **On step** handle and the `step` SSE event all give the same shape:

| Field | What it holds |
| :--- | :--- |
| `stepNumber` | `0` for the first step, then `1`, `2`… |
| `text` | What the model wrote in this step. Often empty when it called tools |
| `toolCalls` | `[{ toolCallId, toolName, input }]`: the tools it asked for |
| `toolResults` | `[{ toolCallId, toolName, output }]`: what they returned |
| `toolErrors` | `[{ toolCallId, toolName, error }]`: the ones that failed, with the error message |
| `finishReason` | Why the step ended: `stop`, `tool-calls`, `length`… |
| `usage` | The step's token counts: `inputTokens`, `outputTokens`, `totalTokens` |
| `compactions` | Only when a [compaction](/concepts/compaction) ran before the step: `[{ type: "compaction", strategy, before, after, error?, ... }]` |

`toolCallId` joins a call to its result or error.

## The On step handle

Wire a chain to the Agent's **On step** handle (top right). It runs after every step, with the step as its `input`, and the agent waits for it before the next step.

```
Agent ── onStep → DB Insert (agent_steps, { step: js:input.stepNumber, tokens: js:input.usage.totalTokens })
```

- What the chain returns is ignored.
- If the chain fails, the run stops and the Agent fails with that error. Use it on purpose, for example to stop a run that used too many tokens.

## SSE events

Set the **SSE handle** of LLM Call or Agent to a route's stream handle (see [Getting Started](/getting-started#_4-stream-the-answer)), and the client gets these events. The event name is the SSE `event:` field.

| Event | Sent by | Data |
| :--- | :--- | :--- |
| `text-delta` | LLM Call, Agent | The next piece of text, as plain text (not JSON) |
| `tool-call` | Agent | `{ toolCallId, toolName, input }` |
| `tool-result` | Agent | `{ toolCallId, toolName, output }` |
| `tool-error` | Agent | `{ toolCallId, toolName, error }` |
| `step` | Agent | The step, as above |
| `finish` | LLM Call, Agent | `{ finishReason, usage }`, the total token counts |

- The stream stays open after `finish`. Close it yourself, or let the route's flow end.
- If the client leaves, the run stops, so a closed tab does not keep using tokens.
- With object output, a retried answer of LLM Call is streamed again from the start.

A browser client:

```js
const events = new EventSource("/chat-stream?chat=chat-1");
events.addEventListener("text-delta", (e) => (answer.textContent += e.data));
events.addEventListener("tool-call", (e) => showSpinner(JSON.parse(e.data).toolName));
events.addEventListener("finish", () => events.close());
```

A route that is called with `POST` needs a client that reads a streamed `fetch` response instead of `EventSource`. See [Streaming responses](https://docs.fluxify.rest/getting-started/streaming).

## The outputs

When the run ends, the output holds everything again in one place:

- **LLM Call**: `{ text, object, finishReason, usage, response: { messages } }`.
- **Agent**: `{ text, object, steps, usage, finishReason, response: { messages } }`.

`response.messages` is the model's reply as messages, the same ones Memory saves. Append them to your own history if you keep one.

The [trace](/concepts/tracing) records the same calls with timings, for monitoring.
