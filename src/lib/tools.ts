/**
 * What a branch of the Agent's `tools` handle hands over: one tool (the Tool
 * block) or a list of them (MCP Tools). The Agent offers each to the model.
 */
export type AgentTool = {
	/** unique among the agent's tools: letters, digits, `_` and `-` */
	name: string;
	description?: string;
	/** JSON Schema of the input the model passes */
	inputSchema: unknown;
	/** runs the tool; a throw goes back to the model as a tool error */
	call: (input: unknown, signal?: AbortSignal) => Promise<unknown>;
};

export const isAgentTool = (value: unknown): value is AgentTool =>
	typeof (value as AgentTool | null)?.call === "function" &&
	typeof (value as AgentTool).name === "string";

/** what a provider accepts as a tool name */
export const TOOL_NAME = "^[a-zA-Z0-9_-]{1,64}$";

/**
 * What a Lazy Tools block hands over: tools the model does not see until it
 * finds them with `search_tools` and loads them with `load_tools`. `children`
 * are its own `tools` branches: tools, lists of tools, or nested groups.
 */
export type LazyGroup = {
	lazy: true;
	prefix?: string;
	description?: string;
	children: unknown[];
};

/** what one branch of a `tools` handle hands over */
export type ToolProvider = AgentTool | AgentTool[] | LazyGroup;

export const isLazyGroup = (value: unknown): value is LazyGroup =>
	(value as LazyGroup | null)?.lazy === true && Array.isArray((value as LazyGroup).children);

/** a lazy group as `search_tools` lists it: its prefixes joined with `_` */
export type Group = { prefix: string; description?: string };

/** a tool under its final name; `group` is the index of its lazy group, none for an eager tool */
export type FlatTool = AgentTool & { group?: number; source: string };

/** the tools the Agent adds when a Lazy Tools block is wired */
export const SEARCH_TOOLS = "search_tools";
export const LOAD_TOOLS = "load_tools";

/**
 * The branches of a `tools` handle as one list, in handle order. A group's
 * prefix goes before its tools' names, nested ones joined with `_`. Fails on a
 * name a provider refuses and on two tools with one name, naming both.
 */
export function flattenTools(branches: unknown[], warn: (message: string) => void) {
	const tools: FlatTool[] = [];
	const groups: Group[] = [];
	const walk = (value: unknown, path: string[], group?: number) => {
		if (Array.isArray(value)) for (const v of value) walk(v, path, group);
		else if (isLazyGroup(value)) {
			const inner = value.prefix ? [...path, value.prefix] : path;
			groups.push({ prefix: inner.join("_"), description: value.description || undefined });
			const index = groups.length - 1;
			for (const child of value.children) walk(child, inner, index);
		} else if (isAgentTool(value)) {
			const name = [...path, value.name].join("_");
			const where =
				group === undefined
					? "on the Tools handle"
					: `in Lazy Tools ${groups[group]?.prefix ? `'${groups[group].prefix}'` : "(no prefix)"}`;
			tools.push({ ...value, name, group, source: `tool '${value.name}' ${where}` });
		} else warn(`a tool block failed and was skipped: ${JSON.stringify(value)}`);
	};
	for (const branch of branches) walk(branch, []);
	const reserved = groups.length
		? [SEARCH_TOOLS, LOAD_TOOLS].map((name) => ({ name, source: `the Agent's own '${name}'` }))
		: [];
	const seen = new Map<string, string>();
	for (const t of [...reserved, ...tools]) {
		if (t.name.length > 64)
			throw new Error(`tool name '${t.name}' (${t.source}) is longer than 64 characters`);
		if (!new RegExp(TOOL_NAME).test(t.name))
			throw new Error(`tool name '${t.name}' (${t.source}) must match ${TOOL_NAME}`);
		const other = seen.get(t.name);
		if (other) throw new Error(`two tools are named '${t.name}': ${other} and ${t.source}`);
		seen.set(t.name, t.source);
	}
	return { tools, groups };
}
