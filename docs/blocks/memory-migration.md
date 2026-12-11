---
title: Memory Migration
description: The Memory Migration block creates the tables, or MongoDB collections and indexes, that the Memory block keeps conversations in; it is safe to run again and has a dry run.
---

# Memory Migration

Creates the tables (on MongoDB, the collections and indexes) that the [Memory](/blocks/memory) block keeps conversations in. Running it again changes nothing, so it is safe to run on every deploy.

## When to use it

- Once, before the first Memory block runs: from a setup route, a workflow, or the block's sandbox.
- Again with **Include runs table** on when you turn on **Save runs** in Memory.
- With **Dry run** on to see what it would create, for a review or to run by hand.

## Inputs

| Name | Required | Default | What it does |
| :--- | :--- | :--- | :--- |
| Database | Yes | | A PostgreSQL, MySQL or MongoDB integration |
| Table prefix | No | `ai_` | Starts every table name. A lowercase letter, then lowercase letters, digits and `_`, up to 40 characters. Use the same prefix in Memory |
| Include runs table | No | Off | Also create `<prefix>runs`, which Memory's **Save runs** writes to |
| Dry run | No | Off | Return the statements without running them |

## Outputs

| Handle | When | Output |
| :--- | :--- | :--- |
| `source` | The statements ran, or a dry run listed them | `{ statements, dryRun }` |

`statements` lists every statement in order: SQL on PostgreSQL and MySQL, the collection and index commands on MongoDB.

## Example

```
Entrypoint (POST /setup/memory) → Memory Migration (Database: main-db, Include runs table: on) → Response 200
```

A dry run on PostgreSQL returns, shortened:

```json
{
  "statements": [
    "CREATE TABLE IF NOT EXISTS ai_threads (id VARCHAR(255) PRIMARY KEY, resource_id VARCHAR(255), meta JSONB, ...)",
    "CREATE INDEX IF NOT EXISTS ai_threads_resource_id ON ai_threads (resource_id)",
    "CREATE TABLE IF NOT EXISTS ai_messages (...)",
    "..."
  ],
  "dryRun": true
}
```

## How it behaves

It creates these tables, with `ai_` standing for the prefix:

| Table | What it holds |
| :--- | :--- |
| `ai_threads` | One row per conversation |
| `ai_messages` | Its messages in order |
| `ai_runs` | With **Include runs table**: one row per agent run, with its steps, token usage and finish reason |
| `ai_schema_version` | The version of these tables, `1` |

The columns are listed in [Memory Schema](/concepts/memory-schema).

- Everything is created only when it does not exist yet. Existing tables and their rows are never changed.
- Deleting a thread deletes its messages and runs (SQL databases).
- `meta` is yours: a JSON column you can fill and query; the Memory block leaves it alone.

## Related blocks

- [Memory](/blocks/memory): reads and writes these tables.
- [Agent](/blocks/agent): uses Memory through its Memory handle.
