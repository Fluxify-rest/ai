import { block, handle, param } from "@fluxify/sdk/blocks";
import { approvalOf, approvalParams } from "../../lib/approval";
import { type AgentTool, TOOL_NAME } from "../../lib/tools";

export default block({
	name: "fluxify/ai/tools/tool",
	label: "Tool",
	description: "A tool an Agent can call. Wire what it does to Execute.",
	icon: "./icons/tool.svg",
	docs: `Gives an **Agent** one tool. The chain wired to **Execute** is what the tool does: it gets the model's arguments as its input, and its last value is the tool's result.

## When to use it
- Let an agent look something up: a database query, an HTTP call, a KV read.
- Let an agent act: send a message, create a record, start a workflow with **Trigger Workflow** inside the chain.
- Wire one Tool block per tool to the Agent's **Tools** handle.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name | Yes | | The name the model calls the tool by. Letters, digits, \`_\` and \`-\`, up to 64 |
| Description | No | | Tells the model what the tool does and when to use it |
| Input schema | No | An object with no fields | A JSON Schema of the arguments the model passes |
| Timeout (ms) | No | \`30000\` | How long the agent waits for the chain. \`0\` waits as long as it takes |
| Approval | No | \`never\` | \`never\`: calls run. \`always\`: each call waits for a **Tool Approval** block. \`condition\`: **Approval condition** decides |
| Approval condition | With \`condition\` | | Code that returns a function \`(input, toolName) => "approve" | "reject" | "hold"\` |

## Outputs
| Handle | When | Input to the next block |
| :--- | :--- | :--- |
| **Execute** (right) | Each time the model calls the tool | The model's arguments, checked against **Input schema** |

The block ends its chain: it hands the tool to the Agent and has no output handle of its own.

## Example
\`\`\`
Agent ── tools → Tool (Name: get_order, Input schema: { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] })
                   └─ execute → DB Get Single (orders, id = js:input.id)
\`\`\`

The model asks for \`get_order\` with \`{ "id": "A-17" }\`, the chain reads the order, and the row goes back to the model.

## How it behaves
- A chain that fails, or takes longer than **Timeout**, does not fail the agent: the model gets the error message as the tool's result and can try something else.
- Arguments that do not match **Input schema** go back to the model as an error too, and the chain does not run.
- The agent may call the same tool several times in one step. They run at the same time unless the Agent's **Parallel tool calls** is off.
- Each call shows in the trace as an \`execute_tool <name>\` step.
- With **Approval**, a held call ends the Agent's run until a **Tool Approval** block answers it; a rejected one goes back to the model as denied. The Agent needs a **Memory** block for it.

## Related blocks
- **Agent**: calls the tools wired to it.
- **Tool Approval**: answers a held call.
- **MCP Tools**: all the tools of a remote MCP server at once.
- **Trigger Workflow**: run a workflow from the tool's chain.`,
	// the output holds a function, which only a sync call can pass on
	invoke: ["sync"],
	params: {
		name: param.string({ label: "Name", required: true, pattern: TOOL_NAME }),
		description: param.string({ label: "Description" }),
		inputSchema: param.json({
			label: "Input schema",
			description: "JSON Schema of the arguments the model passes",
			default: { type: "object", properties: {} },
		}),
		timeoutMs: param.number({
			label: "Timeout (ms)",
			default: 30_000,
			min: 0,
			integer: true,
		}),
		...approvalParams,
	},
	handles: { out: [], body: [handle.body("execute", "right")] },
	async run({ params, executeHandle }) {
		const { name, timeoutMs } = params;
		const tool: AgentTool = {
			name,
			description: params.description,
			inputSchema: params.inputSchema,
			approval: approvalOf(params),
			// runs after this `run` returned, while the agent's run is still going
			call: async (input) => {
				if (!timeoutMs) return executeHandle("execute", input);
				let timer: ReturnType<typeof setTimeout> | undefined;
				const timeout = new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`tool '${name}' timed out after ${timeoutMs} ms`)),
						timeoutMs,
					);
				});
				// ponytail: the chain keeps running after a timeout; a chain cannot be cancelled yet
				try {
					return await Promise.race([executeHandle("execute", input), timeout]);
				} finally {
					clearTimeout(timer);
				}
			},
		};
		return { output: tool };
	},
});
