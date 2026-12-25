---
"@reactivly/core": minor
---

**Breaking:** `@reactivly/core/pg`: one trigger per table serves every query. `listener.table(table, { by, value })` follows any column without another migration, including a column added or renamed later, and `notifyTriggerSql` no longer has a `by` option.

Run `notifyTriggerSql(table)` again on each table, in a migration: it replaces the triggers of the previous versions, `by` ones included. Do it when you deploy this version: with only the former `by` triggers, the queries are not re-run. In the other direction, a server still on 0.7 no longer gets the changes of a `by` value once the triggers are replaced: do not leave both versions running.

To go back to 0.7, first remove the new triggers, which would keep sending hashes of the values of every column. This does it for all the tables; then create the triggers of 0.7 again:

```sql
DO $$
DECLARE fn regprocedure;
BEGIN
  FOR fn IN SELECT oid FROM pg_proc WHERE prorettype = 'trigger'::regtype AND prosrc LIKE '%rows\_written%' LOOP
    EXECUTE format('DROP FUNCTION %s CASCADE', fn);
  END LOOP;
END $$;
```

- A write that touches the rows of a value now also re-runs the readers of `listener.table(table)`.
- A statement writing more than 100 rows re-runs every reader of the table.
- Following a `timestamptz` column no longer works: its text depends on the connection that writes.
- Drizzle tables of a `pgSchema` are supported. Their channel now holds the name of the schema: `chat.messages_changes`. Pass the same Drizzle table to `notifyTriggerSql` and to `listener.table`: `"messages"` alone is another channel.
