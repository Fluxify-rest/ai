---
title: Fluxify AI
description: What the fluxify/ai plugin adds to Fluxify (model calls, agents, tools and memory), how to add it to a project, and which Fluxify version it needs.
---

# Fluxify AI

**fluxify/ai** is the official AI plugin for [Fluxify](https://docs.fluxify.rest). It adds blocks that call AI models, run agents that use tools, and keep conversations in your own database. You build with them on the canvas like any other block.

## What you get

| Block | What it does |
| :--- | :--- |
| [LLM Call](/blocks/llm-call) | Asks a model once, for text or a JSON object that matches a schema |
| [Agent](/blocks/agent) | A model that calls the tools wired to it, step by step, until it has an answer |
| [Tool](/blocks/tool) | One tool for an Agent, made of your own blocks |
| [MCP Tools](/blocks/mcp-tools) | All the tools of a remote MCP server, or the ones you pick |
| [Lazy Tools](/blocks/lazy-tools) | Tools the agent searches for and loads only when it needs them |
| [Tool Approval](/blocks/tool-approval) | Approves or rejects a tool call an Agent is holding for a person |
| [Compactor](/blocks/compactor) | Keeps a long conversation inside the model's context window, with a sliding window or a summary |
| [Custom Compaction](/blocks/custom-compaction) | Your own compaction strategy, from a chain or code |
| [Memory](/blocks/memory) | Keeps a conversation's messages in PostgreSQL, MySQL or MongoDB |
| [Memory Migration](/blocks/memory-migration) | Creates the tables Memory uses |

Some things hold for every block:

- **Nothing is hidden.** Every block returns its full result: the text, the token counts, every step an agent took. Memory is stored in tables you own and can query.
- **Streaming.** LLM Call and Agent can stream the answer to the client as it is written, with [server-sent events](https://docs.fluxify.rest/getting-started/streaming).
- **Long conversations.** [Compaction](/concepts/compaction) keeps what the model is sent inside its context window, and [Lazy Tools](/blocks/lazy-tools) keep a large tool set out of every request.
- **Tracing.** Every model call, tool call and agent run shows as a step in the run's trace, with the model and token counts. See [Tracing](/concepts/tracing).

## Requirements

- A Fluxify version whose plugin SDK is **2026.12.1001 or newer**. An older Fluxify refuses the plugin when you add it, with a message that names both versions. Fluxify v0.5.0-alpha.1 and older are too old.
- An **AI integration** (OpenAI, Anthropic, Google Gemini, Mistral or any OpenAI-compatible service) for LLM Call and Agent. See [AI Integrations](https://docs.fluxify.rest/integrations/ai-models).
- For Memory: a **PostgreSQL, MySQL or MongoDB** database integration.
- For MCP Tools: an **MCP server** integration. See [MCP Servers](https://docs.fluxify.rest/integrations/mcp-servers).

## Add the plugin to a project

1. Open **Settings → Plugins** in your project and choose **Add plugin**. You need the Creator role.
2. Pick one of these:
   - **npm**: the package `@fluxify/ai` with an exact version, like `@fluxify/ai@0.1.0`.
   - **Upload**: the plugin's `.tgz` file.
3. The plugin is listed as **Pending approval**. Select it and press **Review & approve**.

When you approve it, the plugin asks to use three kinds of integrations: **AI** (for LLM Call, Agent and Compactor's summaries), **MCP** (for MCP Tools) and **database** (for Memory and Memory Migration). It can only use the integrations you pick in its blocks.

The blocks then show in the block picker under **Plugins → fluxify → ai**: Agent at the top, LLM Call in `llm`, Memory and Memory Migration in `memory`, Tool, MCP Tools, Lazy Tools and Tool Approval in `tools`, Compactor and Custom Compaction in `compaction`. Each block's **Docs** tab describes it in full.

![The Add block panel open at Plugins / fluxify / ai, with the llm, memory and tools folders and the Agent block](/images/block-picker.png)

More on adding plugins: [Adding a Plugin](https://docs.fluxify.rest/plugins/installing) and [Approval and Permissions](https://docs.fluxify.rest/plugins/approving).

## Next

- [Getting Started](/getting-started): build a chat route with an agent, a tool and streaming, then give it memory.
- [Memory Schema](/concepts/memory-schema): the tables Memory keeps conversations in.
