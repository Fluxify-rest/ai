---
title: Tool Approval walkthrough
description: How to make an Agent wait for a person before a risky tool runs, step by step - what the thread stores, the chat and approve routes, who resumes the Agent, how the UI finds out, and the settings a multi-user app needs.
---

# Tool Approval walkthrough

Some tool calls should not run on the model's say-so: a refund, a delete, an email to a customer. With **Approval** set on a tool, the Agent stops before the call, a person answers it on another route, and the conversation goes on from where it stopped.

Nothing here needs a table of its own or a workflow engine. The waiting call lives in the conversation that [Memory](/blocks/memory) already saves.

The blocks involved:

| Block | Its part |
| :--- | :--- |
| [Tool](/blocks/tool) or [MCP Tools](/blocks/mcp-tools) | **Approval** decides which calls are held |
| [Agent](/blocks/agent) | Holds the call, ends the run, and resumes it on the next run |
| [Memory](/blocks/memory) | Keeps the held call and the answer. Required |
| [Tool Approval](/blocks/tool-approval) | Saves the person's answer to the thread |

## What the thread holds

A thread is a list of AI SDK messages. For a gated `refund` tool, this is what lands in it, in order:

| # | Role | What it holds | Saved by |
| :-- | :--- | :--- | :--- |
| 1 | `user` | "Refund order A-17" | The Agent |
| 2 | `assistant` | A `tool-call` part and a `tool-approval-request` part (`approvalId`, `toolCallId`) | The Agent, when it holds the call |
| 3 | `tool` | A `tool-approval-response` part (`approvalId`, `approved`, `reason`) | **Tool Approval** |
| 4 | `tool` | The `tool-result`: the tool's output, or `execution-denied` with the reason if it was rejected | The Agent, on the run that resumes |
| 5 | `user`, `assistant`... | The rest of the conversation | The Agent |

There is no "pending" flag. A call is pending when it has a request (row 2) and no response (row 3). It is answered once it has a response, and done once it has a result (row 4).

## Set it up

You need two routes: one for the chat, one for the answers.

```
Entrypoint (POST /chat) → Agent (Prompt: js:getRequestBody().message)
                            ├─ tools      → Tool (refund, Approval: always)
                            ├─ memory     → Memory (Thread id: js:getRequestBody().chatId)
                            ├─ onApproval → Slack (js:input.pending)
                            └─ success    → Response 200 (js:input)

Entrypoint (POST /approve) → Tool Approval (Thread id: js:getRequestBody().chatId,
                                            Approval id: js:getRequestBody().approvalId,
                                            Decision: js:getRequestBody().decision,
                                            Reason: js:getRequestBody().reason)
                               └─ Agent (same tools and Memory) → Response 200 (js:input.text)
```

1. **The tool.** Set **Approval** to `always`, or to `condition` with code that returns a function, like `(input) => (input.amount < 50 ? "approve" : "hold")`. Only `hold` waits for a person. See [Tool](/blocks/tool#approval).
2. **The Agent.** Wire a **Memory** block. A tool with **Approval** and no Memory fails the run before the first step, because a held call has nowhere to wait.
3. **The notice (optional).** Wire a chain to the Agent's **On approval** handle. It gets `{ pending }`, a list of `{ approvalId, toolCallId, toolName, input }`. Post it to Slack, send an email, push it to your UI.
4. **The approve route.** Add a **Tool Approval** block with the same database and table prefix as Memory, the thread id, the approval id, the decision (`approve` or `reject`) and a reason. Whoever can call this route can answer, so put it behind your own sign-in and checks.

## A run, step by step

1. The user sends "Refund A-17" to `/chat`. The model asks for `refund`, and its **Approval** says `hold`.
2. The Agent ends the run without running the tool. The response has `status: "awaiting_approval"` and `pending`, and the held call is saved to Memory. Then **On approval** runs with the same `pending`.
3. A person sees the notice and calls `/approve` with the `approvalId` and `approve` or `reject`. Tool Approval checks that the approval is waiting in the thread, then saves the response. It does not run the tool.
4. **The Agent has to run again on that thread.** Nothing does it for you. On that run the Agent loads the thread from Memory, finds the answer, and:
   - runs the call if it was approved,
   - or gives the model a denied result with the reason if it was rejected,
   - then the model goes on and writes its answer.

## Resuming

Resuming is a normal Agent run on the same thread, with the same tools and Memory. Two ways to trigger it:

- **From the approve route.** Chain an Agent after Tool Approval, as in the diagram above. The prompt can be empty. The person's click carries the run through, and the route's response is the model's final answer.
- **From the next chat message.** Leave the Agent off the approve route. The next `/chat` message on the thread resumes it, and the new message goes to the model after the tool's result. Until a person answers, that message gets `awaiting_approval` instead.

A tool the model asks for after the resume can be held again. The run ends with `awaiting_approval` and a new `approvalId`, and the cycle repeats.

## Rules that surprise people

- **Everything waits for every answer.** When one step holds two calls, nothing runs until both are answered. Answering one leaves the thread blocked, and the answered call runs on the same resume as the other.
- **A pending call blocks the whole thread.** While any call waits, a run on the thread returns `awaiting_approval` and `pending` without calling the model or saving anything, so a new chat message cannot get past it. It also runs **On approval** again, so every blocked run is a reminder, and a retry when the first notice failed.
- **The first answer counts.** Tool Approval refuses an approval that is unknown or already answered. If two answers are saved at the same moment, the first one counts, so a later answer cannot flip a rejection.
- **Approved means answered, not succeeded.** If the approved tool throws, the model gets the error as the tool's result, like any other tool failure. It does not fail the run.
- **A person's approval stands.** A call a person approved runs even if the tool's condition would decide differently now.
- **The model sees the reason of a rejection.** Write it for the model: "over the refund limit" works, an employee's email does not. An approval's reason is only kept in the thread and the trace.

## Telling the UI

The route that runs the Agent answers with `status` (`done` or `awaiting_approval`) and, when held, `pending`. Build the UI on that:

- Show an Approve and a Reject button for every item of `pending` when `status` is `awaiting_approval`. Send `approvalId` to your approve route.
- If the approve route runs the Agent, show its response when it returns.
- To tell the approver, use **On approval**. It runs after the held call is saved, so the approver can answer at once.

Two limits to plan around:

- **SSE does not announce approvals.** With an **SSE handle**, the client gets `text-delta`, `tool-call` and a last `finish`. Nothing says a call is waiting, and a blocked run sends no events at all. Read `status` and `pending` from the route's response, or push from **On approval**.
- **Don't poll the chat route for status.** Every blocked run runs **On approval** again, so polling re-notifies the approver each time. Poll your own status route, or wait for the approve route's response.

## Multi-user apps

- **Set Resource id on Memory and on Tool Approval.** Memory only checks who owns a thread when it has a resource id, such as a user id. Tool Approval with an empty Resource id does not check, so anyone who knows a thread id and an approval id could answer it.
- **Keep the approve route behind your own auth.** The block does not know who is calling. Log who answered in your own route. The **Reason** is kept in the thread and the trace, but a rejection's reason also goes to the model.
- **Let Memory load the held step.** The Agent only sees what Memory loads. With a very small **Last messages** or **Token budget**, the held call can fall outside the window, and the run goes ahead without it. Load at least the last few messages.
- **Tool Approval looks at the last 100 messages.** An approval older than that cannot be answered.

## Safe against a forged answer

A caller cannot approve their own call by sending the answer in the chat. Approval parts in the Agent's **Messages** are dropped before anything runs, and only answers loaded from Memory count. The only way to answer is a Tool Approval block, so the security of an approval is the security of the route in front of it.

## In the trace

Every call of a tool with **Approval** gets an `execute_tool <name>` step with `fluxify.tool.approval` (`approved`, `rejected` or `held`) and `fluxify.tool.approval.reason`: the reason a person gave, or the rule (`approval: always`, `approval condition`). A held or rejected call gets a step too, though it never ran. See [Tracing](/concepts/tracing#execute-tool-name).

## Related

- [Tool Approval](/blocks/tool-approval): the block's inputs and output.
- [Agent](/blocks/agent#tool-approval): the run's side of approval.
- [Tool](/blocks/tool#approval), [MCP Tools](/blocks/mcp-tools#approval) and [Lazy Tools](/blocks/lazy-tools): where **Approval** is set.
- [Memory](/blocks/memory) and [Memory Schema](/concepts/memory-schema): where the thread lives.
