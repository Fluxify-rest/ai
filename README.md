# fluxify/ai

Official AI agent blocks for [Fluxify](https://github.com/Fluxify-rest/Fluxify): model calls, agents, tools, memory and compaction, built on Fluxify's AI integrations and the [AI SDK](https://ai-sdk.dev).

Every block returns full results and per-step details; memory is stored in your own database, with no hidden state. Each block's **Docs** tab in Fluxify describes it in full.

## Blocks

| Block | What it does | Outputs |
| :--- | :--- | :--- |
| **LLM Call** `fluxify/ai/llm/call` | One model call: system prompt, prompt and/or AI SDK messages; text or a JSON object checked against a JSON Schema (asked again up to Retries); temperature, max tokens, top P, stop sequences, seed, retries; optional SSE streaming | `success`: `{ text, object?, finishReason, usage, response: { messages } }`; `failure`: the error |
| **Agent** `fluxify/ai/agent` | Everything LLM Call takes, plus a tool loop: max steps, stop on tools, tool choice, parallel tool calls on/off, max loaded tools, context window. Body handles: **tools** (many), **memory** (one), **onStep** (runs after every step), **onApproval** (runs when calls are held), **compaction** (many, run before every step). Tool approval: a held call ends the run with `awaiting_approval`, a pending approval blocks the thread, approval parts in the caller's messages are dropped. Tool names are checked at the start (provider rule, duplicates name both sources). SSE: `text-delta`, `tool-call`, `tool-result`, `tool-error`, `step`, `finish` | `success`: `{ status, pending?, text, object?, steps[], usage, finishReason, response: { messages } }`; `failure`: the error |
| **Tool** `fluxify/ai/tools/tool` | One tool for an Agent: name, description, input JSON Schema, timeout, approval (`never`, `always`, or a condition returning approve / reject / hold). Its **execute** chain gets the arguments and returns the result; a failure goes back to the model as a tool error | Hands the tool to the Agent (no output handle) |
| **MCP Tools** `fluxify/ai/tools/mcp` | The tools of a remote MCP server (an `mcp` integration), all or picked by name, with an optional name prefix and an approval for every tool | Hands the tools to the Agent (no output handle) |
| **Lazy Tools** `fluxify/ai/tools/lazy` | A group of Tool, MCP Tools or nested Lazy Tools blocks the model does not see up front: prefix (nested ones join with `_`) and description. The Agent adds `search_tools` and `load_tools`, sends lazy tools once loaded (add only), keeps tools loaded earlier in the history, and loads a lazy tool called by name | Hands the group to the Agent (no output handle) |
| **Tool Approval** `fluxify/ai/tools/approval` | Approves or rejects a call an Agent held: appends a `tool-approval-response` to the thread in Memory (database, table prefix, thread id, resource id, approval id, decision, reason). The approval must be waiting; the next Agent run on the thread resumes | `{ threadId, approvalId, approved, toolName, input }` |
| **Compactor** `fluxify/ai/compaction/compactor` | A compaction strategy: sliding window (max messages / tokens) or summarize (keep steps, optional cheaper model, prompt), each with a threshold. Or, with Operation run, compacts Messages on its own before an LLM Call | Agent: the strategy; run: `{ messages, event, persist }` |
| **Custom Compaction** `fluxify/ai/compaction/custom` | Your own strategy: its **compact** chain, or a function from its Code param, gets `{ messages, usage, contextWindow }` and returns messages; optional threshold | Hands the strategy to the Agent (no output handle) |
| **Memory** `fluxify/ai/memory/memory` | A thread's messages in PostgreSQL, MySQL or MongoDB: thread id, resource id, load the last N or a token budget, start at the latest summary (default on), table prefix, save runs, summary. Answers the Agent's memory handle, or runs Load / Save on its own | Load: `ModelMessage[]`; Save: `{ threadId, saved }` |
| **Memory Migration** `fluxify/ai/memory/migration` | Creates the memory tables (Mongo: collections and indexes), optionally the runs table; idempotent; dry run returns the statements | `{ statements, dryRun }` |

All model, tool and agent work is traced with [OpenTelemetry GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/) names: a `chat <model>` span per model call, `execute_tool <name>` per tool call and `invoke_agent` per Agent run, with `gen_ai.*` attributes. Compaction adds `compaction <strategy>` spans and lazy tools `auto_load_tool <name>`, with `fluxify.*` attributes. Prompts, answers and tool arguments are only recorded with **Record content in traces** on.

## Quick example

A support chat that looks orders up and remembers the conversation:

```
POST /chat → Agent (AI integration: openai, Prompt: js:input.body.message, SSE handle: js:input.sse)
               ├─ tools  → Tool (get_order, input { id: string }) ── execute → DB Get Single (orders)
               ├─ tools  → MCP Tools (MCP server: docs, Name prefix: docs_)
               ├─ tools  → Lazy Tools (Name prefix: crm) ── tools → MCP Tools (MCP server: hubspot)
               ├─ memory → Memory (Database: main-db, Thread id: js:getRequestBody().chatId)
               ├─ compaction → Compactor (Strategy: summarize, Model: gpt-4o-mini)
               └─ success → Response 200 (js:input.text)
```

Run **Memory Migration** (Database: main-db) once before, from a setup route or a workflow.

### The tool-provider contract

A branch of the Agent's **tools** handle hands over a tool (`{ name, description, inputSchema, call }`), a list of tools, or a lazy group (`{ lazy: true, prefix, description, children }`). The Agent flattens them once at the start. See `src/lib/tools.ts`.

### Compaction and `@fluxify/ai/compaction`

A strategy is `{ name, compact(input) }`: `input` is `{ messages, usage?, contextWindow, state, model, signal? }`, the result `{ messages, state?, event?, persist? }` or `null`. The runner keeps the history when a strategy throws or returns messages that drop a system message or the latest user message, split a tool call from its result, or are not valid AI SDK messages. The contract, runner, built-ins (`slidingWindow`, `summarize`, `pipeline`) and helpers ship as the npm subpath `@fluxify/ai/compaction`:

```ts
import { pipeline, slidingWindow, summarize, type Strategy } from "@fluxify/ai/compaction";
```

`bun run build` bundles it to `compaction/` (with its `.d.ts`, `ai` left external) before `fluxify-cli build`, which wipes `dist/` and packs the tarball. See `src/compaction/` and the [Compaction](https://fluxify-rest.github.io/ai/concepts/compaction) docs page.

### The memory contract

The Agent runs the chain on its **memory** handle twice: with `{ op: "load" }` before the run (the chain returns the history, a `ModelMessage[]`), and with `{ op: "save", messages, run, persist? }` after it (`messages` is the new input and the model's reply, `persist` a compaction's summary). Memory saves `persist` flagged with `{ "summary": true }` in `meta`, and loads from the latest one. The Memory block answers this, and so can any chain of your own blocks. See `src/lib/memory.ts`.

## Develop

```sh
bun install
bun test                     # unit tests, no network or Docker
bun run test:containers      # Memory and Memory Migration against real databases (Docker)
bun run build                # writes compaction/, dist/, fluxify.json and fluxify-ai-<version>.tgz
bun run lint                 # Biome (pinned in devDependencies)
bun run typecheck            # tsc
```

CI (`.github/workflows/ci.yml`) runs all of these, plus `bun run docs:build` and a check that the package ships no docs, on every pull request and push to `main`. A release workflow must call it first (`uses: ./.github/workflows/ci.yml`) and publish only when it passes.

- **Unit tests** (`*.test.ts`) run each block with `runBlock` from `@fluxify/sdk/testing`, a scripted `MockLanguageModelV4` from `ai/test`, and fake integrations (AI, MCP, database adapters).
- **Container tests** (`*.containers.test.ts`) only run with `CONTAINERS=1`. They start `postgres:17-alpine`, `mysql:8.4` and `mongo:8` with the docker CLI on random ports, run the blocks against them, and remove the containers afterwards. They cover migrating twice, dry runs, save and load round trips, concurrent saves to one thread, the runs table, and summaries.

Icons live in `icons/` (see `icons/NOTICE.md`: Tabler glyphs on a lime badge, and the Fluxify logo for the scope folder). Add a block with `bun x fluxify-cli blocks create <folder>/<name>`. Only blocks listed in `src/index.ts` ship. Code shared by two or more blocks lives in `src/lib`.

## Docs

The user docs live in `docs/` (VitePress, the same theme as the Fluxify docs) and are published at https://fluxify-rest.github.io/ai/, with `llms.txt` and `llms-full.txt` for AI agents.

```sh
bun run docs:dev       # local preview with hot reload
bun run docs:build     # writes docs/.vitepress/dist; fails on dead links
bun run docs:preview   # serves the built site
```

Every page needs `title` and `description` frontmatter: they feed `llms.txt`, and a page without them prints a `[docs] ... has no title` warning. `.github/workflows/docs.yml` deploys to GitHub Pages on every push to `main` that touches the docs, and only runs in `Fluxify-rest/ai` (forks never deploy). Set the repo's Pages source to **GitHub Actions** once. VitePress is a dev dependency only: the plugin package ships `dist`, `compaction`, `icons` and `fluxify.json`, never the docs.

## Dependencies

`@fluxify/sdk`, `zod`, `ai` and `@ai-sdk/provider` are **peer dependencies**: the Fluxify worker provides them (its host packages), and the build leaves them out of the bundle. Never move them to `dependencies`. `mongodb` and `mysql2` are dev dependencies for the container tests only.

`ctx.span` attributes need `@fluxify/sdk >= 2026.12.1001`.
