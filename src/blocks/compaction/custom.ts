import { block, handle, param } from "@fluxify/sdk/blocks";
import { type CompactionResult, overThreshold, type Strategy } from "../../compaction";

/** what the chain or the code gets */
type Request = { messages: unknown[]; usage?: unknown; contextWindow: number };
type Compact = (request: Request) => unknown;

export default block({
	name: "fluxify/ai/compaction/custom",
	label: "Custom Compaction",
	description: "Your own way to shorten an Agent's conversation, from a chain or code.",
	icon: "./icons/custom-compaction.svg",
	docs: `A compaction strategy you write: the chain wired to **Compact**, or a function in **Code**, gets the messages and returns the ones to send instead. Wire it to an **Agent**'s **Compaction** handle.

## When to use it
- Drop or shorten what only your app knows is safe to drop: old search results, large tool outputs, a log the model already read.
- Mix it with **Compactor** blocks on the same handle: they run one after another, in handle order.
- Writing a plugin or code block instead? Import the same contract from \`@fluxify/ai/compaction\`.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Name | No | \`custom\` | Names the strategy in events and the trace |
| Threshold | No | Every step | Run only once this share of the context window is in use |
| Code | No | | Code that returns a function \`({ messages, usage, contextWindow }) => messages\`. Used instead of the chain |
| **Compact** (right) | Without Code | | A chain that gets \`{ messages, usage, contextWindow }\` and returns the messages |

## Outputs
| Handle | When | Input to the next block |
| :--- | :--- | :--- |
| **Compact** (right) | Before a step, once the threshold is reached | \`{ messages, usage, contextWindow }\` |

The block ends its chain: it hands the strategy to the Agent and has no output handle of its own.

## Example
Trim tool results older than the last 10 messages, with code:

\`\`\`
Agent ── compaction → Custom Compaction (Threshold: 0.6, Code: return ({ messages }) => messages.map((m, i) => m.role === "tool" && i < messages.length - 10 ? { ...m, content: m.content.map((p) => ({ ...p, output: { type: "text", value: "[trimmed]" } })) } : m))
\`\`\`

The calls and results stay paired, so the result passes every rule.

## How it behaves
- Return the new list of AI SDK messages, \`{ messages, persist }\` to also save a summary with **Memory**, or \`null\` to leave the conversation as it is.
- \`usage\` is the last model call's token usage, when there was one.
- A result that drops a system message or the latest user message, splits a tool call from its result, or is not a list of messages is refused: the conversation stays as it was and the step's \`compactions\` holds the error. So does a chain or code that fails.

## Related blocks
- **Compactor**: the built-in sliding window and summary.
- **Agent**: runs it through its **Compaction** handle.`,
	// the output holds functions, which only a sync call can pass on
	invoke: ["sync"],
	params: {
		name: param.string({ label: "Name", default: "custom", pattern: "^[a-zA-Z0-9_-]+$" }),
		threshold: param.number({
			label: "Threshold",
			description: "Run once this share of the context window is in use. Empty: every step",
			min: 0,
			max: 1,
		}),
		code: param.js({
			label: "Code",
			description:
				"Code that returns a function ({ messages, usage, contextWindow }) => messages. Empty: the Compact chain",
		}),
	},
	handles: { out: [], body: [handle.body("compact", "right")] },
	async run({ params: p, executeHandle }) {
		const code = p.code as unknown;
		if (code !== undefined && code !== null && typeof code !== "function")
			throw new Error(
				"Code must return a function ({ messages, usage, contextWindow }) => messages",
			);
		const compact: Compact = (code as Compact | undefined) ?? ((r) => executeHandle("compact", r));
		const strategy: Strategy = {
			name: p.name,
			// runs during the agent's run, after this block's `run` returned
			async compact(input) {
				if (p.threshold != null && !overThreshold(input, p.threshold)) return null;
				const { messages, usage, contextWindow } = input;
				const out = await compact({ messages, usage, contextWindow });
				if (out == null) return null;
				return (Array.isArray(out) ? { messages: out } : out) as CompactionResult;
			},
		};
		return { output: strategy };
	},
});
