import { block, param } from "@fluxify/sdk/blocks";
import { migration, openStore, storeParams, tableNames } from "../../lib/store";

export default block({
	name: "fluxify/ai/memory/migration",
	label: "Memory Migration",
	description: "Creates the tables the Memory block stores conversations in.",
	icon: "./icons/memory-migration.svg",
	docs: `Creates the tables (on MongoDB, the collections and indexes) that the **Memory** block keeps conversations in. Running it again changes nothing, so it is safe to run on every deploy.

## When to use it
- Once, before the first **Memory** block runs: from a setup route, a workflow, or the block's sandbox.
- Again with **Include runs table** on when you turn on **Save runs** in Memory.
- With **Dry run** on to see what it would create, for a review or to run by hand.

## Inputs
| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | A PostgreSQL, MySQL or MongoDB integration |
| Table prefix | No | \`ai_\` | Starts every table name. Lowercase letters, digits and \`_\`. Use the same prefix in Memory |
| Include runs table | No | Off | Also create \`<prefix>runs\`, which Memory's **Save runs** writes to |
| Dry run | No | Off | Return the statements without running them |

## Outputs
| Handle | When | Output |
| :--- | :--- | :--- |
| \`source\` | The statements ran, or a dry run listed them | \`{ statements, dryRun }\` |

\`statements\` lists every statement in order: SQL on PostgreSQL and MySQL, the collection and index commands on MongoDB.

## Example
\`\`\`
Entrypoint (POST /setup/memory) → Memory Migration (Database: main-db, Include runs table: on) → Response 200
\`\`\`

## How it behaves
It creates these tables, with \`ai_\` standing for the prefix:

| Table | What it holds |
| :--- | :--- |
| \`ai_threads\` | One row per conversation: \`id\`, \`resource_id\`, \`meta\`, \`created_at\`, \`updated_at\` |
| \`ai_messages\` | Its messages in order: \`id\`, \`thread_id\`, \`seq\`, \`role\`, \`content\`, \`meta\`, \`created_at\` |
| \`ai_runs\` | With **Include runs table**: one row per agent run, with its steps, token usage and finish reason |
| \`ai_schema_version\` | The version of these tables, \`1\` |

- Everything is created only when it does not exist yet. Existing tables and their rows are never changed.
- Deleting a thread deletes its messages and runs (SQL databases).
- \`meta\` is yours: a JSON column you can fill and query; the Memory block leaves it alone.

## Related blocks
- **Memory**: reads and writes these tables.
- **Agent**: uses Memory through its Memory handle.`,
	permissions: { integrations: ["database"] },
	params: {
		...storeParams,
		includeRuns: param.boolean({ label: "Include runs table", default: false }),
		dryRun: param.boolean({ label: "Dry run", default: false }),
	},
	async run({ params, ctx }) {
		const { dialect, db } = await openStore(ctx, params.database);
		const statements = migration(dialect, tableNames(params.tablePrefix), params.includeRuns);
		if (!params.dryRun) for (const s of statements) await s.run(db);
		return { output: { statements: statements.map((s) => s.text), dryRun: params.dryRun } };
	},
});
