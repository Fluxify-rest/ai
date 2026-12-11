import { block, handle, param } from "@fluxify/sdk/blocks";
import type { LazyGroup } from "../../lib/tools";

export default block({
	name: "fluxify/ai/tools/lazy",
	label: "Lazy Tools",
	description: "Tools an Agent finds and loads only when it needs them.",
	icon: "./icons/lazy-tools.svg",
	docs: `Groups tools the **Agent** does not show the model up front. The model finds them with \`search_tools\` and makes them callable with \`load_tools\`, so a large tool set does not fill every request.

## When to use it
- An agent with many tools, where most requests need only a few: a CRM's dozens of actions, several MCP servers.
- Keep the prompt small and cheap: only the tools the model loaded are sent with each step.
- A handful of tools is simpler wired straight to the Agent's **Tools** handle.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name prefix | No | | Put before every tool name in the group with \`_\`, like \`crm\` → \`crm_create_contact\` |
| Description | No | | What the group's tools are for. \`search_tools\` lists it with the group |
| **Tools** (bottom left) | No | | **Tool**, **MCP Tools** and other **Lazy Tools** blocks, as many as you like |

## Outputs
The block ends its chain: it hands the group to the Agent and has no output handle of its own.

## Example
\`\`\`
Agent ── tools → Tool (get_order)                          always sent
       └ tools → Lazy Tools (Name prefix: crm, Description: Contacts and deals)
                   ├─ tools → MCP Tools (MCP server: hubspot)
                   └─ tools → Lazy Tools (Name prefix: contacts)
                                └─ tools → Tool (create)   the model sees crm_contacts_create
\`\`\`

## How it behaves
- With a Lazy Tools block wired, the Agent adds two tools: \`search_tools(query, prefix?)\` and \`load_tools(names)\`.
- \`search_tools\` matches the words of the query against tool names, descriptions and group prefixes. It lists the groups with how many tools each has, and up to 20 tools.
- \`load_tools\` returns \`{ loaded, unknown }\`. Loaded tools are callable from the next step on.
- A call to a lazy tool that was not loaded yet loads it and runs it.
- Tools loaded earlier in the conversation stay loaded: the Agent finds them in the history.
- Nested prefixes join with \`_\`. Every full name must use letters, digits, \`_\` and \`-\` and be at most 64 characters, and no two tools may share a name. The Agent checks this before the first step.
- The Agent's **Max loaded tools** caps how many tools one run loads.
- Each tool keeps the **Approval** of its own Tool or MCP Tools block.

## Related blocks
- **Agent**: searches and loads the tools.
- **Tool** and **MCP Tools**: the tools a group holds.`,
	// the output holds functions, which only a sync call can pass on
	invoke: ["sync"],
	params: {
		prefix: param.string({ label: "Name prefix", pattern: "^[a-zA-Z0-9_-]*$" }),
		description: param.string({
			label: "Description",
			description: "What the group's tools are for: search_tools lists it",
		}),
	},
	handles: { out: [], body: [handle.body("tools", "bottom-left", { allowMultiple: true })] },
	async run({ params, executeHandle }) {
		const group: LazyGroup = {
			lazy: true,
			prefix: params.prefix || undefined,
			description: params.description || undefined,
			children: await executeHandle("tools"),
		};
		return { output: group };
	},
});
