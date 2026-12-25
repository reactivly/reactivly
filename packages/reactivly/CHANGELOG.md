# @reactivly/core

## 0.7.0

### Minor Changes

- f05b31b: **Breaking:** `live(fn, { patch })` replaces `key` and `partial`, and patches objects and nested lists too, at any depth.

  ```ts
  live(posts, { key: "id" }); // before, with or without `partial: true`
  live(posts, { patch: "id" }); // after

  live(settings, { patch: true }); // new: an object
  live(room, { patch: { messages: "id" } }); // new: a list in an object
  ```

  Objects are compared property by property without anything to declare. Each list is followed by the key given at its place; TypeScript checks the names. The value that clients get does not change, but the patches do: ship the clients first, with this version. `LivePatch` is no longer generic, `applyPatch` takes an object or a list, and `LiveKeyOf`, `LiveRow` and `LiveRowChange` are gone.

- 349f570: Add `dropSlowClients(wss.clients)`: closes the WebSocket connections whose client no longer reads (more than 512 KB waiting for 5 s by default, without going down). Over WebSocket, tRPC and oRPC send every state without waiting for the client, so a stuck one used the server's memory without limit; the README said otherwise.
- 75eee5d: Add `createLiveClient` to `@reactivly/core/client`: follows live procedures over one connection shared by the page, with any transport (tRPC, oRPC). It applies patches in order, starts a subscription again when the connection is lost or when the server refused or ended it (growing delay, jitter), starts everything again for another account (`restart()`), and does not repeat an identical state.
- e3008ce: **Breaking:** `live(fn, options)` is now a whole procedure, to pass to tRPC's `subscription` or oRPC's `handler`. `fn` gets the call (`ctx`, `input`…) and returns a value or an accessor; the client's `signal` is used by itself.

  ```ts
  // before
  posts: t.procedure.subscription(async function* ({ ctx, signal }) {
    yield* live(ctx.session.posts, { signal });
  }),
  // after
  posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
  ```

  The generator is now `liveStream(fn, { signal })`, for a procedure that does something around the subscription: renaming `live` to `liveStream` is enough to keep the old code. What clients receive does not change.

- 0fe8df2: `createLiveQuery(fn, { retry: true })` runs a failed query again while someone reads it, with a growing delay (250 ms to 10 s, jitter): readers keep the last value instead of getting the error. `retry.when(error)` tells a passing failure from a final refusal, `retry.attempts` gives readers the error when an outage lasts. Off by default.
- dd93d6e: Add `liveStats()` (open subscriptions, live queries read now, runs, errors, retries) and `stats()` on the PostgreSQL, MySQL and SQLite listeners (channels observed, reconnections).
- f4f0ba7: Add the ESLint rule `reactivly/no-read-after-await`, a warning in `recommended`: a signal, a table or a live query read after an `await` in a live query or an async memo is not tracked, and its changes were missed without an error.
- 990cfe0: PostgreSQL notifications per value of a column: `notifyTriggerSql(messages, { by: messages.ownerId })` creates the triggers, and `listener.table(messages, { by: messages.ownerId, value: user })` changes only when a row of that user does. An update of the column notifies the old and the new value, `TRUNCATE` every value, and a bulk write once per distinct value.
- 62bf461: Add `@reactivly/core/testing`: `createTestSource()`, a listener without a database that you trigger by hand, and `watchLive()`, which waits for the next value of a live query or a live procedure, with a time limit.
- 632e1de: Add `useLive` to `@reactivly/core/react`: follows any `live()` procedure and returns its `LiveState`, whether the server sends whole values or patches. It takes tRPC's `subscriptionOptions()` as it is, or a key and a function that opens the stream (oRPC), and starts a subscription again when it ends. `createLiveStore` (`@reactivly/core/client`) does the same without a framework.

### Patch Changes

- 990cfe0: `listener.channel(name)` and `listener.table(name)` forget a channel after its last reader. Every name ever read stayed in memory, which adds up with a channel per user.
- bd2b061: `createLiveQuery`: a query that reads something not loaded yet (`watchFile`, an async memo, another live query) waits for it, instead of staying `loading` forever or running on `undefined`.
- 452f4e7: Document how to read a value right after writing it, with what Solid provides: the value the setter returns, or `flush(() => setX(…))`.
- bf1e971: `listener.stats().reconnects` no longer counts a reconnection after the late failure of a reader that had already left.
- 520dcc0: `createLiveQuery`: a run that gives the same content as the previous one no longer sends anything, nor re-runs the live queries that read it. A write that did not concern a client sent it the same value again.
- f4f0ba7: `live()` sees the changes of store rows held by a plain array or object, such as `live(() => store.list.map((row) => row))` or `live(() => ({ rows: store.list }))`. Only changes of the list itself were sent, without an error.
- e9813a0: Rare cases of live queries, patches and stores:

  - `createLiveQuery`: a result that cannot be compared with the previous one (a getter that throws) is sent as a new one. The update was lost, with an unhandled rejection.
  - `createLiveStore`: a listener added while the source gives its first state no longer opens a second subscription, which stayed open.
  - `live(fn, { patch: "" })`: an empty property name is a key like the others.
  - `live(fn, { patch })`: a value where thousands of objects become the same one no longer takes a time that grows with their square.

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
