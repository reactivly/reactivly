---
"@reactivly/core": minor
---

Add `@reactivly/core/sqlite`: `createSqliteListener` exposes SQLite tables as lazy accessors, like `createPgListener`. It takes a query function on a dedicated connection and imports no driver (`node:sqlite`, better-sqlite3 and libsql all work). Two modes: `"triggers"` (default, per-table, `changesTriggerSql(table)` once per table) and `"data_version"` (no trigger; every commit re-runs every watched table).

`createPgListener` now groups notifications: a burst of `NOTIFY` on a channel re-runs its readers once per `batch` window (default 10 ms; `batch: 0` restores one re-run per notification).
