import { expect, it } from "bun:test";
import type { McpAdapter } from "@fluxify/sdk/integrations";
import { runBlock } from "@fluxify/sdk/testing";
import type { AgentTool } from "../../lib/tools";
import { aiIntegration, answer, callTools, scriptedModel } from "../../test-helpers";
import agent from "../agent/agent";
import mcpTools from "./mcp";

const schema = { type: "object", properties: { q: { type: "string" } } };

/** an MCP client with two tools; `calls` records each callTool */
function fakeMcp(answerWith: (name: string, args: unknown) => Awaited<ReturnType<McpAdapter["callTool"]>>) {
	const calls: { name: string; args: unknown; signal?: AbortSignal }[] = [];
	const client: McpAdapter = {
		listTools: async () => [
			{ name: "search", description: "Searches the docs", inputSchema: schema },
			{ name: "get.page" },
		],
		callTool: async (name, args, signal) => {
			calls.push({ name, args, signal });
			return answerWith(name, args);
		},
		close: () => {},
	};
	return { calls, fake: { kind: "mcp", client } };
}

async function tools(params: Record<string, unknown>, mcp = fakeMcp(() => ({ content: [] }))) {
	const r = await runBlock(mcpTools, {
		params: { server: "m1", ...params },
		ctx: { integrations: { m1: mcp.fake } },
		keepAlive: true,
	});
	return { r, list: r.output as AgentTool[], mcp };
}

it("hands over every tool of the server, with its description and schema", async () => {
	const { r, list } = await tools({});
	expect(r.error).toBeUndefined();
	expect(r.handle).toBeUndefined();
	expect(list).toMatchObject([
		{ name: "search", description: "Searches the docs", inputSchema: schema },
		// a name a provider would refuse is made safe; no schema means no arguments
		{ name: "get_page", inputSchema: { type: "object", properties: {} } },
	]);
	r.end();
});

it("offers only the tools picked, with the prefix", async () => {
	const { r, list } = await tools({ tools: ["search"], prefix: "docs_" });
	expect(list.map((t) => t.name)).toEqual(["docs_search"]);
	r.end();
});

it("fails when a picked tool is not on the server", async () => {
	const { r } = await tools({ tools: ["nope"] });
	expect(r.error?.message).toBe("the MCP server has no tool 'nope'");
});

it("calls the server's tool by its own name and returns the text", async () => {
	const mcp = fakeMcp(() => ({ content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] }));
	const { r, list } = await tools({ prefix: "docs_" }, mcp);
	const signal = new AbortController().signal;
	expect(await list[0]!.call({ q: "auth" }, signal)).toBe("line 1\nline 2");
	expect(mcp.calls).toEqual([{ name: "search", args: { q: "auth" }, signal }]);
	r.end();
});

it("prefers structured content", async () => {
	const mcp = fakeMcp(() => ({ content: [{ type: "text", text: "{}" }], structuredContent: { hits: 2 } }));
	const { r, list } = await tools({}, mcp);
	expect(await list[0]!.call({})).toEqual({ hits: 2 });
	r.end();
});

it("rejects a call the server reports as failed", async () => {
	const mcp = fakeMcp(() => ({ isError: true, content: [{ type: "text", text: "rate limited" }] }));
	const { r, list } = await tools({}, mcp);
	await expect(list[0]!.call({})).rejects.toThrow("rate limited");
	r.end();
});

it("gives an Agent tools it can call", async () => {
	const mcp = fakeMcp((_, args) => ({ content: [{ type: "text", text: `found ${JSON.stringify(args)}` }] }));
	const { r: mcpRun } = await tools({ tools: ["search"] }, mcp);
	const model = scriptedModel(callTools(["search", { q: "sso" }]), answer("SSO is documented"));
	const r = await runBlock(agent, {
		params: { llm: "ai1", prompt: "How do I set up SSO?" },
		handles: { tools: [{ label: "docs", run: () => mcpRun.output }] },
		ctx: { integrations: { ai1: aiIntegration(model).fake } },
	});
	mcpRun.end();
	expect(r.output).toMatchObject({ text: "SSO is documented" });
	expect((r.output as any).steps[0].toolResults).toMatchObject([
		{ toolName: "search", output: 'found {"q":"sso"}' },
	]);
});

it("gives every tool of the server the same approval", async () => {
	const { r, list } = await tools({ approval: "always" });
	expect(list.map((t) => t.approval)).toEqual(["always", "always"]);
	r.end();
});
