# Sources

[Getting started](getting-started.md) · [Server](server.md) · [Client](client.md) · **Sources** · [Sessions](sessions.md) · [Patterns](patterns.md) · [In production](production.md) · [Testing](testing.md)

Postgres, files, SQLite and MySQL as signals, only watched while someone reads them.

## `createPgListener(config)` — `@reactivly/core/pg`

One dedicated connection, shared by every channel. A channel is `LISTEN`ed only while something reads it.

```ts
const listener = createPgListener({ connectionString });  // or { client: () => new pg.Client(…) } (not a pooled one)
const items$ = listener.table(items);   // Accessor<typeof items>: a Drizzle table, or a name
const raw$ = listener.channel("jobs");  // Accessor<number>: goes up at each notification on any channel
await listener.close();
```

The number of `channel()` also goes up once the channel is observed, at first and after a reconnection, for what was sent
before. A change means "read your data again", not that a notification arrived.

The table needs a trigger to tell what is written. `notifyTriggerSql(table)` returns its SQL: run it once per table, in a
migration. It serves every query, whatever columns they follow, and stays the same when columns are added or renamed.
`channelFor(table)` gives the channel name, `<table>_changes`. A table of a schema is `"chat.messages"`, or a
Drizzle table of `pgSchema("chat")`: its channel is `chat.<table>_changes`. Give the schema both in the migration and in
`listener.table()`, or in neither: `"chat.messages"` and `"messages"` are two channels.

The readers of a table without its triggers get an error. The listener looks again, after the same delays as a
reconnection (below), and they recover once the migration has run. Needs PostgreSQL 14.

### Without a migration

```ts
const listener = createPgListener({ connectionString, install: true });
```

The first reader of a table creates its triggers when they are missing, or replaces those of an older version of
reactivly. Each server reads the catalog when a table gets its first reader (again when they all left and one comes
back), and after a reconnection; it changes nothing when the triggers are there. They are never dropped: without a
reader they cost little, and another server may be listening.

- The role of the connection needs `TRIGGER` on the table and `CREATE` on its schema: suited to an application that connects with the role of its migrations. Otherwise, its readers get the error of PostgreSQL. Replacing an older version also takes the owner of the function: when a migration created it with another role, run `notifyTriggerSql` again with that role.
- Creating the triggers waits for the writes in progress on the table, and new writes queue behind it; reads go on. It gives up after 1 s (a quarter of the `heartbeat` timeout if that is shorter), gives the error to the readers, then tries again.
- A trigger you disabled counts as missing, and is enabled again.
- The triggers of a newer version of reactivly are left alone. If one of them is missing or disabled, the readers get an error: only that version can repair them.

### Only the rows of one user, or one room

With `listener.table(messages)`, a message sent to one user re-runs the query of every user. Name a column, and only
the readers of the values touched re-run. The trigger is the same, so this needs no migration:

```ts
const inbox = createLiveQuery(async (user: string) => {
  const table = listener.table(messages, { by: messages.ownerId, value: user })(); // or by: "owner_id"
  return db.select().from(table).where(eq(table.ownerId, user));
});
```

- **You choose the column**, and it must cover what the query reads: a query joining another table also reads that table (`listener.table(users)()`). Nothing is deduced from the query. With a column name that does not exist, the query is not re-run.
- An update that changes the column re-runs the readers of the old value and of the new one. `TRUNCATE` re-runs those of every value. A row whose column is `NULL` re-runs nobody.
- A statement that writes more than 100 rows, or too many values for a notification (8,000 bytes), re-runs every reader of the table. So does a reader of a value longer than 200 characters, or of an array, a composite or JSON (a value starting with `{`, `[`, `(` or `"`), at each write. When in doubt, a query runs once too often, never too rarely.
- `value` is compared as text with what PostgreSQL writes: a `uuid` in lower case, `"1.50"` for a `numeric(10, 2)`, `"10.0.0.1"` without `/32` for an `inet`. Do not follow a `timestamptz`: its text depends on the time zone of the connection that writes.
- Every server receives a notification for each write to the tables it reads, and sorts them in memory.
- The trigger costs about 0.1 ms per statement writing one row, 1 ms for 50 rows, and next to nothing beyond 100 rows (measured on a table of 8 columns).
- The notification holds a short hash of each value, not the value. PostgreSQL has no permission on channels: any role connected to the database can listen, and check whether a value it guesses was written.

Whether a user may read these rows is yours to check, in the procedure: take `user` from the session, not from the input.

Notifications are grouped: the first one opens a `batch` window (default 10 ms) and each channel notified during it
re-runs its readers once, at the end. A statement touching many rows, or a burst of writes, re-runs readers once.
The window does not move, so a steady stream still refreshes every `batch` ms. `batch: 0` re-runs on every notification.

When the connection is lost (database restart, network, idle timeout), readers get the error with their last value,
and the listener reconnects while something is read: it `LISTEN`s again, then re-runs every reader, since the
notifications sent meanwhile are lost. Attempts wait 250 ms, then twice longer each time up to 10 s, give or take 25%;
`reconnect: { minDelay, maxDelay }` changes the delays, `reconnect: false` gives up at the first loss. A `client`
given as an instance cannot reconnect (a `pg.Client` connects once): give a function that creates one.

A connection can also die without a word (network cut, firewall dropping idle connections), which looks like a
database without writes. While something is read, the listener sends a `SELECT 1` every 30 s: without an answer in
10 s, the connection is lost and replaced as above, so a dead one is noticed within about 40 s.
`heartbeat: { interval, timeout }` changes these, `heartbeat: false` turns the check off.

### With Kysely

Give the name of the table: the accessor returns it, typed, for `selectFrom`. SQLite and MySQL listeners take a name too.

```ts
await pool.query(notifyTriggerSql("messages")); // once, in a migration

const inbox = createLiveQuery(async (user: string) => {
  const table = listener.table("messages", { by: "owner_id", value: user })();
  return db.selectFrom(table).selectAll().where("owner_id", "=", user).execute();
});
```

- A table of a PostgreSQL schema has the same name on both sides: `"chat.messages"`.
- With the `CamelCasePlugin`, Reactivly takes the names of the database: `listener.table("user_notes", { by: "owner_id", … })`, then `db.selectFrom("userNotes")`.
- The name given to `by` is not checked: with a wrong one, the query is not re-run.

## `watchFile(path, options?)` — `@reactivly/core/fs`

The content of a file, as a lazy accessor. The file is watched while something reads it; editors that save by
replacing the file are followed. Options: `encoding` (default `"utf8"`), `debounce` (default 20 ms). A file that
cannot be read (deleted, replaced, permissions) gives readers the error with the last content; it is read and
watched again until it comes back (`reconnect`, as for `createPgListener`).

## `createSqliteListener(config)` — `@reactivly/core/sqlite`

SQLite tables as lazy accessors, like `createPgListener`. No driver is imposed: give it a query function on a
connection **dedicated to the listener** (SQLite only reports to a connection the commits of other connections).

```ts
import { DatabaseSync } from "node:sqlite"; // or better-sqlite3, libsql…
import { createSqliteListener, changesTriggerSql } from "@reactivly/core/sqlite";

db.exec(changesTriggerSql(items));            // once, in a migration ("triggers" mode only)

const watcher = new DatabaseSync("app.db");   // the listener's own connection
const listener = createSqliteListener({ path: "app.db", query: (sql) => watcher.prepare(sql).all() });
const items$ = listener.table(items);         // re-runs its readers after each commit that changed items
```

A commit is noticed through `PRAGMA data_version` (a few µs), checked when the database files change and every
`interval` ms (default 1000) in case a file event is missed. Bursts of commits are grouped (`debounce`, default 10 ms).
Nothing is watched while no table is read. Two modes:

| `mode` | Detection | Cost |
|---|---|---|
| `"triggers"` (default) | Per table: only the changed tables re-run their readers. Needs `changesTriggerSql(table)` once per table. | SQLite triggers run per row: invisible for application writes, but bulk writes on the table cost about 2–3×, and `DELETE` without `WHERE` loses its fast path. |
| `"data_version"` | Any commit re-runs the readers of every watched table. No trigger, no schema change. | None on writes; more re-reads. |

Writes from any connection or process are seen, in both modes. A failed check (database locked, file replaced)
gives readers the error with their last value; the checks go on, and the first one that succeeds re-runs every reader.

## `createMysqlListener(config)` — `@reactivly/core/mysql`

MySQL tables as lazy accessors, like `createPgListener`. Two modes:

```ts
import { createMysqlListener, changesTriggerSql } from "@reactivly/core/mysql";

// "binlog" (default): reads the binary log like a replica. Needs @vlasky/zongji.
const listener = createMysqlListener({
  connection: { host, port, user, password },   // REPLICATION SLAVE, REPLICATION CLIENT, SELECT
  database: "app",
});

// "triggers": triggers count the changes, the listener polls the counters. No binlog access needed.
for (const sql of changesTriggerSql(items)) await pool.query(sql); // once per table, in a migration
const listener = createMysqlListener({
  mode: "triggers",
  query: async (sql) => (await pool.query(sql))[0] as unknown[],   // mysql2/promise, autocommit
});

const items$ = listener.table(items); // re-runs its readers after each commit that changed items
```

| `mode` | Detection | Cost |
|---|---|---|
| `"binlog"` (default) | Each commit, within milliseconds, per table; also `TRUNCATE` and other DDL. Rolled-back transactions are never seen. | None on writes. One replication connection while something is read; the server sends it every row change, and only the tables being read are decoded. Needs `binlog_format=ROW` (the default since MySQL 5.7) and a `serverId` unique among the server's replicas (random by default). |
| `"triggers"` | Per table, every `interval` ms (default 500). Commits only. | Triggers run per row and bump one of 16 counter rows per table, picked by connection: concurrent writers do not queue behind a single counter. `TRUNCATE` fires no trigger. |

Changes are grouped: the readers of a table re-run at most once per `batch` window (default 10 ms). Nothing is
watched while no table is read. Tested against MySQL 8.4; zongji also supports 5.7, 8.0 and MariaDB.

Failures give readers the error with their last value, then recover by themselves. In `"binlog"` mode, a lost stream
is reopened while something is read (`reconnect`, as for `createPgListener`), then every reader re-runs. In
`"triggers"` mode the polling goes on, and the first read that succeeds re-runs every reader.

A connection that died without a word is noticed too (`heartbeat`, as for `createPgListener`). In `"binlog"` mode, the
server sends a sign of life every 30 s when it has nothing else to send, and a stream silent for about 40 s is replaced.
In `"triggers"` mode, a `query` without an answer in 10 s is an error, and the next ones go on, spaced out: it cannot be
cancelled from here, and may still hold a connection of your pool. To free it, give up in your `query` and destroy the
connection (the `timeout` of mysql2 alone does not give it back to the pool). `getConnection()` also waits, without a
limit, when every connection is taken: give the listener a small pool of its own, or set `queueLimit`.

```ts
query: async (sql) => {
  const conn = await pool.getConnection();
  try {
    const [rows] = await conn.query({ sql, timeout: 5_000 });
    conn.release();
    return rows as unknown[];
  } catch (err) {
    conn.destroy();
    throw err;
  }
},
```
