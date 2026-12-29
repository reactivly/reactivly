---
"@reactivly/core": minor
---

`createPgListener({ connectionString, install: true })` creates the triggers of a table when its first reader finds them
missing or older than this version: no migration to write. The role needs `TRIGGER` on the table and `CREATE` on its schema,
and to own the function of the triggers to replace an older version.

Without `install`, the readers of a table without its triggers now get an error, instead of data that never changed. They
recover once the migration has run.

`notifyTriggerSql` replaces the triggers without blocking the reads, and needs PostgreSQL 14. The `query` of a
`ListenClient` must return the rows.
