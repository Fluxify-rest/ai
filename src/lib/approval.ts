import { hint, param } from "@fluxify/sdk/blocks";
import type { ModelMessage } from "ai";

// Human-in-the-loop tool approval on the AI SDK's `toolApproval`. A held call ends
// the run with a `tool-approval-request` part, which Memory saves with the rest of
// the reply. The Tool Approval block appends a `tool-approval-response`, and the
// next Agent run on the thread applies it. The pending state is only that history.

/** a tool's approval: `always` holds every call, a function decides per call */
export type Approval = "always" | ((input: unknown, toolName: string) => unknown);

/** what the Agent tells the trace and its caller */
export type Decision = { decision: "approved" | "rejected" | "held"; reason?: string };

/** a call waiting for a Tool Approval block */
export type PendingApproval = {
	approvalId: string;
	toolCallId: string;
	toolName: string;
	input: unknown;
};

/** the params Tool and MCP Tools share */
export const approvalParams = {
	approval: param.select({
		label: "Approval",
		description: "never: calls run. always: each call waits for a Tool Approval block",
		options: ["never", "always", "condition"],
		default: "never",
	}),
	approvalCondition: param.js({
		label: "Approval condition",
		description: 'Code that returns a function (input, toolName) => "approve" | "reject" | "hold"',
		visibleWhen: { approval: "condition" },
	}),
	approvalHint: hint(
		"A held call waits in the thread: the Agent needs a **Memory** block, and a **Tool Approval** block answers it.",
		{ tone: "info", visibleWhen: { approval: ["always", "condition"] } },
	),
};

export function approvalOf(p: { approval: string; approvalCondition?: unknown }) {
	if (p.approval === "always") return "always";
	if (p.approval !== "condition") return undefined;
	if (typeof p.approvalCondition !== "function")
		throw new Error(
			'Approval condition must return a function (input, toolName) => "approve" | "reject" | "hold"',
		);
	return p.approvalCondition as Approval;
}

/** runs a tool's approval for one call; anything but the three answers fails the run */
export async function decide(approval: Approval, input: unknown, toolName: string) {
	if (approval === "always") return "hold";
	const d = await approval(input, toolName);
	if (d === "approve" || d === "reject" || d === "hold") return d;
	throw new Error(
		`the approval condition of tool '${toolName}' returned ${JSON.stringify(d)}: return "approve", "reject" or "hold"`,
	);
}

type Part = { type: string; [key: string]: unknown };
const parts = (m: ModelMessage) => (Array.isArray(m.content) ? (m.content as Part[]) : []);
const isApprovalPart = (p: Part) =>
	p.type === "tool-approval-request" || p.type === "tool-approval-response";

/** messages without approval parts: only a response loaded from Memory may answer a request */
export function stripApprovals(messages: ModelMessage[]): ModelMessage[] {
	return messages.flatMap((m) => {
		if (!Array.isArray(m.content)) return [m];
		const content = parts(m).filter((p) => !isApprovalPart(p));
		return content.length ? [{ ...m, content } as ModelMessage] : [];
	});
}

/**
 * The approvals of a thread that have no tool result yet: `pending` requests
 * with no response, and `answered` ones whose response the next run applies.
 */
export function approvalState(messages: ModelMessage[]) {
	const calls = new Map<string, Part>();
	const requests = new Map<string, Part>();
	const responses = new Map<string, Part>();
	const results = new Set<unknown>();
	for (const m of messages)
		for (const p of parts(m)) {
			if (p.type === "tool-call") calls.set(p.toolCallId as string, p);
			else if (p.type === "tool-approval-request") requests.set(p.approvalId as string, p);
			// the first answer wins: a later one cannot flip it
			else if (p.type === "tool-approval-response" && !responses.has(p.approvalId as string))
				responses.set(p.approvalId as string, p);
			else if (p.type === "tool-result") results.add(p.toolCallId);
		}
	const pending: PendingApproval[] = [];
	const answered: (PendingApproval & { response: Part })[] = [];
	for (const [approvalId, request] of requests) {
		const toolCallId = request.toolCallId as string;
		if (results.has(toolCallId)) continue;
		const call = calls.get(toolCallId);
		const item = { approvalId, toolCallId, toolName: call?.toolName as string, input: call?.input };
		const response = responses.get(approvalId);
		if (response) answered.push({ ...item, response });
		else pending.push(item);
	}
	return { pending, answered };
}

/**
 * The history with the responses `answered` lists moved into one last tool
 * message: the AI SDK reads approval responses from the last message only, and
 * the Tool Approval block saves one message per decision.
 */
export function answersLast(
	history: ModelMessage[],
	answered: { response: Part }[],
): ModelMessage[] {
	const moved = new Set(answered.map((a) => a.response));
	const rest = history.flatMap((m) => {
		if (!parts(m).some((p) => moved.has(p))) return [m];
		const content = parts(m).filter((p) => !moved.has(p));
		return content.length ? [{ ...m, content } as ModelMessage] : [];
	});
	return [...rest, { role: "tool", content: [...moved] } as ModelMessage];
}
