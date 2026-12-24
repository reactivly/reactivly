# @reactivly/core

## 0.6.0

### Minor Changes

- 27f154e: `createPgListener` and `createMysqlListener` notice a connection that died without a word (network cut, firewall dropping idle connections): readers kept their last value as if it were up to date, for as long as the server ran. They now get the error, then the new values once the connection is replaced.

  - PostgreSQL: a `SELECT 1` every 30 s while something is read. No answer in 10 s, also to connect and to `LISTEN`, and the connection is replaced.
  - MySQL, binlog: the server sends a sign of life every 30 s without events. A stream silent for about 40 s is replaced.
  - MySQL, triggers: a `query` without an answer in 10 s is an error, and the polling goes on.

  `heartbeat: { interval, timeout }` changes the delays, `heartbeat: false` turns the check off.

### Patch Changes

- d350357: A live query (`createLiveQuery`) reports a source that is down: its readers get the error with the last value until a run succeeds with the source back, and they get it at once, even while a run is in flight. They kept the last value as if it were up to date.

## 0.5.0

### Minor Changes

- ed99739: Add `partial` to `live(fn, { key, partial: true })`: a row sends only the properties that changed (`changed` in the patch: properties to set, names to delete), for rows that change often and little. When all 100 rows of a list change 2 properties of 8, an update takes 4 KB instead of 11. Off by default: clients must run this version of `@reactivly/core/client` or `/react` before a server turns it on, 0.4 ignores these changes.

### Patch Changes

- 13e309b: `live(fn, { key })` no longer fails with a `RangeError` on rows that contain themselves (for transports that can send them, such as superjson).
- 56641bb: `live(fn, { key })` uses less CPU: it copies only the rows that changed instead of the whole list at each update. With 100 subscribers to a list of 100 rows, an update takes 2 to 5 times less server time. What is sent does not change.
- ef3ea2f: Three cases where a live query missed changes:

  - `listener.table()` or `listener.channel()` called inside a query, not at module level, stopped notifying after the first change.
  - A write made between the first read of a table and the moment the listener observes it (`LISTEN` active, binlog open, first counters read) was not seen until the next one. Readers now run once more when the observation starts.
  - A write made while a query was running closed the observation of its tables until the next run: a change in between could be missed. What a query reads now stays observed.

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
