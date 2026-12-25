---
"@reactivly/core": minor
---

**Breaking:** `@reactivly/core/pg`: one trigger per table serves every query. `listener.table(table, { by, value })` follows any column without another migration, including a column added or renamed later, and `notifyTriggerSql` no longer has a `by` option.

Drop the triggers of 0.7, and run `notifyTriggerSql(table)` on each table.

- A write that touches the rows of a value now also re-runs the readers of `listener.table(table)`.
- A statement writing more than 100 rows re-runs every reader of the table.
- Following a `timestamptz` column no longer works: its text depends on the connection that writes.
- Drizzle tables of a `pgSchema` are supported. Their channel now holds the name of the schema: `chat.messages_changes`. Pass the same Drizzle table to `notifyTriggerSql` and to `listener.table`: `"messages"` alone is another channel.
