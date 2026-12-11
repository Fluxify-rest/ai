# fluxify/ai

Official AI agent blocks for [Fluxify](https://github.com/Fluxify-rest/Fluxify): LLM calls, agents, tools and memory helpers, built on Fluxify's AI integrations and the [AI SDK](https://ai-sdk.dev).

Plan: `CBE/.issue-tracker/ai-agents-package/README.md` in the Fluxify monorepo checkout.

## Blocks

| Block | Status |
| :--- | :--- |
| `llm/generate`: prompt in, `{ text, usage, finishReason }` out | Done |
| `agent/`, `tools/`, `memory/` | Planned, see each folder's README |

## Develop

```sh
bun install
bun test
bun run build   # writes dist/, fluxify.json and fluxify-ai-<version>.tgz
bun x @biomejs/biome check .
```

Add a block with `bun x fluxify-cli blocks create <folder>/<name>`. Only blocks listed in `src/index.ts` ship.

## Dependencies

`@fluxify/sdk`, `zod`, `ai` and `@ai-sdk/provider` are **peer dependencies**: the Fluxify worker provides them (its host packages), and the build leaves them out of the bundle. Never move them to `dependencies`.

`ctx.span` attributes and `ctx.telemetry` need `@fluxify/sdk >= 2026.12.1001`. Spans use the OpenTelemetry GenAI attribute names (`gen_ai.*`).
