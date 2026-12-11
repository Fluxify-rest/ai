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
