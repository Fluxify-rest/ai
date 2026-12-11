import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { ModelMessage } from "ai";
import type { AgentTool, LazyGroup } from "../../lib/tools";
import { aiIntegration, answer, callTools, scriptedModel } from "../../test-helpers";
import agent from "../agent/agent";
import lazyTools from "./lazy";

const tool = (name: string, description = `the ${name} tool`): AgentTool => ({
	name,
	description,
	inputSchema: { type: "object", properties: {} },
	call: async () => `${name} ran`,
});

/** runs a Lazy Tools block; `branches` are what its own tools handle hands over */
async function group(params: Record<string, unknown>, ...branches: unknown[]) {
	const r = await runBlock(lazyTools, {
		params,
		handles: { tools: branches.map((b, i) => ({ label: `t${i}`, run: () => b })) },
	});
	expect(r.error).toBeUndefined();
	return r.output as LazyGroup;
}

async function runAgent(
	turns: Parameters<typeof scriptedModel>,
	branches: unknown[],
	params: Record<string, unknown> = {},
	history?: ModelMessage[],
) {
	const model = scriptedModel(...turns);
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "go", ...params },
		handles: {
			tools: branches.map((b, i) => ({ label: `b${i}`, run: () => b })),
			...(history && { memory: (req: unknown) => ((req as { op: string }).op === "load" ? history : 0) }),
		},
		ctx: { integrations: { ai1: aiIntegration(model).fake } },
	});
	/** the tool names the model was offered at each call */
	const offered = model.doGenerateCalls.map((c) => (c.tools ?? []).map((t) => t.name));
	return { r, out: r.output as any, offered };
}

it("hands over its prefix, description and children", async () => {
	expect(await group({ prefix: "crm", description: "Contacts" }, tool("a"), [tool("b")])).toEqual({
		lazy: true,
		prefix: "crm",
		description: "Contacts",
		children: [expect.objectContaining({ name: "a" }), [expect.objectContaining({ name: "b" })]],
	});
});

it("shows eager tools up front, and lazy ones once loaded, add only", async () => {
	const crm = await group(
		{ prefix: "crm", description: "Contacts and deals" },
		[tool("find_deal"), tool("close_deal")], // an MCP-style list
		await group({ prefix: "contacts" }, tool("create", "Creates a contact")),
	);
	const { r, out, offered } = await runAgent(
		[
			callTools(["search_tools", { query: "contact" }]),
			callTools(["load_tools", { names: ["crm_contacts_create", "nope"] }]),
			callTools(["crm_contacts_create", {}]),
			answer("done"),
		],
		[tool("get_order"), crm],
	);
	expect(r.error).toBeUndefined();
	const base = ["get_order", "search_tools", "load_tools"];
	expect(offered).toEqual([base, base, [...base, "crm_contacts_create"], [...base, "crm_contacts_create"]]);
	expect(out.steps[0].toolResults[0].output).toEqual({
		groups: [
			{ prefix: "crm", description: "Contacts and deals", tools: 2 },
			{ prefix: "crm_contacts", tools: 1 },
		],
		tools: [
			{ name: "crm_contacts_create", description: "Creates a contact", loaded: false },
			// the group's description says "Contacts" too
			{ name: "crm_find_deal", description: "the find_deal tool", loaded: false },
			{ name: "crm_close_deal", description: "the close_deal tool", loaded: false },
		],
	});
	expect(out.steps[1].toolResults[0].output).toEqual({ loaded: ["crm_contacts_create"], unknown: ["nope"] });
	expect(out.steps[2].toolResults[0].output).toBe("create ran");
	const spans = r.spans.map((s) => s.name);
	expect(spans).toContain("execute_tool search_tools");
	expect(spans).toContain("execute_tool load_tools");
	expect(r.spans.find((s) => s.name === "execute_tool load_tools")?.attributes).toMatchObject({
		"fluxify.tools.loaded": ["crm_contacts_create"],
		"fluxify.tools.unknown": ["nope"],
	});
});

it("filters a search by prefix, nested groups included", async () => {
	const crm = await group({ prefix: "crm" }, tool("a"), await group({ prefix: "x" }, tool("b")));
	const { out } = await runAgent(
		[callTools(["search_tools", { query: "", prefix: "crm_x" }]), answer("ok")],
		[crm, await group({ prefix: "crmx" }, tool("c"))],
	);
	expect(out.steps[0].toolResults[0].output).toEqual({
		groups: [{ prefix: "crm_x", tools: 1 }],
		tools: [{ name: "crm_x_b", description: "the b tool", loaded: false }],
	});
});

it("loads and runs a lazy tool the model calls before loading it", async () => {
	const { r, out, offered } = await runAgent(
		[callTools(["crm_a", {}]), answer("ok")],
		[await group({ prefix: "crm" }, tool("a"))],
	);
	expect(out.steps[0].toolResults).toMatchObject([{ toolName: "crm_a", output: "a ran" }]);
	expect(offered[1]).toEqual(["search_tools", "load_tools", "crm_a"]);
	expect(r.spans.map((s) => s.name)).toContain("auto_load_tool crm_a");
});

it("auto-loads while streaming too", async () => {
	const { out } = await runAgent(
		[callTools(["crm_a", {}]), answer("ok")],
		[await group({ prefix: "crm" }, tool("a"))],
		{ sse: "int_1:chat" },
	);
	expect(out.steps[0].toolResults).toMatchObject([{ toolName: "crm_a", output: "a ran" }]);
});

it("sends a call to a tool that does not exist back to the model as an error", async () => {
	const { out } = await runAgent(
		[callTools(["missing", {}]), answer("ok")],
		[await group({ prefix: "crm" }, tool("a"))],
	);
	expect(out.text).toBe("ok");
	expect(out.steps[0].toolErrors).toMatchObject([{ toolName: "missing" }]);
});

it("keeps tools loaded in earlier turns, found in the history", async () => {
	const history: ModelMessage[] = [
		{ role: "user", content: "earlier" },
		{
			role: "assistant",
			content: [
				{ type: "tool-call", toolCallId: "h1", toolName: "load_tools", input: { names: ["crm_b"] } },
				{ type: "tool-call", toolCallId: "h2", toolName: "crm_a", input: {} },
			],
		},
		{
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId: "h1", toolName: "load_tools", output: { type: "json", value: {} } },
				{ type: "tool-result", toolCallId: "h2", toolName: "crm_a", output: { type: "text", value: "x" } },
			],
		},
	];
	const { offered } = await runAgent(
		[answer("ok")],
		[await group({ prefix: "crm" }, tool("a"), tool("b"), tool("c"))],
		{},
		history,
	);
	expect(offered[0]).toEqual(["search_tools", "load_tools", "crm_b", "crm_a"]);
});

it("loads at most Max loaded tools in one run", async () => {
	const { out } = await runAgent(
		[callTools(["load_tools", { names: ["g_a", "g_b"] }]), callTools(["g_c", {}]), answer("ok")],
		[await group({ prefix: "g" }, tool("a"), tool("b"), tool("c"))],
		{ maxLoaded: 1 },
	);
	expect(out.steps[0].toolResults[0].output).toEqual({
		loaded: ["g_a"],
		unknown: [],
		notLoaded: ["g_b"],
		reason: "one run loads at most 1 tools",
	});
	expect(out.steps[1].toolErrors[0].error).toContain("this run already loaded 1 tools");
});

it("fails at the start on duplicate names across groups, naming both", async () => {
	const { r } = await runAgent(
		[answer("ok")],
		[tool("crm_a"), await group({ prefix: "crm" }, tool("a"))],
	);
	expect(r.error?.message).toBe(
		"two tools are named 'crm_a': tool 'crm_a' on the Tools handle and tool 'a' in Lazy Tools 'crm'",
	);
});

it("fails at the start on a joined name over 64 characters", async () => {
	const { r } = await runAgent(
		[answer("ok")],
		[await group({ prefix: "p".repeat(30) }, await group({ prefix: "q".repeat(30) }, tool("tool")))],
	);
	expect(r.error?.message).toContain("is longer than 64 characters");
});

it("adds no search or load tools without a Lazy Tools block", async () => {
	const { offered } = await runAgent([answer("ok")], [tool("a")]);
	expect(offered[0]).toEqual(["a"]);
});
