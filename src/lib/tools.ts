import type { ModelMessage } from "ai";
import type { Approval } from "./approval";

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
	/** whether a call needs approving first; none: it runs */
	approval?: Approval;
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
			groups.push({
				prefix: inner.join("_"),
				...(value.description && { description: value.description }),
			});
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

/** the most tools one `search_tools` answer lists */
const MAX_HITS = 20;

/**
 * The lazy tools of one run (mirrors Fluxify's agent). `loaded` starts from the
 * history: names passed to `load_tools`, and lazy tools called directly, so a
 * tool loaded in an earlier turn stays callable. It only grows, in load order,
 * so the tool list a provider caches only gets longer. `maxLoaded` caps how
 * many this run adds.
 */
export function lazyTools(
	tools: FlatTool[],
	groups: Group[],
	history: ModelMessage[],
	maxLoaded: number,
) {
	const lazy = new Map(tools.filter((t) => t.group !== undefined).map((t) => [t.name, t]));
	const loaded = new Set<string>();
	for (const m of history) {
		if (m.role !== "assistant" || typeof m.content === "string") continue;
		for (const part of m.content) {
			if (part.type !== "tool-call") continue;
			const names =
				part.toolName === LOAD_TOOLS
					? (part.input as { names?: unknown } | undefined)?.names
					: [part.toolName];
			if (Array.isArray(names)) for (const n of names) if (lazy.has(n)) loaded.add(n);
		}
	}
	let added = 0;
	/** `full`: a new tool past `maxLoaded` */
	const load = (name: string): "loaded" | "unknown" | "full" => {
		if (!lazy.has(name)) return "unknown";
		if (loaded.has(name)) return "loaded";
		if (added >= maxLoaded) return "full";
		loaded.add(name);
		added++;
		return "loaded";
	};
	/**
	 * Keyword search: a word in a tool's name counts 3, in its description 2, in
	 * its group's prefix or description 1. An empty query lists everything.
	 */
	const search = (query: string, prefix = "") => {
		const under = (p: string) => !prefix || p === prefix || p.startsWith(`${prefix}_`);
		const words = query
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter(Boolean);
		const hits = [...lazy.values()]
			.map((t) => {
				const g = groups[t.group as number] as Group;
				const fields: [string, number][] = [
					[t.name, 3],
					[t.description ?? "", 2],
					[`${g.prefix} ${g.description ?? ""}`, 1],
				];
				let score = 0;
				for (const w of words)
					for (const [text, weight] of fields) if (text.toLowerCase().includes(w)) score += weight;
				return { t, g, score };
			})
			.filter((h) => under(h.g.prefix) && (!words.length || h.score > 0))
			.sort((a, b) => b.score - a.score);
		return {
			groups: groups.flatMap((g, i) =>
				under(g.prefix)
					? [{ ...g, tools: [...lazy.values()].filter((t) => t.group === i).length }]
					: [],
			),
			tools: hits.slice(0, MAX_HITS).map(({ t }) => ({
				name: t.name,
				description: t.description,
				loaded: loaded.has(t.name),
			})),
			...(hits.length > MAX_HITS && { more: hits.length - MAX_HITS }),
		};
	};
	return { loaded, load, search, has: (name: string) => lazy.has(name) };
}
