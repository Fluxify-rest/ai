import { block, param } from "@fluxify/sdk/blocks";
import type { McpToolCallResult } from "@fluxify/sdk/integrations";
import { approvalOf, approvalParams } from "../../lib/approval";
import type { AgentTool } from "../../lib/tools";

/** what the model gets back: structured content, else the text parts joined, else the content as sent */
function resultOf(r: McpToolCallResult) {
	const content = Array.isArray(r.content) ? (r.content as { type?: string; text?: string }[]) : [];
	const text = content.every((c) => c.type === "text")
		? content.map((c) => c.text).join("\n")
		: undefined;
	if (r.isError) throw new Error(text || "the MCP tool failed");
	return r.structuredContent ?? text ?? r.content;
}

export default block({
	name: "fluxify/ai/tools/mcp",
	label: "MCP Tools",
	description: "Gives an Agent the tools of a remote MCP server.",
	icon: "./icons/mcp-tools.svg",
	docs: `Connects to a remote MCP server and hands all its tools, or the ones you pick, to an **Agent**.

## When to use it
- Use tools a service already publishes over MCP (the Model Context Protocol): a ticket tracker, a docs search, a code host.
- Wire it to the Agent's **Tools** handle next to your own **Tool** blocks. Add one MCP Tools block per server.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| MCP server | Yes | | An MCP integration, set up under Integrations |
| Tools | No | All of them | The names of the server's tools to offer. A name the server does not have fails the run |
| Name prefix | No | | Put before every tool name, like \`docs_\`, so two servers' tools cannot clash |
| Approval | No | \`never\` | For every tool of the server: \`never\`, \`always\` (each call waits for a **Tool Approval** block) or \`condition\` |
| Approval condition | With \`condition\` | | Code that returns a function \`(input, toolName) => "approve" | "reject" | "hold"\`. \`toolName\` is the name with the prefix |

## Outputs
The block ends its chain: it hands the tools to the Agent and has no output handle of its own.

## Example
\`\`\`
Agent ── tools → MCP Tools (MCP server: github, Tools: search_issues, create_issue, Name prefix: gh_)
\`\`\`

The model sees \`gh_search_issues\` and \`gh_create_issue\`, with the descriptions and arguments the server gives.

## How it behaves
- The server's tool list is read when the agent starts. Its descriptions and argument schemas go to the model unchanged.
- Characters a model provider does not accept in a tool name become \`_\`, and names are cut at 64 characters.
- A tool call goes to the server with the model's arguments. Text answers reach the model as text, structured answers as JSON.
- A call the server reports as failed, or that cannot reach the server, goes back to the model as a tool error. It does not fail the agent.
- An MCP server that needs signing in must be connected first, under Integrations. Until then the run fails with a message saying so.
- With **Approval**, a held call ends the Agent's run until a **Tool Approval** block answers it. The Agent needs a **Memory** block for it.

## Related blocks
- **Agent**: calls the tools.
- **Tool Approval**: answers a held call.
- **Tool**: a tool built from your own blocks.`,
	// the output holds functions, which only a sync call can pass on
	invoke: ["sync"],
	permissions: { integrations: ["mcp"] },
	params: {
		server: param.integration({ kind: "mcp", label: "MCP server", required: true }),
		tools: param.array({ label: "Tools", description: "Empty: every tool", of: "tool name" }),
		prefix: param.string({ label: "Name prefix", pattern: "^[a-zA-Z0-9_-]*$" }),
		...approvalParams,
	},
	handles: { out: [] },
	async run({ params, ctx }) {
		const listed = await (await ctx.integrations.get<"mcp">(params.server)).listTools();
		const wanted = params.tools?.map(String) ?? [];
		for (const name of wanted)
			if (!listed.some((t) => t.name === name))
				throw new Error(`the MCP server has no tool '${name}'`);
		const approval = approvalOf(params);
		const picked = wanted.length ? listed.filter((t) => wanted.includes(t.name)) : listed;
		const tools: AgentTool[] = picked.map((t) => ({
			name: `${params.prefix ?? ""}${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64),
			description: t.description,
			inputSchema: t.inputSchema ?? { type: "object", properties: {} },
			approval,
			// runs during the agent's run, after this block's `run` returned: ask for the client again
			call: async (input, signal) => {
				const mcp = await ctx.integrations.get<"mcp">(params.server);
				return resultOf(
					await mcp.callTool(t.name, (input ?? {}) as Record<string, unknown>, signal),
				);
			},
		}));
		return { output: tools };
	},
});
