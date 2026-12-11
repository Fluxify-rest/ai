import { expect, it } from "bun:test";
import { type AgentTool, flattenTools, type LazyGroup } from "./tools";

const t = (name: string): AgentTool => ({ name, inputSchema: {}, call: async () => name });
const lazy = (prefix: string | undefined, ...children: unknown[]): LazyGroup => ({
	lazy: true,
	prefix,
	children,
});
const flat = (...branches: unknown[]) => flattenTools(branches, () => {});

it("flattens tools, lists and nested lazy groups in handle order, joining prefixes", () => {
	const r = flat(t("a"), [t("b"), t("c")], lazy("crm", t("find"), lazy("contacts", t("create"))));
	expect(r.tools.map((x) => [x.name, x.group])).toEqual([
		["a", undefined],
		["b", undefined],
		["c", undefined],
		["crm_find", 0],
		["crm_contacts_create", 1],
	]);
	expect(r.groups).toEqual([{ prefix: "crm" }, { prefix: "crm_contacts" }]);
});

it("keeps names as they are in a group with no prefix", () => {
	expect(flat(lazy(undefined, t("x"))).tools.map((x) => x.name)).toEqual(["x"]);
});

it("names both sources of a duplicate", () => {
	expect(() => flat(t("crm_find"), lazy("crm", t("find")))).toThrow(
		"two tools are named 'crm_find': tool 'crm_find' on the Tools handle and tool 'find' in Lazy Tools 'crm'",
	);
});

it("reserves search_tools and load_tools only when a lazy group is wired", () => {
	expect(flat(t("load_tools")).tools).toHaveLength(1);
	expect(() => flat(t("load_tools"), lazy("x", t("y")))).toThrow(
		"two tools are named 'load_tools': the Agent's own 'load_tools' and tool 'load_tools' on the Tools handle",
	);
});

it("refuses a joined name over 64 characters, or with characters a provider refuses", () => {
	expect(() => flat(lazy("p".repeat(40), t("q".repeat(30))))).toThrow("is longer than 64 characters");
	expect(() => flat(t("a b"))).toThrow("must match");
});

it("skips and reports what is not a tool", () => {
	const warnings: string[] = [];
	expect(flattenTools([{ error: "boom" }, t("ok")], (m) => warnings.push(m)).tools).toHaveLength(1);
	expect(warnings).toEqual(['a tool block failed and was skipped: {"error":"boom"}']);
});
