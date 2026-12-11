---
title: Memory Schema
description: The tables Memory keeps conversations in (threads, messages, the optional runs table and the schema version), their columns, the meta column, resource ids, and how to query them.
---

# Memory schema

[Memory](/blocks/memory) keeps conversations in tables in your own database. [Memory Migration](/blocks/memory-migration) creates them. They are plain tables: you can read them, report on them and back them up like any other data.

Every table name starts with the **table prefix**, `ai_` unless you change it. On MongoDB each table is a collection, and the `id` column is the document's `_id`.

## The tables

### `ai_threads`

One row per conversation (thread).

| Column | What it holds |
| :--- | :--- |
| `id` | The **Thread id** you set in Memory, like a chat id |
| `resource_id` | The **Resource id** the thread was first saved with, or empty |
| `meta` | Yours, see [below](/concepts/memory-schema#meta-is-yours) |
| `created_at` | When something was first saved to the thread |
| `updated_at` | When something was last saved to it |

On MongoDB a thread also has a `last_seq` field: the number of the newest message.

### `ai_messages`

The messages of every thread, one row per message.

| Column | What it holds |
| :--- | :--- |
| `id` | A random id |
| `thread_id` | The thread it belongs to |
| `seq` | Its place in the thread: `1`, `2`, `3`… Unique within a thread |
| `role` | `system`, `user`, `assistant` or `tool` |
| `content` | The whole message as JSON, in AI SDK format, ready to send to a model again |
| `meta` | `{ "summary": true }` on a [compaction](/concepts/compaction) summary, else yours |
| `created_at` | When it was saved |

Only messages are stored, never raw stream events: messages can be sent to a model again, events cannot. Raw events go to the Agent's **On step** handle and to the stream (see [Events and Transparency](/concepts/events)).

### `ai_runs` (optional)

Created only when Memory Migration runs with **Include runs table** on. Memory writes to it only with **Save runs** on: one row per agent run.

| Column | What it holds |
| :--- | :--- |
| `id` | A random id |
| `thread_id` | The thread the run belongs to |
| `steps` | The run's steps as JSON, as the Agent's `steps` output gives them |
| `usage` | The run's total token counts |
| `finish_reason` | How the run ended, like `stop` or `tool-calls` |
| `meta` | Yours |
| `created_at` | When the run was saved |

Use it to see what an agent did in a past conversation, or to add up token use per thread or per user.

### `ai_schema_version`

One row with the version of these tables, `1`. It tells a later version of the plugin which tables it is looking at.

## `meta` is yours

Threads, messages and runs each have a `meta` JSON column for anything of yours: a title for the thread, a channel, a rating of an answer. Fill it with your own database blocks.

One key is Memory's: a summary message is saved with `{ "summary": true }`, and loading starts at the newest message whose `meta.summary` is `true` (unless **Start at summary** is off). Do not set `summary` on messages yourself unless you mean loading to start there.

## Resource ids

A **resource** is whoever owns a thread, usually a user id. When Memory has a **Resource id**:

- Loading a thread that belongs to someone else returns no messages.
- Saving to a thread that belongs to someone else fails.
- A thread first saved with no resource belongs to nobody, and saving to it with a resource id fails too.

Set it whenever thread ids could be guessed or sent by the client, so one user can never read another user's conversation.

## Deleting

Deleting a row from `ai_threads` deletes its messages and runs too, on PostgreSQL and MySQL. On MongoDB, delete a thread's messages and runs yourself, by `thread_id`.

## Example queries

The ten threads with the most messages, on PostgreSQL:

```sql
SELECT thread_id, COUNT(*) AS messages
FROM ai_messages
GROUP BY thread_id
ORDER BY messages DESC
LIMIT 10;
```

Tokens used per user, from the runs table:

```sql
SELECT t.resource_id, SUM((r.usage->>'totalTokens')::int) AS tokens
FROM ai_runs r JOIN ai_threads t ON t.id = r.thread_id
GROUP BY t.resource_id;
```
