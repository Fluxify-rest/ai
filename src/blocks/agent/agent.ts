import { block, handle, param } from "@fluxify/sdk/blocks";
import {
	hasToolCall,
	isStepCount,
	type ModelMessage,
	type PrepareStepFunction,
	type StepResult,
	type ToolSet,
	tool,
} from "ai";
import { type CompactionEvent, isStrategy, pipeline, type Strategy } from "../../compaction";
import type { MemoryRequest, StepEvent } from "../../lib/memory";
import { callModel, inputMessages, modelParams } from "../../lib/model";
import { errorMessage, validatedSchema } from "../../lib/schema";
import { runAttributes, toolSpan, tracedCompaction } from "../../lib/telemetry";
import { flattenTools } from "../../lib/tools";
import { lazySupport } from "./lazy";

const stepEvent = (s: StepResult<ToolSet>): StepEvent => ({
	stepNumber: s.stepNumber,
	text: s.text,
	toolCalls: s.toolCalls.map(({ toolCallId, toolName, input }) => ({
		toolCallId,
		toolName,
		input,
	})),
	toolResults: s.toolResults.map(({ toolCallId, toolName, output }) => ({
		toolCallId,
		toolName,
		output,
	})),
	toolErrors: s.content.flatMap((c) =>
		c.type === "tool-error"
			? [{ toolCallId: c.toolCallId, toolName: c.toolName, error: errorMessage(c.error) }]
			: [],
	),
	finishReason: s.finishReason,
	usage: s.usage,
});

export default block({
	name: "fluxify/ai/agent",
	label: "Agent",
	description: "A model that calls the tools wired to it until it has an answer.",
	icon: "./icons/agent.svg",
	shape: "wide",
	docs: `Runs a model in a loop: the model may call the tools wired to **Tools**, sees their results, and goes on until it answers, a stop condition is met, or it runs out of steps.

## When to use it
- A task that needs data or actions the model does not have: look up an order, search docs, create a ticket.
- A chat assistant that remembers the conversation: wire a **Memory** block to **Memory**.
- A long conversation or many tool steps: wire a **Compactor** to **Compaction** to stay inside the context window.
- One model call with no tools is simpler with **LLM Call**.

## Inputs
Everything **LLM Call** takes (AI integration, Model, System prompt, Prompt, Messages, Output, Object schema, SSE handle and the Settings tab), plus:

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Max steps (Tools tab) | No | \`10\` | The most model calls in one run. Each step is one call, plus the tools it asked for |
| Stop on tools (Tools tab) | No | | Tool names: the run ends right after one of them was called |
| Tool choice (Tools tab) | No | \`auto\` | \`auto\` lets the model choose, \`required\` makes it call a tool every step, \`none\` turns tools off |
| Parallel tool calls (Tools tab) | No | On | Off: the model is asked for one tool call at a time, and calls run one after another |
| Max loaded tools (Tools tab) | No | \`20\` | With **Lazy Tools**: the most tools one run may load |
| **Tools** (bottom left) | No | | **Tool**, **MCP Tools** and **Lazy Tools** blocks, as many as you like |
| **Memory** (bottom right) | No | | A **Memory** block, or any chain that loads and saves messages |
| **On step** (top right) | No | | A chain that runs after every step with the step's details |
| Context window (Settings tab) | No | \`128000\` | The model's context window in tokens. Compaction thresholds are a share of it |
| **Compaction** (top left) | No | | **Compactor** and **Custom Compaction** blocks. Several run one after another, in handle order |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`success\` | The run finished | \`{ text, object, steps, usage, finishReason, response: { messages } }\` |
| \`failure\` | The model, the memory chain or the On step chain failed, or the run was stopped | The error message |
| **Tools**, **Memory**, **On step**, **Compaction** | See How it behaves | |

- \`steps\` lists every step: \`{ stepNumber, text, toolCalls, toolResults, toolErrors, finishReason, usage }\`, plus \`compactions\` when a compaction ran before it.
- \`usage\` adds up the tokens of all steps.
- \`object\` is only there with object output.

## Example
A support bot that looks up orders and remembers the chat:

\`\`\`
Entrypoint → Agent (Prompt: js:input.body.message, SSE handle: js:input.sse)
               ├─ tools  → Tool (get_order) ── execute → DB Get Single (orders)
               ├─ memory → Memory (Thread id: js:getRequestBody().chatId)
               └─ success → Response 200 (js:input.text)
\`\`\`

## How it behaves
1. If **Memory** is wired, its chain runs with \`{ op: "load" }\` and returns the earlier messages.
2. Before every step, the **Compaction** strategies run, when wired. Past their threshold they shorten what the model is sent from then on.
3. The model gets the system prompt, the history, the messages and the prompt, and either answers or asks for tools.
4. Asked-for tools run (at the same time unless **Parallel tool calls** is off) and their results go back to the model, which takes the next step.
5. After each step the **On step** chain runs with that step, before the next one starts.
6. When the run ends, the **Memory** chain runs with \`{ op: "save", messages, run, persist }\`: the new messages and the model's reply, and a compaction's summary to keep as \`persist\`.

- A tool that fails never fails the agent: the model gets the error as the tool's result. It shows in the step's \`toolErrors\`.
- A Tool block that cannot be set up is skipped with a warning in the logs.
- Before the first step every tool name is checked: two tools with the same name, or a name a provider refuses (letters, digits, \`_\` and \`-\`, up to 64), fail the run. The message names both tools.
- With a **Lazy Tools** block wired, the model also gets \`search_tools\` and \`load_tools\`. Its tools are sent from the step after they are loaded, or right away when the model calls one by name. Tools loaded earlier in the conversation stay loaded.
- With an **SSE handle**, the client gets \`text-delta\`, \`tool-call\`, \`tool-result\`, \`tool-error\`, \`step\` and a last \`finish\` event. The stream stays open.
- The run stops when the caller disconnects or, while streaming, when the stream's client leaves.
- Compaction never changes what is saved to **Memory**: every message is saved. A strategy that fails, or returns messages that drop a system message or the latest user message or split a tool call from its result, leaves the conversation as it was. The step's \`compactions\` holds what happened, with the error.
- With object output, the last step's answer must match the schema. The run is not repeated when it does not, since tools may already have acted.
- The trace shows one \`invoke_agent\` step, with a \`chat <model>\` step per model call and an \`execute_tool <name>\` step per tool call inside it, and a \`compaction <strategy>\` step before each model call when **Compaction** is wired.

## Related blocks
- **Tool**: one tool, made of your own blocks.
- **MCP Tools**: the tools of a remote MCP server.
- **Lazy Tools**: tools the model searches for and loads when it needs them.
- **Memory**: keeps the conversation in your database.
- **Compactor** and **Custom Compaction**: keep a long conversation inside the context window.
- **LLM Call**: one model call, no tools.`,
	invoke: ["sync"],
	permissions: { integrations: ["ai"] },
	tabs: ["General", "Tools", "Settings", "Streaming"],
	params: {
		...modelParams,
		maxSteps: param.number({
			label: "Max steps",
			default: 10,
			min: 1,
			max: 100,
			integer: true,
			tab: "Tools",
		}),
		stopOnTools: param.array({
			label: "Stop on tools",
			description: "End the run right after one of these tools was called",
			of: "tool name",
			tab: "Tools",
		}),
		toolChoice: param.select({
			label: "Tool choice",
			options: ["auto", "required", "none"],
			default: "auto",
			tab: "Tools",
		}),
		parallelToolCalls: param.boolean({ label: "Parallel tool calls", default: true, tab: "Tools" }),
		contextWindow: param.number({
			label: "Context window",
			description:
				"The model's context window, in tokens: what Compaction thresholds are a share of",
			default: 128_000,
			min: 1,
			integer: true,
			tab: "Settings",
		}),
		maxLoaded: param.number({
			label: "Max loaded tools",
			description: "With Lazy Tools: the most tools one run may load",
			default: 20,
			min: 1,
			max: 128,
			integer: true,
			tab: "Tools",
		}),
	},
	handles: {
		out: [handle.out("success"), handle.out("failure")],
		body: [
			handle.body("tools", "bottom-left", { allowMultiple: true }),
			handle.body("memory", "bottom-right"),
			handle.body("onStep", "top-right"),
			handle.body("compaction", "top-left", { allowMultiple: true }),
		],
	},
	async run({ params: p, ctx, executeHandle }) {
		// a branch hands one tool (Tool), a list (MCP Tools) or a lazy group; one that failed is `{ error }`
		const { tools: found, groups } = flattenTools(await executeHandle("tools"), (m) =>
			ctx.vars.logger.logWarn(m),
		);
		const tools: ToolSet = {};
		for (const t of found)
			tools[t.name] = tool({
				description: t.description,
				inputSchema: validatedSchema(t.inputSchema, `the input schema of tool '${t.name}'`),
				execute: (input, { toolCallId, abortSignal }) =>
					toolSpan(ctx, t, { toolCallId, input }, p.recordContent, () =>
						t.call(input, abortSignal),
					),
			});
		// many strategies run as a pipeline, in handle order
		const strategies: Strategy[] = [];
		for (const s of await executeHandle("compaction")) {
			if (isStrategy(s)) strategies.push(s);
			else
				ctx.vars.logger.logWarn(`a compaction block failed and was skipped: ${JSON.stringify(s)}`);
		}
		const strategy = strategies.length > 1 ? pipeline(strategies) : strategies[0];
		const history = await executeHandle("memory", { op: "load" } satisfies MemoryRequest);
		if (history !== undefined && !Array.isArray(history))
			throw new Error('the memory chain must return a list of messages for { op: "load" }');
		const input = inputMessages(p);
		const lazy = groups.length
			? lazySupport(
					ctx,
					p.recordContent,
					tools,
					found,
					groups,
					[...(history ?? []), ...input],
					p.maxLoaded,
				)
			: undefined;
		// before each step: compaction, then the tools the step may call
		let state: unknown;
		let persist: ModelMessage[] | undefined;
		const compactions: CompactionEvent[] = [];
		const prepareStep: PrepareStepFunction<ToolSet> = async ({ messages, steps, model }) => {
			let compacted: ModelMessage[] | undefined;
			if (strategy) {
				const r = await tracedCompaction(ctx, strategy, {
					messages,
					usage: steps.at(-1)?.usage,
					contextWindow: p.contextWindow,
					state,
					model,
					signal: ctx.signal,
				});
				state = r.state;
				persist = r.persist ?? persist;
				if (r.event) compactions.push(r.event);
				// the SDK keeps sending these from now on
				if (r.messages !== messages) compacted = r.messages;
			}
			// add only, in load order: the tool list a provider caches only gets longer
			const active = lazy?.active();
			return {
				...(compacted && { messages: compacted }),
				...(active && { activeTools: active, toolOrder: active }),
			};
		};
		const steps: StepEvent[] = [];
		// a failing On step chain ends the run: the AI SDK would swallow its error
		const stop = new AbortController();
		let stepError: unknown;
		const r = await ctx.span(
			"invoke_agent",
			async (span) => {
				const r = await callModel(ctx, p, {
					messages: [...(history ?? []), ...input],
					tools,
					toolChoice: p.toolChoice,
					stopWhen: [
						isStepCount(p.maxSteps),
						...(p.stopOnTools?.length ? [hasToolCall(...p.stopOnTools.map(String))] : []),
					],
					...(!p.parallelToolCalls && {
						toolCallConcurrency: 1,
						providerOptions: {
							openai: { parallelToolCalls: false },
							anthropic: { disableParallelToolUse: true },
						},
					}),
					signal: stop.signal,
					...((lazy || strategy) && { prepareStep }),
					...(lazy && { repairToolCall: lazy.repair }),
					onStepEnd: async (s) => {
						const event = stepEvent(s);
						if (compactions.length) event.compactions = compactions.splice(0);
						steps.push(event);
						try {
							if (p.sse) await ctx.sse.send(p.sse, event, { event: "step" });
							await executeHandle("onStep", event);
						} catch (error) {
							stepError ??= error;
							stop.abort(error);
						}
					},
				}).catch((error) => {
					throw stepError ?? error;
				});
				if (stepError) throw stepError;
				span.setAttributes({
					...runAttributes(r),
					...(r.steps[0] && {
						"gen_ai.provider.name": r.steps[0].model.provider,
						"gen_ai.request.model": r.steps[0].model.modelId,
					}),
				});
				return r;
			},
			{ attributes: { "gen_ai.operation.name": "invoke_agent" } },
		);

		const run = { steps, usage: r.usage, finishReason: r.finishReason };
		if (history !== undefined) {
			const save: MemoryRequest = {
				op: "save",
				messages: [...input, ...r.messages],
				run,
				...(persist && { persist }),
			};
			await executeHandle("memory", save);
		}
		return {
			output: {
				text: r.text,
				...(p.outputMode === "object" && { object: r.object }),
				...run,
				response: { messages: r.messages },
			},
			handle: "success",
		};
	},
});
