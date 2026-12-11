---
title: Lazy Tools
description: The Lazy Tools block groups tools an Agent does not show the model up front; the model finds them with search_tools and loads them with load_tools.
---

# Lazy Tools

Groups tools the [Agent](/blocks/agent) does not show the model up front. The model finds them with `search_tools` and makes them callable with `load_tools`, so a large tool set does not fill every request.

## When to use it

- An agent with many tools, where most requests need only a few: a CRM's dozens of actions, several MCP servers.
- Keep the prompt small and cheap: only the tools the model loaded are sent with each step.
- A handful of tools is simpler wired straight to the Agent's **Tools** handle.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name prefix | No | | Put before every tool name in the group with `_`, like `crm` → `crm_create_contact`. Letters, digits, `_` and `-` |
| Description | No | | What the group's tools are for. `search_tools` lists it with the group |
| **Tools** handle (bottom left) | No | | [Tool](/blocks/tool), [MCP Tools](/blocks/mcp-tools) and other Lazy Tools blocks, as many as you like |

## Outputs

The block ends its chain: it hands the group to the Agent and has no output handle of its own.

## Example

```
Agent ── tools → Tool (get_order)                          always sent
       └ tools → Lazy Tools (Name prefix: crm, Description: Contacts and deals)
                   ├─ tools → MCP Tools (MCP server: hubspot)
                   └─ tools → Lazy Tools (Name prefix: contacts)
                                └─ tools → Tool (create)   the model sees crm_contacts_create
```

The model first sees `get_order`, `search_tools` and `load_tools`. A conversation then goes like this:

```json
search_tools({ "query": "create contact" })
→ { "groups": [{ "prefix": "crm", "description": "Contacts and deals", "tools": 12 },
               { "prefix": "crm_contacts", "tools": 1 }],
    "tools": [{ "name": "crm_contacts_create", "description": "Creates a contact", "loaded": false }] }

load_tools({ "names": ["crm_contacts_create"] })
→ { "loaded": ["crm_contacts_create"], "unknown": [] }
```

From the next step on, `crm_contacts_create` is sent with the other tools.

## How it behaves

- With a Lazy Tools block wired, the Agent adds two tools: `search_tools(query, prefix?)` and `load_tools(names)`. Without one, neither exists.
- `search_tools` matches the words of the query against tool names, descriptions and group prefixes, best matches first. It lists the groups (under `prefix`, when given) with how many tools each has, and up to 20 tools. An empty query lists every tool.
- `load_tools` returns `{ loaded, unknown }`. Loaded tools are callable from the next step on. Past the Agent's **Max loaded tools** in one run, the rest come back as `notLoaded` with a `reason`.
- Each tool keeps the **Approval** of its own [Tool](/blocks/tool#approval) or [MCP Tools](/blocks/mcp-tools#approval) block. See the [Tool Approval walkthrough](/concepts/tool-approval).
- A call to a lazy tool that was not loaded yet loads it and runs it in the same step.
- Tools loaded earlier in the conversation stay loaded: the Agent finds the `load_tools` calls and the lazy tools called in the history, so a conversation kept with [Memory](/blocks/memory) keeps its tools.
- Loaded tools are only ever added, in load order, after the eager ones. The tool list a provider caches only gets longer.
- Nested prefixes join with `_`. Every full name must use letters, digits, `_` and `-` and be at most 64 characters, and no two tools may share a name, `search_tools` and `load_tools` included. The Agent checks this before the first step and names both tools in the error.
- `search_tools` and `load_tools` show in the trace as `execute_tool` steps, with `fluxify.tools.found`, `fluxify.tools.loaded` and `fluxify.tools.unknown`. A tool loaded by calling it shows as `auto_load_tool <name>`. See [Tracing](/concepts/tracing).

## Related blocks

- [Agent](/blocks/agent): searches and loads the tools.
- [Tool](/blocks/tool) and [MCP Tools](/blocks/mcp-tools): the tools a group holds.
