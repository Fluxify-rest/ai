import { block, handle, hint, param } from "@fluxify/sdk/blocks";
import type { ModelMessage } from "ai";
import type { MemoryRequest, RunRecord } from "../../lib/memory";
import { errorMessage } from "../../lib/schema";
import { openStore, storeParams, tableNames } from "../../lib/store";
import { loadMessages, saveMessages } from "./messages";

const loading = { operation: ["agent", "load"] } as const;
const saving = { operation: ["agent", "save"] } as const;

export default block({
	name: "fluxify/ai/memory/memory",
	label: "Memory",
	description: "Keeps a conversation's messages in your database.",
	icon: "./icons/memory.svg",
	docs: `Stores the messages of a conversation (a thread) in your own PostgreSQL, MySQL or MongoDB database, and loads the latest ones back. Wire it to an **Agent**'s **Memory** handle, or use it on its own to load and save around an **LLM Call**.

## When to use it
- A chat that should remember earlier turns: wire it to the Agent's **Memory** handle.
- Keep a history next to an **LLM Call**: **Load** before the call, **Save** after it.
- Run **Memory Migration** once first: it creates the tables this block uses.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | A PostgreSQL, MySQL or MongoDB integration |
| Table prefix | No | \`ai_\` | The prefix Memory Migration used |
| Operation | No | \`agent\` | \`agent\` answers the Agent's Memory handle, \`load\` and \`save\` run on their own |
| Thread id | Yes | | Which conversation, like a chat id from the request |
| Resource id | No | | Who owns the thread, like a user id. Set: other resources' threads read as empty and cannot be written |
| Load (agent, load) | No | \`last messages\` | \`last messages\` or \`token budget\` |
| Last messages | No | \`20\` | How many of the newest messages to load |
| Token budget | No | \`4000\` | Load the newest messages that fit in about this many tokens |
| Start at summary (agent, load) | No | On | Load from the thread's latest compaction summary on. Off: ignore summaries |
| Messages (save) | Yes, to save | | Code that returns the messages to append, in AI SDK format |
| Summary (save) | No | | Code that returns summary messages to save first, flagged, like a **Compactor**'s \`persist\` |
| Run (save) | No | | Code that returns \`{ steps, usage, finishReason }\` to store with **Save runs** |
| Save runs (agent, save) | No | Off | Also store each run's steps and token usage. Needs the runs table |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`source\` | Loaded | The messages, oldest first, ready to pass to an LLM Call or Agent |
| \`source\` | Saved | \`{ threadId, saved }\`: how many messages were added |

## Example
With an Agent:

\`\`\`
Agent (Prompt: js:input.body.message)
  └─ memory → Memory (Database: main-db, Thread id: js:getRequestBody().chatId)
\`\`\`

Around an LLM Call:

\`\`\`
Memory (load) → LLM Call (Messages: return input, Prompt: …) → Memory (save, Messages: return [...]) → Response
\`\`\`

## How it behaves
- On the Agent's Memory handle it loads before the run and appends the new messages (the prompt and the model's reply) after it. Nothing else is stored: no hidden state.
- A compaction's summary (the Agent's \`persist\`, or **Summary** on its own) is saved before the run's messages, with \`{ "summary": true }\` as its \`meta\`. Loading then starts at the latest summary, so the thread does not grow back past the context window. Every message stays stored.
- Messages are kept in the order they were saved, numbered by the database, even when two runs save to the same thread at once.
- A thread is created the first time something is saved to it.
- Loading never starts with a tool result whose tool call was cut off, since models refuse that.
- The token budget is an estimate, about four characters a token.
- Inside a **DB Transaction** on PostgreSQL or MySQL, saving takes part in the transaction.
- Missing tables fail the run with a message to run Memory Migration. **Save runs** without the runs table fails before anything is saved.

## Related blocks
- **Memory Migration**: creates the tables.
- **Agent**: uses it through its Memory handle.
- **LLM Call**: pair it with Load and Save.
- **Compactor**: writes the summary it starts from.`,
	permissions: { integrations: ["database"] },
	handles: {
		in: [handle.in("target", { position: "top" })],
		out: [handle.out("source")],
	},
	params: {
		...storeParams,
		operation: param.select({
			label: "Operation",
			description: "agent: wired to an Agent's Memory handle, which says what to do",
			options: ["agent", "load", "save"],
			default: "agent",
		}),
		threadId: param.string({ label: "Thread id", required: true }),
		resourceId: param.string({ label: "Resource id" }),
		strategy: param.select({
			label: "Load",
			options: ["last messages", "token budget"],
			default: "last messages",
			visibleWhen: loading,
		}),
		lastN: param.number({
			label: "Last messages",
			default: 20,
			min: 1,
			max: 1000,
			integer: true,
			visibleWhen: { all: [loading, { strategy: "last messages" }] },
		}),
		tokenBudget: param.number({
			label: "Token budget",
			default: 4000,
			min: 1,
			integer: true,
			visibleWhen: { all: [loading, { strategy: "token budget" }] },
		}),
		fromSummary: param.boolean({
			label: "Start at summary",
			description: "Load from the thread's latest compaction summary on, when it has one",
			default: true,
			visibleWhen: loading,
		}),
		messages: param.js({
			label: "Messages",
			description: "Code that returns the AI SDK messages to append",
			visibleWhen: { operation: "save" },
		}),
		summary: param.js({
			label: "Summary",
			description:
				"Code that returns summary messages to save first, flagged: a Compactor's persist",
			visibleWhen: { operation: "save" },
		}),
		run: param.js({
			label: "Run",
			description: "Code that returns { steps, usage, finishReason }, stored with Save runs",
			visibleWhen: { operation: "save" },
		}),
		saveRuns: param.boolean({
			label: "Save runs",
			default: false,
			visibleWhen: saving,
		}),
		runsHint: hint(
			"Save runs needs the runs table: run Memory Migration with **Include runs table** on first.",
			{
				tone: "warning",
				visibleWhen: { all: [saving, { saveRuns: true }] },
			},
		),
	},
	async run({ params: p, input, ctx }) {
		const fromAgent = p.operation === "agent";
		const request = (fromAgent ? input : { op: p.operation }) as Partial<MemoryRequest> | undefined;
		if (request?.op !== "load" && request?.op !== "save")
			throw new Error(
				'agent mode expects { op: "load" } or { op: "save" } as input: wire this block to an Agent\'s Memory handle, or pick load or save',
			);
		const { dialect, db } = await openStore(ctx, p.database);
		const tables = tableNames(p.tablePrefix);
		const thread = {
			threadId: p.threadId,
			resourceId: p.resourceId || undefined,
		};
		try {
			if (request.op === "load") {
				const output: ModelMessage[] = await loadMessages(dialect, db, tables, {
					...thread,
					fromSummary: p.fromSummary,
					...(p.strategy === "token budget" ? { tokenBudget: p.tokenBudget } : { lastN: p.lastN }),
				});
				return { output };
			}
			const messages =
				(fromAgent ? (request as { messages?: unknown }).messages : p.messages) ?? [];
			if (!Array.isArray(messages)) throw new Error("messages must be a list of AI SDK messages");
			const run = (fromAgent ? (request as { run?: RunRecord }).run : p.run) as
				| RunRecord
				| undefined;
			if (p.saveRuns && !run) throw new Error("Save runs is on, but no run was given");
			const summary = (fromAgent ? (request as { persist?: unknown }).persist : p.summary) ?? [];
			if (!Array.isArray(summary)) throw new Error("summary must be a list of AI SDK messages");
			return {
				output: await saveMessages(dialect, db, tables, {
					...thread,
					messages,
					summary,
					run: p.saveRuns ? run : undefined,
				}),
			};
		} catch (error) {
			const message = errorMessage(error);
			if (!message.startsWith("the runs table") && /does not exist|doesn't exist/i.test(message))
				throw new Error(
					`the memory tables with prefix '${p.tablePrefix}' are missing: run Memory Migration first (${message})`,
				);
			throw error;
		}
	},
});
