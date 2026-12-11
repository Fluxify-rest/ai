# fluxify/ai

Official AI agent blocks for [Fluxify](https://github.com/Fluxify-rest/Fluxify): model calls, agents, tools and memory, built on Fluxify's AI integrations and the [AI SDK](https://ai-sdk.dev).

Every block returns full results and per-step details; memory is stored in your own database, with no hidden state. Each block's **Docs** tab in Fluxify describes it in full.

## Blocks

| Block | What it does | Outputs |
| :--- | :--- | :--- |
| **LLM Call** `fluxify/ai/llm/call` | One model call: system prompt, prompt and/or AI SDK messages; text or a JSON object checked against a JSON Schema (asked again up to Retries); temperature, max tokens, top P, stop sequences, seed, retries; optional SSE streaming | `success`: `{ text, object?, finishReason, usage, response: { messages } }`; `failure`: the error |
| **Agent** `fluxify/ai/agent` | Everything LLM Call takes, plus a tool loop: max steps, stop on tools, tool choice, parallel tool calls on/off. Body handles: **tools** (many), **memory** (one), **onStep** (runs after every step). SSE: `text-delta`, `tool-call`, `tool-result`, `tool-error`, `step`, `finish` | `success`: `{ text, object?, steps[], usage, finishReason, response: { messages } }`; `failure`: the error |
| **Tool** `fluxify/ai/tools/tool` | One tool for an Agent: name, description, input JSON Schema, timeout. Its **execute** chain gets the arguments and returns the result; a failure goes back to the model as a tool error | Hands the tool to the Agent (no output handle) |
| **MCP Tools** `fluxify/ai/tools/mcp` | The tools of a remote MCP server (an `mcp` integration), all or picked by name, with an optional name prefix | Hands the tools to the Agent (no output handle) |
| **Memory** `fluxify/ai/memory/memory` | A thread's messages in PostgreSQL, MySQL or MongoDB: thread id, resource id, load the last N or a token budget, table prefix, save runs. Answers the Agent's memory handle, or runs Load / Save on its own | Load: `ModelMessage[]`; Save: `{ threadId, saved }` |
| **Memory Migration** `fluxify/ai/memory/migration` | Creates the memory tables (Mongo: collections and indexes), optionally the runs table; idempotent; dry run returns the statements | `{ statements, dryRun }` |

All model, tool and agent work is traced with [OpenTelemetry GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/) names: a `chat <model>` span per model call, `execute_tool <name>` per tool call and `invoke_agent` per Agent run, with `gen_ai.*` attributes. Prompts, answers and tool arguments are only recorded with **Record content in traces** on.

## Quick example

A support chat that looks orders up and remembers the conversation:

```
POST /chat → Agent (AI integration: openai, Prompt: js:input.body.message, SSE handle: js:input.sse)
               ├─ tools  → Tool (get_order, input { id: string }) ── execute → DB Get Single (orders)
               ├─ tools  → MCP Tools (MCP server: docs, Name prefix: docs_)
               ├─ memory → Memory (Database: main-db, Thread id: js:getRequestBody().chatId)
               └─ success → Response 200 (js:input.text)
```

Run **Memory Migration** (Database: main-db) once before, from a setup route or a workflow.

### The memory contract

The Agent runs the chain on its **memory** handle twice: with `{ op: "load" }` before the run (the chain returns the history, a `ModelMessage[]`), and with `{ op: "save", messages, run }` after it (`messages` is the new input and the model's reply). The Memory block answers this, and so can any chain of your own blocks. See `src/lib/memory.ts`.

## Develop

```sh
bun install
bun test                     # unit tests, no network or Docker
bun run test:containers      # Memory and Memory Migration against real databases (Docker)
bun run build                # writes dist/, fluxify.json and fluxify-ai-<version>.tgz
bun run lint                 # Biome (pinned in devDependencies)
bun run typecheck            # tsc
```

CI (`.github/workflows/ci.yml`) runs all of these, plus `bun run docs:build` and a check that the package ships no docs, on every pull request and push to `main`. A release workflow must call it first (`uses: ./.github/workflows/ci.yml`) and publish only when it passes.

- **Unit tests** (`*.test.ts`) run each block with `runBlock` from `@fluxify/sdk/testing`, a scripted `MockLanguageModelV4` from `ai/test`, and fake integrations (AI, MCP, database adapters).
- **Container tests** (`*.containers.test.ts`) only run with `CONTAINERS=1`. They start `postgres:17-alpine`, `mysql:8.4` and `mongo:8` with the docker CLI on random ports, run the blocks against them, and remove the containers afterwards. They cover migrating twice, dry runs, save and load round trips, concurrent saves to one thread, and the runs table.

Icons live in `icons/` (see `icons/NOTICE.md`: Tabler glyphs on a lime badge, and the Fluxify logo for the scope folder). Add a block with `bun x fluxify-cli blocks create <folder>/<name>`. Only blocks listed in `src/index.ts` ship. Code shared by two or more blocks lives in `src/lib`.

## Docs

The user docs live in `docs/` (VitePress, the same theme as the Fluxify docs) and are published at https://fluxify-rest.github.io/ai/, with `llms.txt` and `llms-full.txt` for AI agents.

```sh
bun run docs:dev       # local preview with hot reload
bun run docs:build     # writes docs/.vitepress/dist; fails on dead links
bun run docs:preview   # serves the built site
```

Every page needs `title` and `description` frontmatter: they feed `llms.txt`, and a page without them prints a `[docs] ... has no title` warning. `.github/workflows/docs.yml` deploys to GitHub Pages on every push to `main` that touches the docs, and only runs in `Fluxify-rest/ai` (forks never deploy). Set the repo's Pages source to **GitHub Actions** once. VitePress is a dev dependency only: the plugin package ships `dist`, `icons` and `fluxify.json`, never the docs.

## Dependencies

`@fluxify/sdk`, `zod`, `ai` and `@ai-sdk/provider` are **peer dependencies**: the Fluxify worker provides them (its host packages), and the build leaves them out of the bundle. Never move them to `dependencies`. `mongodb` and `mysql2` are dev dependencies for the container tests only.

`ctx.span` attributes need `@fluxify/sdk >= 2026.12.1001`.
