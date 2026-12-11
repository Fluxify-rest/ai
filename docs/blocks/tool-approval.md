---
title: Tool Approval
description: The Tool Approval block approves or rejects a tool call an Agent held, by saving the decision to the thread in Memory; the next Agent run on the thread resumes.
---

# Tool Approval

Answers a tool call an [Agent](/blocks/agent) held for approval. It appends the decision to the thread in [Memory](/blocks/memory); the next Agent run on that thread runs the call, or tells the model it was rejected.

## When to use it

- A person approves a risky call: a refund, a delete, an email to a customer.
- Put it on its own route, like `POST /approve`, behind your own sign-in and checks: whoever can reach the route can answer.
- The tool's **Approval** decides which calls are held: `always`, or a condition that returns `hold`. See [Tool](/blocks/tool#approval) and [MCP Tools](/blocks/mcp-tools#approval).

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | The database of the Agent's **Memory** block |
| Table prefix | No | `ai_` | The Memory block's table prefix |
| Thread id | Yes | | The thread the Agent held the call in |
| Resource id | When Memory sets one | | The Memory block's resource id. Set it whenever Memory does: empty, the block does not check who owns the thread |
| Approval id | Yes | | The `approvalId` of a call in the Agent's `pending` |
| Decision | Yes | | `approve` or `reject` |
| Reason | No | | Who decided, or why. Kept in the thread and the trace; a rejection's reason goes to the model |

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `source` | The decision was saved | `{ threadId, approvalId, approved, toolName, input }` |

## Example

A support bot whose refunds wait for a person. The chat route holds the call and posts it to Slack; the approve route answers it and runs the agent again, which carries out the refund:

```
Entrypoint (POST /chat) → Agent (Prompt: js:getRequestBody().message)
                            ├─ tools      → Tool (refund, Approval: always)
                            ├─ memory     → Memory (Thread id: js:getRequestBody().chatId)
                            ├─ onApproval → Slack (js:input.pending)
                            └─ success    → Response 200 (js:input)

Entrypoint (POST /approve) → Tool Approval (Thread id: js:getRequestBody().chatId,
                                            Approval id: js:getRequestBody().approvalId,
                                            Decision: js:getRequestBody().decision,
                                            Reason: js:input.user.email)
                               └─ Agent (same tools and Memory) → Response 200 (js:input.text)
```

The first run answers with:

```json
{
  "status": "awaiting_approval",
  "pending": [
    { "approvalId": "aitxt-4f2…", "toolCallId": "call_1", "toolName": "refund", "input": { "orderId": "A-17", "amount": 80 } }
  ],
  "text": "",
  "steps": [ … ]
}
```

## How it behaves

- The approval must be waiting in the thread: an unknown id, or one already answered, fails the block and saves nothing.
- It looks for the approval in the thread's last 100 messages.
- When two decisions for one approval are saved at once, the first one counts.
- It only saves the decision, as a `tool-approval-response` message, and does not start the Agent: chain an Agent after it, or let the next chat message resume the thread. The call runs, or is rejected, on the next Agent run on the thread, with the same tools and Memory. A prompt sent on that run goes to the model after the call's result.
- The Agent waits until every call it held is answered. Until then each run returns `awaiting_approval` without calling the model.
- The Agent only trusts answers it loads from Memory: approval parts a caller sends in **Messages** are dropped.
- The tool's `execute_tool` step records the decision and the reason. See [Tracing](/concepts/tracing#execute-tool-name).

## Related blocks

The [Tool Approval walkthrough](/concepts/tool-approval) covers the whole setup: what the thread stores, the chat and approve routes, resuming, and telling the UI.

- [Agent](/blocks/agent#tool-approval): holds the call and resumes it.
- [Tool](/blocks/tool) and [MCP Tools](/blocks/mcp-tools): their **Approval** decides which calls are held.
- [Memory](/blocks/memory): keeps the held call and the decision.
