# @reactivly/core

## 0.4.0

### Minor Changes

- 7dafb26: Add patches: `live(fn, { key: "id" })` sends a list whole once, then only what changed (rows added with their index, updated, removed, and the order when rows moved), against what this subscriber already has. Rows are compared by content against a copy of what was sent (a row mutated in place is still seen as changed), so it works for keyed projections and for live queries. Values that are not keyed lists, first values and patches as large as the list are sent whole; a list with the same content as what the subscriber has is not sent again, so a per-subscriber filtered view stays quiet when only rows it leaves out change. Without `key`, nothing changes. Add `@reactivly/core/client` (`applyLiveUpdate`, `liveStates`, `applyPatch`: no dependency, any runtime) and `@reactivly/core/react` (`useLiveState`), with `react` as an optional peer.

## 0.3.0

### Minor Changes

- 78bc70b: Add `createLiveQuery`: a query declared at module level and shared by every reader, one query per value of its arguments. A run is never dropped for a newer one: it publishes, then the changes that arrived meanwhile make one more run, so clients keep getting values under load, with at most one run in flight per query. `live` sends one message per update of a live query; `refreshing` is only set while a client waits for a query it just moved to. Add `@reactivly/core/eslint`, with the rule `reactivly/live-query-at-module-level`.
- 8747bb1: Every adapter now recovers from a lost source. Readers get the error with their last value, then:

  - `createPgListener` reconnects while something is read, listens again and re-runs every reader. Delays: 250 ms, doubling up to 10 s, with jitter (`reconnect` option, `false` to give up). Pass `client` as a function to reconnect with your own client.
  - `createMysqlListener` reopens a lost binlog stream the same way; in triggers mode, polling continues and the first successful read re-runs every reader.
  - `createSqliteListener` keeps checking; the first successful check re-runs every reader.
  - `watchFile` reads and watches the file again until it comes back.

## 0.2.0

### Minor Changes

- 7249892: Add `@reactivly/core/mysql`: `createMysqlListener` exposes MySQL tables as lazy accessors, like `createPgListener`. Two modes: `"binlog"` (default) reads the binary log like a replica, through the optional peer `@vlasky/zongji`, loaded on demand: commits are seen within milliseconds, with no trigger and no polling. `"triggers"` takes a query function and polls change counters that `changesTriggerSql(table)` sets up once per table; the counters are sharded so that concurrent writers do not queue behind one row.
- 345df56: Add `@reactivly/core/sqlite`: `createSqliteListener` exposes SQLite tables as lazy accessors, like `createPgListener`. It takes a query function on a dedicated connection and imports no driver (`node:sqlite`, better-sqlite3 and libsql all work). Two modes: `"triggers"` (default, per-table, `changesTriggerSql(table)` once per table) and `"data_version"` (no trigger; every commit re-runs every watched table).

  `createPgListener` now groups notifications: a burst of `NOTIFY` on a channel re-runs its readers once per `batch` window (default 10 ms; `batch: 0` restores one re-run per notification).
