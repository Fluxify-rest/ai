---
title: Getting Started
description: Build a chat route step by step with fluxify/ai, from an AI integration to an Agent with a tool that streams its answer, then give it memory with Memory Migration and Memory.
---

# Getting started

This guide builds a support chat route, `POST /chat`. A user sends a message, an **Agent** answers it, looks orders up with a **Tool** when it needs to, and streams its answer back as it is written. At the end you give it **Memory**, so it remembers the conversation.

You need the plugin added and approved first: see [Add the plugin to a project](/#add-the-plugin-to-a-project).

## 1. Add an AI integration

Open **Integrations** and add an integration in the **AI** group, for example OpenAI with your API key. Give it a name you will recognise, like `openai`. Pick a default model; you can still choose another model in each block.

See [AI Integrations](https://docs.fluxify.rest/integrations/ai-models) for the providers you can use.

## 2. A first answer

Create a route `POST /chat` and build this:

```
Entrypoint → Agent → Response
```

Set the Agent's fields:

| Field | Value |
| :--- | :--- |
| AI integration | `openai` |
| System prompt | `You are the support assistant of an online shop. Answer briefly.` |
| Prompt | `js:getRequestBody().message` |

Wire the Agent's `success` handle to a **Response** block with status `200` and body `js:input.text`.

Send it a message:

```json
{ "chatId": "chat-1", "message": "Hi! What can you help me with?" }
```

The answer comes back as `text`. The Agent's output also holds `steps`, `usage` (the token counts) and `finishReason`. See the [Agent outputs](/blocks/agent#outputs).

## 3. Give the agent a tool

A tool lets the model ask your route for data. Add a **Tool** block and wire it to the Agent's **Tools** handle (bottom left):

| Field | Value |
| :--- | :--- |
| Name | `get_order` |
| Description | `Looks an order up by its id. Use it when the user asks about an order.` |
| Input schema | `{ "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] }` |

Wire the Tool's **Execute** handle to a **DB Get Single** block that reads the `orders` table where `id` is `js:input.id`. The chain gets the model's arguments as `input`, and the row it returns goes back to the model.

```
Entrypoint → Agent (Prompt: js:getRequestBody().message)
               ├─ tools → Tool (get_order) ── execute → DB Get Single (orders, id = js:input.id)
               └─ success → Response 200 (js:input.text)
```

Now ask `"Where is order A-17?"`. The model calls `get_order` with `{ "id": "A-17" }`, reads the row, and answers from it. The Agent's `steps` show the tool call and its result.

::: tip A failing tool does not fail the agent
If the chain fails or times out, the model gets the error message as the tool's result and can try something else. See [Tool](/blocks/tool#how-it-behaves).
:::

## 4. Stream the answer

Streaming sends the answer to the client while the model writes it. It uses Fluxify's [server-sent events](https://docs.fluxify.rest/getting-started/streaming):

1. In **Route settings → Advanced → Streaming**, pick an **SSE broker** (a NATS or Redis integration).
2. Put a **JS Runner** block between the Entrypoint and the Agent that opens the stream:

   ```js
   const body = getRequestBody();
   // check the caller owns this chat before connecting
   return { handle: sse.connect(body.chatId), message: body.message };
   ```

3. On the Agent, set **Prompt** to `js:input.message` and, in the **Streaming** tab, **SSE handle** to `js:input.handle`.

```
Entrypoint → JS Runner (sse.connect) → Agent (Prompt: js:input.message, SSE handle: js:input.handle)
                                         ├─ tools → Tool (get_order) ── execute → DB Get Single
                                         └─ success → Response
```

The client now gets these events while the agent works:

| Event | When | Data |
| :--- | :--- | :--- |
| `text-delta` | A piece of the answer was written | The text |
| `tool-call` | The model asked for a tool | `{ toolCallId, toolName, input }` |
| `tool-result` | A tool returned | `{ toolCallId, toolName, output }` |
| `tool-error` | A tool failed | `{ toolCallId, toolName, error }` |
| `step` | A step ended | The step, as in `steps` |
| `finish` | The answer is complete | `{ finishReason, usage }` |

The stream stays open after `finish`, so later blocks can still send to it. If the client leaves, the agent stops, so a closed tab does not keep using tokens.

See [Events and Transparency](/concepts/events) for every event in detail.

## 5. Add memory

Without memory, every request starts a new conversation. Memory keeps the messages in your own database. You need a PostgreSQL, MySQL or MongoDB integration; this guide calls it `main-db`.

### Create the tables first

Memory needs its tables to exist. Create them once with **Memory Migration**, for example from a setup route:

```
Entrypoint (POST /setup/memory) → Memory Migration (Database: main-db) → Response 200
```

Call `POST /setup/memory` once. Running it again changes nothing, so it is safe to keep. You can also run the block once from its sandbox. Turn on **Dry run** to see the statements without running them.

### Wire Memory to the agent

Add a **Memory** block and wire it to the Agent's **Memory** handle (bottom right):

| Field | Value |
| :--- | :--- |
| Database | `main-db` |
| Thread id | `js:getRequestBody().chatId` |
| Resource id | The signed-in user's id, if you have one |

```
Entrypoint → JS Runner → Agent
                           ├─ tools  → Tool (get_order) ── execute → DB Get Single
                           ├─ memory → Memory (Database: main-db, Thread id: js:getRequestBody().chatId)
                           └─ success → Response
```

On the canvas, Tool blocks hang off the Agent's **tools** handle (bottom left) and the Memory block off its **memory** handle (bottom right). The Tool's **execute** handle, on its right, leads to its chain:

![An Agent with a Tool on its tools handle and a Memory block on its memory handle; the Tool's execute handle leads to an LLM Call](/images/agent-canvas.png)

Now each run loads the newest messages of the thread before it starts (the last 20, by default) and saves the user's message and the model's reply when it ends. Send two messages with the same `chatId` and the second answer knows about the first.

::: info Thread id comes from the request
The Memory block's input is the Agent's request (`{ op: "load" }` or `{ op: "save", ... }`), not the request body. Read the thread id with `getRequestBody()` or another value you have in scope.
:::

Set **Resource id** to tie a thread to its owner: then nobody else's thread can be read or written with it.

## What next

- [Agent](/blocks/agent): stop conditions, tool choice, the **On step** handle.
- [MCP Tools](/blocks/mcp-tools): give the agent the tools of a remote MCP server.
- [Lazy Tools](/blocks/lazy-tools): many tools, loaded only when the agent needs them.
- [Compactor](/blocks/compactor): keep a long chat inside the context window. See [Compaction](/concepts/compaction).
- [Memory](/blocks/memory): load by token budget, save runs, use it with LLM Call.
- [Tracing](/concepts/tracing): see each model and tool call in the run's trace.
