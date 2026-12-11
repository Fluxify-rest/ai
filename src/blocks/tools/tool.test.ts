import { expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { AgentTool } from "../../lib/tools";
import tool from "./tool";

it("hands the agent its name, schema and a way to run the chain", async () => {
	const inputSchema = { type: "object", properties: { id: { type: "string" } } };
	const r = await runBlock(tool, {
		params: { name: "get_order", description: "Reads an order", inputSchema },
		handles: { execute: (input) => ({ order: input }) },
		keepAlive: true,
	});
	expect(r.error).toBeUndefined();
	expect(r.handle).toBeUndefined();
	const out = r.output as AgentTool;
	expect(out).toMatchObject({ name: "get_order", description: "Reads an order", inputSchema });
	expect(await out.call({ id: "A-17" })).toEqual({ order: { id: "A-17" } });
	expect(r.handleCalls).toMatchObject([{ handle: "execute", input: { id: "A-17" } }]);
	r.end();
});

it("passes the chain's error on to the agent", async () => {
	const r = await runBlock(tool, {
		params: { name: "t" },
		handles: {
			execute: () => {
				throw new Error("db down");
			},
		},
		keepAlive: true,
	});
	await expect((r.output as AgentTool).call({})).rejects.toThrow("db down");
	r.end();
});

it("gives up on a chain that takes longer than the timeout", async () => {
	const r = await runBlock(tool, {
		params: { name: "slow", timeoutMs: 20 },
		handles: { execute: () => new Promise((done) => setTimeout(() => done("late"), 500)) },
		keepAlive: true,
	});
	await expect((r.output as AgentTool).call({})).rejects.toThrow(
		"tool 'slow' timed out after 20 ms",
	);
	r.end();
});

it("waits as long as it takes with timeout 0", async () => {
	const r = await runBlock(tool, {
		params: { name: "t", timeoutMs: 0 },
		handles: { execute: () => new Promise((done) => setTimeout(() => done("ok"), 30)) },
		keepAlive: true,
	});
	expect(await (r.output as AgentTool).call({})).toBe("ok");
	r.end();
});

it("refuses a name a provider would reject", async () => {
	const r = await runBlock(tool, { params: { name: "get order" } });
	expect(r.error?.message).toContain("must match");
});

it("cannot be called once the run is over", async () => {
	const r = await runBlock(tool, { params: { name: "t" }, handles: { execute: () => 1 } });
	await expect(r.callAfterEnd("execute")).rejects.toThrow("called after the run ended");
});

it("must be called sync: its output holds a function", async () => {
	await expect(runBlock(tool, { params: { name: "t" }, invoke: "async" })).rejects.toThrow(
		"cannot be invoked async",
	);
});

it("hands the agent its approval: none by default, always, or the condition's function", async () => {
	const approvalOf = async (params: Record<string, unknown>) => {
		const r = await runBlock(tool, { params: { name: "t", ...params } });
		return r.error ?? (r.output as AgentTool).approval;
	};
	const condition = () => "hold";
	expect(await approvalOf({})).toBeUndefined();
	expect(await approvalOf({ approval: "always" })).toBe("always");
	expect(await approvalOf({ approval: "condition", approvalCondition: condition })).toBe(condition);
	expect(await approvalOf({ approval: "condition", approvalCondition: "hold" })).toMatchObject({
		message: expect.stringContaining("Approval condition must return a function"),
	});
});
