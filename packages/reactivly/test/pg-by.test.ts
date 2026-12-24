// Targeted notifications, against a real PostgreSQL.
import { createSignal } from "@solidjs/signals";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, serial, text } from "drizzle-orm/pg-core";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLiveQuery, liveStream, type LiveState } from "../src/index.js";
import { createPgListener, notifyTriggerSql, type ColumnRef, type PgListener } from "../src/pg/index.js";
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
  await query(notifyTriggerSql(messages, { by: messages.ownerId }));
  await query(notifyTriggerSql(messages, { by: "room" }));
  await query(notifyTriggerSql(messages, { by: "room" })); // again: no error
  listener = createPgListener({ connectionString: server.connectionString });
  ears = new pg.Client({ connectionString: server.connectionString });
  await ears.connect();
  ears.on("notification", (m) => void heard.push(m.channel));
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

/** Counts the runs of a query over the rows of one value. */
async function reader(by: ColumnRef, value: string | number, table: Parameters<PgListener["table"]>[0] = messages) {
  const ctrl = new AbortController();
  let runs = 0;
  const q = createLiveQuery(async () => (listener.table(table, { by, value })(), ++runs));
  const done = (async () => {
    for await (const s of liveStream(() => q(), { signal: ctrl.signal })) void s;
  })();
  await until(() => runs >= 2, "LISTEN"); // active: the reader ran again
  await settle(50); // its second channel follows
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

describe("notifyTriggerSql(table, { by })", () => {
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

  it("notifies once per value for a bulk write, and nothing on a rollback", async () => {
    await ears.query(`LISTEN "messages_changes:room=1"; LISTEN "messages_changes:room=2"`);
    const room = await reader("room", 2);
    await query("BEGIN; INSERT INTO messages (room) VALUES (2); ROLLBACK");
    expect(await room.runs()).toBe(0);
    heard.length = 0;
    await query("INSERT INTO messages (room) SELECT i % 1000 FROM generate_series(1, 20000) i");
    expect(await room.runs()).toBe(1);
    expect(heard.sort()).toEqual(["messages_changes:room=1", "messages_changes:room=2"]);
    await ears.query("UNLISTEN *");
    await room.stop();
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
    expect(await counts(mine, other)).toEqual([1, 0]);
    await Promise.all([mine.stop(), other.stop()]);
  });

  it("names that need quotes, or longer than PostgreSQL allows", async () => {
    const table = `The "big" ${"table_".repeat(8)}`; // 58 bytes: `<table>_changes` is too long already
    const id = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const columns = ["prefix", "value", `Owner's "id" $1`, `${"c".repeat(60)}_1`, `${"c".repeat(60)}_2`];
    await query(`CREATE TABLE ${id(table)} (${columns.map((c) => `${id(c)} uuid`).join(", ")})`);
    for (const by of columns) await query(notifyTriggerSql(table, { by }));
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
    for (const [table, by] of pairs) await query(notifyTriggerSql(table, { by }));
    // `x=1` holding "v", and `x` holding "1=v", are two values.
    const values = ["v", "v", "v", "v", "1=v"];
    const readers = await Promise.all(pairs.map(([table, by], i) => reader(by, values[i]!, table)));
    for (const [i, [table, by]] of pairs.entries()) {
      await query(`INSERT INTO ${id(table)} (${id(by)}) VALUES ($1)`, [values[i]]);
      expect(await counts(...readers)).toEqual(pairs.map((_, j) => (j === i ? 1 : 0)));
    }
    await Promise.all(readers.map((r) => r.stop()));
  });

  it("refuses values and columns it cannot follow", () => {
    expect(() => listener.table(messages, { by: "owner_id", value: undefined as never })).toThrow(TypeError);
    expect(() => listener.table(messages, { by: "owner_id", value: "a\0b" })).toThrow(/null character/);
    expect(() => listener.table(messages, { by: undefined as never, value: 1 })).toThrow(/column/);
    expect(() => notifyTriggerSql(messages, { by: "" })).toThrow(/column/);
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
