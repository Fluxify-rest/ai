// Tool approval round trip against a real PostgreSQL: the Agent holds a call,
// Tool Approval approves it in Memory, and the next Agent run executes it.
// Needs Docker; runs only with CONTAINERS=1 (`bun run test:containers`).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { runBlock } from "@fluxify/sdk/testing";
import type { AgentTool } from "../../lib/tools";
import { containersEnabled, freshPrefix, startPostgres, type TestDb } from "../../test-containers";
import { aiIntegration, answer, callTools, scriptedModel } from "../../test-helpers";
import agent from "../agent/agent";
import memory from "../memory/memory";
import migration from "../memory/migration";
import toolApproval from "./approval";

let db: TestDb | undefined;

beforeAll(async () => {
	if (containersEnabled) db = await startPostgres();
}, 300_000);

afterAll(async () => {
	await db?.stop();
});

describe.skipIf(!containersEnabled)("PostgreSQL", () => {
	it("holds a call, approves it with Tool Approval, and runs it on the next turn", async () => {
		const pg = db as TestDb;
		const tablePrefix = freshPrefix();
		const store = { database: "db", tablePrefix, threadId: "chat-1" };
		const integrations = { db: pg.fake };
		await runBlock(migration, { params: { database: "db", tablePrefix }, ctx: { integrations } });

		const refunds: unknown[] = [];
		const refund: AgentTool = {
			name: "refund",
			inputSchema: { type: "object", properties: { amount: { type: "number" } } },
			approval: "always",
			call: async (input) => {
				refunds.push(input);
				return { refunded: true };
			},
		};
		const turn = async (prompt: string, ...turns: Parameters<typeof scriptedModel>) => {
			const model = scriptedModel(...turns);
			const r = await runBlock(agent, {
				params: { llm: "ai1", prompt },
				handles: {
					tools: [{ label: "refund", run: () => refund }],
					memory: async (input) => {
						const m = await runBlock(memory, { params: store, input, ctx: { integrations } });
						if (m.error) throw m.error;
						return m.output;
					},
				},
				ctx: { integrations: { ...integrations, ai1: aiIntegration(model).fake } },
			});
			expect(r.error).toBeUndefined();
			return { model, out: r.output as Record<string, any> };
		};

		const first = await turn("refund 80", callTools(["refund", { amount: 80 }]));
		expect(first.out.status).toBe("awaiting_approval");
		const { approvalId } = first.out.pending[0];
		expect(refunds).toEqual([]);

		// a new message cannot get past the pending approval
		const blocked = await turn("hurry up", answer("never"));
		expect(blocked.out.status).toBe("awaiting_approval");
		expect(blocked.model.doGenerateCalls).toHaveLength(0);

		const approve = (id: string) =>
			runBlock(toolApproval, {
				params: { ...store, approvalId: id, decision: "approve", reason: "alice" },
				ctx: { integrations },
			});
		const approved = await approve(approvalId);
		expect(approved.error).toBeUndefined();
		expect(approved.output).toEqual({
			threadId: "chat-1",
			approvalId,
			approved: true,
			toolName: "refund",
			input: { amount: 80 },
		});
		// answered once: a second answer, or an unknown id, is refused
		expect((await approve(approvalId)).error?.message).toBe(
			`no approval '${approvalId}' is waiting in thread 'chat-1'`,
		);

		const resumed = await turn("thanks", answer("Refunded 80."));
		expect(refunds).toEqual([{ amount: 80 }]);
		expect(resumed.out).toMatchObject({ status: "done", text: "Refunded 80." });
		expect(resumed.model.doGenerateCalls[0]!.prompt.slice(-2)).toMatchObject([
			{ role: "tool", content: [{ type: "tool-result", output: { value: { refunded: true } } }] },
			{ role: "user", content: [{ type: "text", text: "thanks" }] },
		]);

		// the thread loads back as a valid conversation for the turn after
		const next = await turn("bye", answer("Bye!"));
		expect(next.out.text).toBe("Bye!");
		expect(next.model.doGenerateCalls[0]!.prompt.map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"tool",
			"user",
			"assistant",
			"user",
		]);
	});
});
