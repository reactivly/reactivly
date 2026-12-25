// Targeted notifications, against a real PostgreSQL.
import { readFileSync } from "node:fs";
import { createSignal } from "@solidjs/signals";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgSchema, pgTable, serial, text } from "drizzle-orm/pg-core";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLiveQuery, liveStream, type LiveState } from "../src/index.js";
import { channelFor, createPgListener, notifyTriggerSql, type ColumnRef, type PgListener } from "../src/pg/index.js";
import { startPostgres } from "./helpers/postgres.js";
import { settle, until } from "./helpers/time.js";

const messages = pgTable("messages", { id: serial("id").primaryKey(), ownerId: text("owner_id"), room: integer("room"), body: text("body") });

let server: Awaited<ReturnType<typeof startPostgres>>;
let listener: PgListener;
/** Every notification sent, whoever listens. */
let ears: pg.Client;
/** Notifications of "barrier" that reached the listener. */
let barriers = 0;
const stopBarrier = new AbortController();
const heard: string[] = [];
const query = (sql: string, values?: unknown[]) => server.db.query(sql, values);

beforeAll(async () => {
  server = await startPostgres();
  await query(`CREATE TABLE messages (id serial PRIMARY KEY, owner_id text, room int, body text)`);
  await query(notifyTriggerSql(messages));
  await query(notifyTriggerSql(messages)); // again: no error
  listener = createPgListener({ connectionString: server.connectionString });
  ears = new pg.Client({ connectionString: server.connectionString });
  await ears.connect();
  ears.on("notification", (m) => void heard.push(`${m.channel} ${m.payload}`));
  void (async () => {
    for await (const s of liveStream(listener.channel("barrier"), { signal: stopBarrier.signal })) barriers += s.status === "ready" ? 1 : 0;
  })();
  await until(() => barriers >= 2, "the first LISTEN"); // the first read, then the one once it is active
}, 60_000);
afterAll(async () => {
  stopBarrier.abort();
  await listener?.close();
  await ears?.end();
  await server?.stop();
}, 30_000);
/** Everything notified so far has reached the listener: a connection gets notifications in order. */
async function delivered() {
  const before = barriers;
  await query("NOTIFY barrier");
  await until(() => barriers > before, "the barrier");
  await settle(20);
}
beforeEach(async () => {
  await query("TRUNCATE messages");
  await delivered();
});

type Table = Parameters<PgListener["table"]>[0];
const listened = new Map<string, Promise<void>>();
/** Keeps the channel of a table LISTENed: the readers that come next run once, not once more later. */
function listen(table: Table) {
  const channel = channelFor(table);
  const start = async () => {
    let runs = 0;
    const q = createLiveQuery(async () => (listener.table(table)(), ++runs));
    void (async () => {
      for await (const s of liveStream(() => q(), { signal: stopBarrier.signal })) void s;
    })();
    await until(() => runs >= 2, "LISTEN"); // active: the reader ran again
    await delivered();
  };
  if (!listened.has(channel)) listened.set(channel, start());
  return listened.get(channel)!;
}

/** Counts the runs of a query over the rows of one value. */
async function reader(by: ColumnRef, value: string | number | bigint | boolean, table: Table = messages) {
  await listen(table);
  const ctrl = new AbortController();
  let runs = 0;
  const q = createLiveQuery(async () => (listener.table(table, { by, value })(), ++runs));
  const done = (async () => {
    for await (const s of liveStream(() => q(), { signal: ctrl.signal })) void s;
  })();
  await until(() => runs >= 1, "the first run");
  await delivered();
  const start = runs;
  return {
    /** Runs since the last call. */
    async runs() {
      await delivered();
      const n = runs - start - this.seen;
      this.seen += n;
      return n;
    },
    seen: 0,
    stop: () => (ctrl.abort(), done),
  };
}
type Reader = Awaited<ReturnType<typeof reader>>;
const counts = (...readers: Reader[]) => Promise.all(readers.map((r) => r.runs()));

describe("listener.table(table, { by, value })", () => {
  it("re-runs the readers of the values touched, only them", async () => {
    const ann = await reader(messages.ownerId, "ann");
    const bob = await reader("owner_id", "bob");
    const room = await reader("room", 7);

    await query("INSERT INTO messages (owner_id, room) VALUES ('ann', 1)");
    expect(await counts(ann, bob, room)).toEqual([1, 0, 0]);
    await query("INSERT INTO messages (owner_id, room) VALUES ('bob', 7), ('bob', 7), ('cat', 7)");
    expect(await counts(ann, bob, room)).toEqual([0, 1, 1]);
    await query("UPDATE messages SET body = 'x' WHERE owner_id = 'ann'");
    expect(await counts(ann, bob, room)).toEqual([1, 0, 0]);
    await query("UPDATE messages SET owner_id = 'bob' WHERE owner_id = 'ann'"); // the old value and the new one
    expect(await counts(ann, bob, room)).toEqual([1, 1, 0]);
    await query("DELETE FROM messages WHERE owner_id = 'cat'");
    expect(await counts(ann, bob, room)).toEqual([0, 0, 1]);
    await query("UPDATE messages SET body = 'y' WHERE owner_id = 'nobody'"); // no row
    expect(await counts(ann, bob, room)).toEqual([0, 0, 0]);
    await query("INSERT INTO messages (id, owner_id) SELECT id, 'ann' FROM messages LIMIT 1 ON CONFLICT (id) DO UPDATE SET owner_id = 'ann'");
    expect(await counts(ann, bob, room)).toEqual([1, 1, 1]);
    await query("INSERT INTO messages (body) VALUES ('nobody''s')"); // NULL: nobody follows it
    expect(await counts(ann, bob, room)).toEqual([0, 0, 0]);
    await query("TRUNCATE messages");
    expect(await counts(ann, bob, room)).toEqual([1, 1, 1]);
    await Promise.all([ann.stop(), bob.stop(), room.stop()]);
  });

  it("tells everyone, once, of a write of many rows, and nobody of a rollback", async () => {
    await ears.query(`LISTEN "messages_changes"`);
    const room = await reader("room", 2);
    const other = await reader("room", 5000);
    await query("BEGIN; INSERT INTO messages (room) VALUES (2); ROLLBACK");
    expect(await counts(room, other)).toEqual([0, 0]);
    await query("INSERT INTO messages (room) SELECT i FROM generate_series(1, 100) i");
    expect(await counts(room, other)).toEqual([1, 0]);
    heard.length = 0;
    await query("INSERT INTO messages (room) SELECT i FROM generate_series(1, 101) i");
    expect(await counts(room, other)).toEqual([1, 1]);
    expect(heard).toEqual(["messages_changes "]);
    await ears.query("UNLISTEN *");
    await Promise.all([room.stop(), other.stop()]);
  });

  it("few rows with too many values for a notification", async () => {
    const columns = Array.from({ length: 30 }, (_, i) => `c${i}`);
    await query(`CREATE TABLE wide (${columns.map((c) => `${c} int`).join(", ")})`);
    await query(notifyTriggerSql("wide"));
    const mine = await reader("c3", 1, "wide");
    await query(`INSERT INTO wide SELECT ${columns.map((_, i) => `g * 100 + ${i}`).join(", ")} FROM generate_series(1, 90) g`);
    expect(await mine.runs()).toBe(1);
    await mine.stop();
  });

  it("types whose text could differ", async () => {
    const uuid = "0b1f7c9e-6d6a-4c2f-9f43-5d1f0a2b3c4d";
    const rows = [
      ["big", "bigint", 9007199254740993n],
      ["price", "numeric(10,2)", "1.50"],
      ["ok", "boolean", false],
      ["id", "uuid", uuid],
      ["code", "char(5)", "ab"],
      ["ratio", "double precision", 0.1],
      ["day", "date", "2026-01-31"],
      ["at", "timestamp", "2026-01-31 10:00:00"],
      ["r", "text", "x"],
    ] as const;
    await query(`CREATE TABLE typed (${rows.map(([c, type]) => `${c} ${type}`).join(", ")})`);
    await query(notifyTriggerSql("typed"));
    const readers = await Promise.all(rows.map(([c, , value]) => reader(c, value, "typed")));
    const missed: string[] = [];
    for (const [i, [c, , value]] of rows.entries()) {
      await query(`INSERT INTO typed (${c}) VALUES ($1)`, [value]);
      const got = await counts(...readers);
      if (got.some((n, j) => n !== (i === j ? 1 : 0))) missed.push(c);
    }
    expect(missed).toEqual([]);
    // Written differently by JavaScript and PostgreSQL: its readers run at each write.
    const huge = await reader("ratio", 1e21, "typed");
    await query("INSERT INTO typed (ratio) VALUES (1e21)");
    expect(await huge.runs()).toBe(1);
    await huge.stop();
    await Promise.all(readers.map((r) => r.stop()));
  });

  it("follows a column renamed or added later, without another migration", async () => {
    await query("CREATE TABLE moving (room int)");
    await query(notifyTriggerSql("moving"));
    await query("ALTER TABLE moving RENAME room TO room_id; ALTER TABLE moving ADD team text");
    const room = await reader("room_id", 1, "moving");
    const team = await reader("team", "red", "moving");
    await query("INSERT INTO moving VALUES (1, 'blue')");
    expect(await counts(room, team)).toEqual([1, 0]);
    await query("INSERT INTO moving VALUES (2, 'red')");
    expect(await counts(room, team)).toEqual([0, 1]);
    await Promise.all([room.stop(), team.stop()]);
  });

  it("tells apart the tables of two schemas", async () => {
    const chat = pgSchema("chat").table("messages", { ownerId: text("owner_id") });
    await query("CREATE SCHEMA chat; CREATE TABLE chat.messages (owner_id text)");
    await query(notifyTriggerSql(chat));
    const here = await reader("owner_id", "ann");
    const there = await reader(chat.ownerId, "ann", chat);
    await query("INSERT INTO chat.messages VALUES ('ann')");
    expect(await counts(here, there)).toEqual([0, 1]);
    await query("INSERT INTO messages (owner_id) VALUES ('ann')");
    expect(await counts(here, there)).toEqual([1, 0]);
    await Promise.all([here.stop(), there.stop()]);
  });

  it("replaces the triggers of 0.7, and leaves the others", async () => {
    const long = "c".repeat(60);
    await query(`CREATE TABLE legacy (owner_id text, ${long} text)`);
    await query(readFileSync(new URL("./fixtures/triggers-0.7.sql", import.meta.url), "utf8"));
    await query(`CREATE FUNCTION mine() RETURNS trigger AS $$ BEGIN RETURN NULL; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER mine AFTER INSERT ON legacy FOR EACH STATEMENT EXECUTE FUNCTION mine()`);
    const triggers = async () =>
      (await query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'legacy'::regclass ORDER BY 1")).rows.map((r) => r.tgname);
    expect(await triggers()).toHaveLength(10); // one for the table, four for each column, and ours
    for (let i = 0; i < 2; i++) {
      await query(notifyTriggerSql("legacy"));
      expect(await triggers()).toEqual(["legacy_changes_delete", "legacy_changes_insert", "legacy_changes_truncate", "legacy_changes_update", "mine"]);
    }
    const left = await query("SELECT proname FROM pg_proc WHERE proname LIKE 'legacy%' OR proname LIKE 'reactivly:%'");
    expect(left.rows.map((r) => r.proname)).toEqual(["legacy_changes_notify"]);
    const ann = await reader("owner_id", "ann", "legacy");
    await query("INSERT INTO legacy VALUES ('ann'), ('bob')");
    expect(await ann.runs()).toBe(1);
    await ann.stop();
  });

  it.each([
    `it's "quoted"; DROP TABLE messages --`,
    "",
    "é".repeat(20), // 2 bytes each
    "é".repeat(19) + "a", // 63 bytes at most
    "long ".repeat(50),
    "$reactivly$ \\ %",
  ])("any text value: %j", async (value) => {
    const mine = await reader("owner_id", value);
    const other = await reader("owner_id", `${value}2`);
    await query("INSERT INTO messages (owner_id) VALUES ($1)", [value]);
    // Beyond 200 characters, values are not told apart.
    expect(await counts(mine, other)).toEqual([1, value.length > 200 ? 1 : 0]);
    await Promise.all([mine.stop(), other.stop()]);
  });

  it("names that need quotes, or longer than PostgreSQL allows", async () => {
    const table = `The "big" ${"table_".repeat(8)}`; // 58 bytes: `<table>_changes` is too long already
    const id = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const columns = ["prefix", "value", `Owner's "id" $1`, `${"c".repeat(60)}_1`, `${"c".repeat(60)}_2`];
    await query(`CREATE TABLE ${id(table)} (${columns.map((c) => `${id(c)} uuid`).join(", ")})`);
    await query(notifyTriggerSql(table));
    await query(notifyTriggerSql(table)); // its names are hashed: again
    const uuid = "0b1f7c9e-6d6a-4c2f-9f43-5d1f0a2b3c4d";
    const readers = await Promise.all(columns.map((c) => reader(c, uuid, table)));
    for (const [i, c] of columns.entries()) {
      await query(`INSERT INTO ${id(table)} (${id(c)}) VALUES ($1)`, [uuid]);
      expect(await counts(...readers)).toEqual(columns.map((_, j) => (j === i ? 1 : 0)));
    }
    await query(`TRUNCATE ${id(table)}`);
    expect(await counts(...readers)).toEqual(columns.map(() => 1));
    await Promise.all(readers.map((r) => r.stop()));
  });

  it("names holding the separators, or the quotes of the function", async () => {
    const id = (name: string) => `"${name}"`;
    const pairs = [["a", "b_changes:c"], ["a_changes:b", "c"], ["a", "owner$reactivly$id"], ["a", "x=1"], ["a", "x"]] as const;
    await query(`CREATE TABLE "a" ("b_changes:c" text, "owner$reactivly$id" text, "x=1" text, "x" text); CREATE TABLE "a_changes:b" ("c" text)`);
    for (const table of ["a", "a_changes:b"]) await query(notifyTriggerSql(table));
    // `x=1` holding "v", and `x` holding "1=v", are two values.
    const values = ["v", "v", "v", "v", "1=v"];
    const readers = await Promise.all(pairs.map(([table, by], i) => reader(by, values[i]!, table)));
    for (const [i, [table, by]] of pairs.entries()) {
      await query(`INSERT INTO ${id(table)} (${id(by)}) VALUES ($1)`, [values[i]]);
      expect(await counts(...readers)).toEqual(pairs.map((_, j) => (j === i ? 1 : 0)));
    }
    await Promise.all(readers.map((r) => r.stop()));
  });

  it("the null of a JSON column", async () => {
    await query("CREATE TABLE settings (payload jsonb)");
    await query(notifyTriggerSql("settings"));
    const nulls = await reader("payload", "null", "settings");
    const other = await reader("payload", "1", "settings");
    await query("INSERT INTO settings VALUES ('null')");
    expect(await counts(nulls, other)).toEqual([1, 0]);
    await query("UPDATE settings SET payload = '2'");
    expect(await counts(nulls, other)).toEqual([1, 0]);
    await query("INSERT INTO settings VALUES ('null')");
    await counts(nulls, other);
    await query("DELETE FROM settings WHERE payload = 'null'");
    expect(await counts(nulls, other)).toEqual([1, 0]);
    await Promise.all([nulls.stop(), other.stop()]);
  });

  it("can be created on a foreign table, whose rows a trigger cannot read", async () => {
    await query("CREATE FOREIGN DATA WRAPPER nothing");
    await query("CREATE SERVER elsewhere FOREIGN DATA WRAPPER nothing");
    await query("CREATE FOREIGN TABLE remote (id int) SERVER elsewhere");
    for (let i = 0; i < 2; i++) await query(notifyTriggerSql("remote"));
    const { rows } = await query("SELECT tgname FROM pg_trigger WHERE tgrelid = 'remote'::regclass ORDER BY 1");
    expect(rows.map((r) => (r as { tgname: string }).tgname)).toEqual(
      ["delete", "insert", "truncate", "update"].map((operation) => `remote_changes_${operation}`)
    );
  });

  it("tells every write of a foreign table, even next to tables named as the rows of a trigger", async () => {
    const { hostname, port, pathname, username, password } = new URL(server.connectionString);
    const text = (value: string) => `'${decodeURIComponent(value).replaceAll("'", "''")}'`;
    await query("CREATE TABLE stored (id int); CREATE EXTENSION postgres_fdw");
    await query(`CREATE SERVER itself FOREIGN DATA WRAPPER postgres_fdw
      OPTIONS (host ${text(hostname)}, port ${text(port)}, dbname ${text(pathname.slice(1))})`);
    await query(`CREATE USER MAPPING FOR CURRENT_USER SERVER itself OPTIONS (user ${text(username)}, password ${text(password)})`);
    await query("CREATE FOREIGN TABLE away (id int) SERVER itself OPTIONS (table_name 'stored')");
    await query(notifyTriggerSql("away"));
    await query("CREATE TABLE reactivly_new (id int); CREATE TABLE reactivly_old (id int)");
    try {
      const one = await reader("id", 1, "away");
      for (const write of ["INSERT INTO away VALUES (1)", "UPDATE away SET id = 2", "DELETE FROM away"]) {
        await query(write);
        expect([write, ...(await counts(one))]).toEqual([write, 1]);
      }
      await one.stop();
    } finally {
      await query("DROP TABLE reactivly_new, reactivly_old");
    }
  });

  it("refuses values and columns it cannot follow", () => {
    expect(() => listener.table(messages, { by: "owner_id", value: undefined as never })).toThrow(TypeError);
    expect(() => listener.table(messages, { by: "owner_id", value: "a\0b" })).toThrow(/null character/);
    expect(() => listener.table(messages, { by: undefined as never, value: 1 })).toThrow(/column/);
    expect(() => listener.table(messages, { by: "", value: 1 })).toThrow(/column/);
  });

  it("in a live query per user, moving from one to another", async () => {
    const db = drizzle(server.db);
    const inbox = createLiveQuery(async (user: string) => {
      const table = listener.table(messages, { by: messages.ownerId, value: user })();
      return (await db.select().from(table).where(eq(table.ownerId, user))).map((m) => m.body);
    });
    const [user, setUser] = createSignal("ann");
    const ctrl = new AbortController();
    let last: LiveState<(string | null)[]> | undefined;
    const done = (async () => {
      for await (const s of liveStream(() => inbox(user()), { signal: ctrl.signal })) last = s;
    })();
    const shows = (...bodies: string[]) =>
      until(() => last?.status === "ready" && JSON.stringify(last.value) === JSON.stringify(bodies), bodies.join());
    await shows();
    await db.insert(messages).values({ ownerId: "ann", body: "hi" });
    await shows("hi");
    setUser("bob");
    await shows();
    await db.insert(messages).values({ ownerId: "bob", body: "yo" });
    await shows("yo");
    ctrl.abort();
    await done;
  });
});
