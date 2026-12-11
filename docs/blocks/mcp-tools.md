---
title: MCP Tools
description: The MCP Tools block connects to a remote MCP server and hands all its tools, or the ones you pick, to an Agent.
---

# MCP Tools

Connects to a remote MCP server and hands all its tools, or the ones you pick, to an [Agent](/blocks/agent).

## When to use it

- Use tools a service already publishes over MCP (the Model Context Protocol): a ticket tracker, a docs search, a code host.
- Wire it to the Agent's **Tools** handle next to your own [Tool](/blocks/tool) blocks. Add one MCP Tools block per server.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| MCP server | Yes | | An MCP integration, set up under Integrations |
| Tools | No | All of them | The names of the server's tools to offer. A name the server does not have fails the run |
| Name prefix | No | | Put before every tool name, like `docs_`, so two servers' tools cannot clash. Letters, digits, `_` and `-` |
| Approval | No | `never` | `never`, `always` or `condition`, for every tool of the server. See [Approval](#approval) |
| Approval condition | With `condition` | | Code that returns a function `(input, toolName) => "approve" \| "reject" \| "hold"` |

Set up the server first: see [MCP Servers](https://docs.fluxify.rest/integrations/mcp-servers) in the Fluxify docs.

## Outputs

The block ends its chain: it hands the tools to the Agent and has no output handle of its own.

## Example

```
Agent ── tools → MCP Tools (MCP server: github, Tools: search_issues, create_issue, Name prefix: gh_)
```

The model sees `gh_search_issues` and `gh_create_issue`, with the descriptions and arguments the server gives.

## How it behaves

- The server's tool list is read when the agent starts. Its descriptions and argument schemas go to the model unchanged.
- Characters a model provider does not accept in a tool name become `_`, and names are cut at 64 characters.
- A tool call goes to the server with the model's arguments. Text answers reach the model as text, structured answers as JSON.
- A call the server reports as failed, or that cannot reach the server, goes back to the model as a tool error. It does not fail the agent.
- An MCP server that needs signing in must be connected first, under Integrations. Until then the run fails with a message saying so.
- Each call shows in the trace as an `execute_tool <name>` step. See [Tracing](/concepts/tracing).

## Approval

**Approval** works as on the [Tool](/blocks/tool#approval) block, for every tool of the server. `toolName` is the name the model sees, prefix included, so one condition can treat each tool its own way:

```js
return (input, toolName) =>
  toolName === "gh_delete_repo" ? "reject" : toolName.startsWith("gh_create") ? "hold" : "approve"
```

A held call waits for a [Tool Approval](/blocks/tool-approval) block, and the Agent needs a [Memory](/blocks/memory) block. The [Tool Approval walkthrough](/concepts/tool-approval) shows the whole setup.

## Related blocks

- [Agent](/blocks/agent): calls the tools.
- [Tool](/blocks/tool): a tool built from your own blocks.
- [Tool Approval](/blocks/tool-approval): answers a held call.
