// The names of Kysely are those of the listener. Against a real PostgreSQL.
import { pgSchema, text } from "drizzle-orm/pg-core";
import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createLiveQuery, liveStream } from "../src/index.js";
import { createPgListener, notifyTriggerSql, type PgListener } from "../src/pg/index.js";
import { startPostgres } from "./helpers/postgres.js";
import { until } from "./helpers/time.js";

interface Database {
  messages: { owner_id: string; body: string };
  "chat.posts": { title: string };
}

let server: Awaited<ReturnType<typeof startPostgres>>;
let pool: pg.Pool;
let db: Kysely<Database>;
let listener: PgListener;
const stop = new AbortController();

beforeAll(async () => {
  server = await startPostgres();
  pool = new pg.Pool({ connectionString: server.connectionString });
  db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  listener = createPgListener({ connectionString: server.connectionString });
  await pool.query("CREATE TABLE messages (owner_id text, body text); CREATE SCHEMA chat; CREATE TABLE chat.posts (title text)");
  await pool.query(notifyTriggerSql("messages"));
  await pool.query(notifyTriggerSql("chat.posts"));
  // Both channels are heard from now on: the next readers run once, then at each write.
  for (const table of ["messages", "chat.posts"]) {
    const heard = follow(() => listener.table(table)());
    await until(() => heard.runs() >= 2, "LISTEN");
  }
}, 60_000);
afterAll(async () => {
  stop.abort();
  await listener?.close();
  await pool?.end();
  await server?.stop();
}, 30_000);

/** Reads until the end of the tests. */
function follow<T>(read: () => T | Promise<T>) {
  let runs = 0;
  let last: unknown;
  const query = createLiveQuery(async () => (runs++, await read()));
  void (async () => {
    for await (const s of liveStream(() => query(), { signal: stop.signal })) if (s.status === "ready") last = s.value;
  })();
  return { runs: () => runs, shows: (value: unknown) => until(() => JSON.stringify(last) === JSON.stringify(value), JSON.stringify(value)) };
}

it("re-runs the queries of the values touched, with typed rows", async () => {
  const inbox = (user: string) =>
    follow(async () => {
      const table = listener.table("messages", { by: "owner_id", value: user })();
      const rows = await db.selectFrom(table).select("body").where("owner_id", "=", user).execute();
      return rows.map((row) => row.body.toUpperCase());
    });
  const ann = inbox("ann");
  const bob = inbox("bob");
  await Promise.all([ann.shows([]), bob.shows([])]);
  await db.insertInto("messages").values({ owner_id: "ann", body: "hi" }).execute();
  await ann.shows(["HI"]);
  expect([ann.runs(), bob.runs()]).toEqual([2, 1]);
});

it("follows a table of a schema, also named by Drizzle", async () => {
  const drizzlePosts = pgSchema("chat").table("posts", { title: text("title") });
  const titles = async () => (await db.selectFrom("chat.posts").select("title").execute()).map((row) => row.title);
  const named = follow(async () => (listener.table("chat.posts")(), await titles()));
  const one = follow(async () => (listener.table("chat.posts", { by: "title", value: "a" })(), await titles()));
  const drizzled = follow(async () => (listener.table(drizzlePosts)(), await titles()));
  for (const query of [named, one, drizzled]) await query.shows([]);
  await db.insertInto("chat.posts").values({ title: "a" }).execute();
  for (const query of [named, one, drizzled]) await query.shows(["a"]);
});

it("takes the names of the database, with the CamelCasePlugin", async () => {
  const camel = new Kysely<{ messages: { ownerId: string } }>({ dialect: new PostgresDialect({ pool }), plugins: [new CamelCasePlugin()] });
  const mine = follow(async () => {
    const table = listener.table("messages", { by: "owner_id", value: "cat" })();
    return (await camel.selectFrom(table).select("ownerId").where("ownerId", "=", "cat").execute()).length;
  });
  await mine.shows(0);
  await camel.insertInto("messages").values({ ownerId: "cat" }).execute();
  await mine.shows(1);
});

it("keeps the name of the table in the types", () => {
  const table: "messages" = listener.table("messages")();
  db.selectFrom(table).select("body");
  // @ts-expect-error not a column of messages
  void (() => db.selectFrom(table).select("title"));
  // @ts-expect-error not a table of the database
  void (() => db.selectFrom(listener.table("nope")()));
});
