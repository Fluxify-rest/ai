---
title: Tool
description: The Tool block gives an Agent one tool made of your own blocks; the chain on its Execute handle gets the model's arguments and returns the result.
---

# Tool

Gives an [Agent](/blocks/agent) one tool. The chain wired to **Execute** is what the tool does: it gets the model's arguments as its input, and its last value is the tool's result.

## When to use it

- Let an agent look something up: a database query, an HTTP call, a key-value read.
- Let an agent act: send a message, create a record, start a workflow with **Trigger Workflow** inside the chain.
- Wire one Tool block per tool to the Agent's **Tools** handle.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name | Yes | | The name the model calls the tool by. Letters, digits, `_` and `-`, up to 64 |
| Description | No | | Tells the model what the tool does and when to use it |
| Input schema | No | An object with no fields | A JSON Schema of the arguments the model passes |
| Timeout (ms) | No | `30000` | How long the agent waits for the chain. `0` waits as long as it takes |
| Approval | No | `never` | `never`, `always` or `condition`. See [Approval](#approval) |
| Approval condition | With `condition` | | Code that returns a function `(input, toolName) => "approve" \| "reject" \| "hold"` |

## Outputs

| Handle | When | Input to the next block |
| :--- | :--- | :--- |
| **Execute** (right) | Each time the model calls the tool | The model's arguments, checked against **Input schema** |

The block ends its chain: it hands the tool to the Agent and has no output handle of its own.

## Example

```
Agent ── tools → Tool (Name: get_order, Input schema: { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] })
                   └─ execute → DB Get Single (orders, id = js:input.id)
```

The model asks for `get_order` with `{ "id": "A-17" }`, the chain reads the order, and the row goes back to the model.

A good **Description** says when to use the tool, not only what it does: `Looks an order up by its id. Use it when the user asks about an order's status or contents.`

## How it behaves

- A chain that fails, or takes longer than **Timeout**, does not fail the agent: the model gets the error message as the tool's result and can try something else.
- Arguments that do not match **Input schema** go back to the model as an error too, and the chain does not run.
- A chain that times out keeps running in the background until it ends; only its result is dropped.
- The agent may call the same tool several times in one step. They run at the same time unless the Agent's **Parallel tool calls** is off.
- Each call shows in the trace as an `execute_tool <name>` step. See [Tracing](/concepts/tracing).

## Approval

**Approval** decides, for each call the model makes, whether it runs right away:

| Approval | What happens to a call |
| :--- | :--- |
| `never` | It runs. The default |
| `always` | It is held until a [Tool Approval](/blocks/tool-approval) block answers it |
| `condition` | **Approval condition** decides: `approve` runs it, `reject` tells the model it was denied, `hold` waits for Tool Approval |

**Approval condition** is code that returns a function. It gets the model's arguments and the tool's name, and returns `"approve"`, `"reject"` or `"hold"`. Auto-approve small refunds and hold the rest:

```js
return (input) => (input.amount < 50 ? "approve" : "hold")
```

- A held call ends the Agent's run with `status: "awaiting_approval"`. See [Agent](/blocks/agent#tool-approval) for how the run resumes, and the [Tool Approval walkthrough](/concepts/tool-approval) for the whole setup.
- The Agent needs a [Memory](/blocks/memory) block: a held call waits in the thread. A tool with **Approval** and no Memory fails the run before the first step.
- A condition that throws, or returns anything else, fails the run.
- The call's `execute_tool` step records the decision. See [Tracing](/concepts/tracing#execute-tool-name).

## Related blocks

- [Agent](/blocks/agent): calls the tools wired to it.
- [MCP Tools](/blocks/mcp-tools): all the tools of a remote MCP server at once.
- [Tool Approval](/blocks/tool-approval): answers a held call.
- **Trigger Workflow** (built into Fluxify): run a workflow from the tool's chain.
