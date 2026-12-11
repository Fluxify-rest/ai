---
title: Memory
description: The Memory block keeps a conversation's messages in your own PostgreSQL, MySQL or MongoDB database, for an Agent's Memory handle or as standalone Load and Save steps.
---

# Memory

Stores the messages of a conversation (a thread) in your own PostgreSQL, MySQL or MongoDB database, and loads the latest ones back. Wire it to an [Agent](/blocks/agent)'s **Memory** handle, or use it on its own to load and save around an [LLM Call](/blocks/llm-call).

## When to use it

- A chat that should remember earlier turns: wire it to the Agent's **Memory** handle.
- Keep a history next to an LLM Call: **Load** before the call, **Save** after it.
- Run [Memory Migration](/blocks/memory-migration) once first: it creates the tables this block uses.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | A PostgreSQL, MySQL or MongoDB integration |
| Table prefix | No | `ai_` | The prefix Memory Migration used |
| Operation | No | `agent` | `agent` answers the Agent's Memory handle, `load` and `save` run on their own |
| Thread id | Yes | | Which conversation, like a chat id from the request |
| Resource id | No | | Who owns the thread, like a user id. Set: other resources' threads read as empty and cannot be written |
| Load (agent, load) | No | `last messages` | `last messages` or `token budget` |
| Last messages | No | `20` | How many of the newest messages to load, up to `1000` |
| Token budget | No | `4000` | Load the newest messages that fit in about this many tokens |
| Start at summary (agent, load) | No | On | Load from the thread's latest [compaction](/concepts/compaction) summary on. Off: ignore summaries and load as before |
| Messages (save) | Yes, to save | | Code that returns the messages to append, in AI SDK format |
| Summary (save) | No | | Code that returns summary messages to save first, flagged, like a [Compactor](/blocks/compactor)'s `persist` |
| Run (save) | No | | Code that returns `{ steps, usage, finishReason }` to store with **Save runs** |
| Save runs (agent, save) | No | Off | Also store each run's steps and token usage. Needs the runs table |

The block's input handle is at the top, so it sits neatly under the Agent's **Memory** handle.

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `source` | Loaded | The messages, oldest first, ready to pass to an LLM Call or Agent |
| `source` | Saved | `{ threadId, saved }`: how many messages were added, summaries included |

## Example

With an Agent:

```
Agent (Prompt: js:getRequestBody().message)
  └─ memory → Memory (Database: main-db, Thread id: js:getRequestBody().chatId)
```

On the Agent's handle, the block's input is the Agent's request, `{ op: "load" }` or `{ op: "save", ... }`. Read the thread id from the request with `getRequestBody()`, not from `input`.

Around an LLM Call:

```
Memory (load) → LLM Call (Messages: return input, Prompt: js:getRequestBody().message)
  → Memory (save, Messages: return [{ role: "user", content: getRequestBody().message }, ...input.response.messages])
  → Response
```

## How it behaves

- On the Agent's Memory handle it loads before the run and appends the new messages (the prompt and the model's reply) after it. Nothing else is stored: no hidden state.
- A compaction's summary (the Agent's `persist`, or **Summary** on its own) is saved right before the run's messages, with `{ "summary": true }` as its `meta`. Loading then starts at the latest summary, so a long thread does not grow back past the context window on the next turn. Every message stays stored; turn **Start at summary** off to load past it.
- A summary written during a run may cover some of that run's first steps, which are saved too. The next load then holds both: nothing is lost, and the model just sees those steps twice.
- Messages are kept in the order they were saved, numbered by the database, even when two runs save to the same thread at once.
- A thread is created the first time something is saved to it.
- Loading never starts with a tool result whose tool call was cut off, since models refuse that.
- The token budget is an estimate, about four characters a token.
- Inside a **DB Transaction** on PostgreSQL or MySQL, saving takes part in the transaction.
- Missing tables fail the run with a message to run Memory Migration. **Save runs** without the runs table fails before anything is saved.

The tables and their columns are described in [Memory Schema](/concepts/memory-schema).

## Related blocks

- [Memory Migration](/blocks/memory-migration): creates the tables.
- [Agent](/blocks/agent): uses it through its Memory handle.
- [LLM Call](/blocks/llm-call): pair it with Load and Save.
- [Compactor](/blocks/compactor): writes the summary loading starts from.
