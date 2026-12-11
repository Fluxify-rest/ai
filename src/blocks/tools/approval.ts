import { block, param } from "@fluxify/sdk/blocks";
import type { ModelMessage } from "ai";
import { approvalState } from "../../lib/approval";
import { openStore, storeParams, tableNames } from "../../lib/store";
import { loadMessages, saveMessages } from "../memory/messages";

export default block({
	name: "fluxify/ai/tools/approval",
	label: "Tool Approval",
	description: "Approves or rejects a tool call an Agent is holding.",
	icon: "./icons/tool-approval.svg",
	docs: `Answers a tool call an **Agent** held for approval. It appends the decision to the thread in **Memory**; the next Agent run on that thread runs the call, or tells the model it was rejected.

## When to use it
- A person approves a risky call: a refund, a delete, an email to a customer.
- Put it on its own route, like \`POST /approve\`, behind your own sign-in and checks: whoever can reach the route can answer.
- The tool's **Approval** decides which calls are held: \`always\`, or a condition that returns \`hold\`.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | The database of the Agent's **Memory** block |
| Table prefix | No | \`ai_\` | The Memory block's table prefix |
| Thread id | Yes | | The thread the Agent held the call in |
| Resource id | When Memory sets one | | The Memory block's resource id. Set it whenever Memory does: empty, the block does not check who owns the thread |
| Approval id | Yes | | The \`approvalId\` of a call in the Agent's \`pending\` |
| Decision | Yes | | \`approve\` or \`reject\` |
| Reason | No | | Who decided, or why. Kept in the thread and the trace; a rejection's reason goes to the model |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`source\` | The decision was saved | \`{ threadId, approvalId, approved, toolName, input }\` |

## Example
\`\`\`
Entrypoint (POST /chat) → Agent (Prompt: js:input.body.message)
                            ├─ tools      → Tool (refund, Approval: always)
                            ├─ memory     → Memory (Thread id: js:input.body.chatId)
                            └─ onApproval → Slack (js:input.pending)

Entrypoint (POST /approve) → Tool Approval (Thread id: js:input.body.chatId, Approval id: js:input.body.approvalId,
                                            Decision: js:input.body.decision, Reason: js:input.user.email)
                               └─ Agent (same tools and Memory) → Response 200
\`\`\`

## How it behaves
- The approval must be waiting in the thread: an unknown id, or one already answered, fails the block and saves nothing.
- It looks for the approval in the thread's last 100 messages.
- When two decisions for one approval are saved at once, the first one counts.
- It only saves the decision and does not start the Agent: chain an Agent after it, or let the next chat message resume the thread. The call runs, or is rejected, on the next Agent run on the thread, with the same tools and Memory. A new prompt on that run goes to the model after the call's result.
- The Agent waits until every call it held is answered.

## Related blocks
- **Agent**: holds the call and resumes it.
- **Tool** and **MCP Tools**: their **Approval** decides which calls are held.
- **Memory**: keeps the held call and the decision.`,
	permissions: { integrations: ["database"] },
	params: {
		...storeParams,
		threadId: param.string({ label: "Thread id", required: true }),
		resourceId: param.string({ label: "Resource id" }),
		approvalId: param.string({ label: "Approval id", required: true }),
		decision: param.select({ label: "Decision", options: ["approve", "reject"], required: true }),
		reason: param.string({ label: "Reason", description: "Who decided, or why" }),
	},
	async run({ params: p, ctx }) {
		const { dialect, db } = await openStore(ctx, p.database);
		const tables = tableNames(p.tablePrefix);
		const thread = { threadId: p.threadId, resourceId: p.resourceId || undefined };
		const history = await loadMessages(dialect, db, tables, { ...thread, lastN: 100 });
		const waiting = approvalState(history).pending.find((a) => a.approvalId === p.approvalId);
		if (!waiting)
			throw new Error(`no approval '${p.approvalId}' is waiting in thread '${p.threadId}'`);
		const approved = p.decision === "approve";
		const response: ModelMessage = {
			role: "tool",
			content: [
				{
					type: "tool-approval-response",
					approvalId: p.approvalId,
					approved,
					...(p.reason && { reason: p.reason }),
				},
			],
		};
		// ponytail: two decisions racing on one approval can both be saved; the Agent applies the first, a lock if that matters
		await saveMessages(dialect, db, tables, { ...thread, messages: [response] });
		return {
			output: {
				threadId: p.threadId,
				approvalId: p.approvalId,
				approved,
				toolName: waiting.toolName,
				input: waiting.input,
			},
		};
	},
});
