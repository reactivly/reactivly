// The triggers a listener finds missing, against a real PostgreSQL.
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLiveQuery, liveStream, type LiveState } from "../src/index.js";
import { createPgListener, notifyTriggerSql, type PgListener, type PgListenerConfig } from "../src/pg/index.js";
import { startPostgres } from "./helpers/postgres.js";
import { settle, tick, until } from "./helpers/time.js";

let server: Awaited<ReturnType<typeof startPostgres>>;
const query = (sql: string) => server.db.query(sql);
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  server = await startPostgres();
}, 60_000);
afterAll(() => server?.stop(), 30_000);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function listen(options: { install?: boolean; user?: string } & Pick<PgListenerConfig, "heartbeat"> = {}) {
  const { user, ...config } = options;
  const url = new URL(server.connectionString);
  if (user) url.username = user;
  const listener = createPgListener({ connectionString: url.href, batch: 0, reconnect: { minDelay: 20, maxDelay: 100 }, ...config });
  cleanups.push(() => listener.close());
  return listener;
}

/** Follows the number of rows of a table. */
function count(listener: PgListener, table: string) {
  const ctrl = new AbortController();
  const states: LiveState<number>[] = [];
  let runs = 0;
  const q = createLiveQuery(async () => {
    listener.table(table)();
    runs++;
    return Number((await query(`SELECT count(*) FROM ${table}`)).rows[0].count);
  });
  const done = (async () => {
    for await (const s of liveStream(() => q(), { signal: ctrl.signal })) states.push(s);
  })();
  const stop = () => (ctrl.abort(), done);
  cleanups.push(stop);
  const last = () => states.at(-1);
  return {
    last,
    stop,
    runs: () => runs,
    shows: (n: number) =>
      until(() => {
        const s = last();
        return s?.status === "ready" && s.value === n;
      }, `${n} rows of ${table}`),
    fails: () => until(() => last()?.status === "error", `an error on ${table}`),
  };
}

/** Keeps a raw channel read. */
async function hear(listener: PgListener, channel: string) {
  const ctrl = new AbortController();
  const states: LiveState<number>[] = [];
  const done = (async () => {
    for await (const s of liveStream(listener.channel(channel), { signal: ctrl.signal })) states.push(s);
  })();
  cleanups.push(() => (ctrl.abort(), done));
  await until(() => states.length >= 2, "the LISTEN"); // the first read, then the one once it is active
  return states;
}

/** The triggers of a table. A replaced trigger keeps its oid: `xmin` tells it was written again. */
const triggers = async (table: string) =>
  (await query(`SELECT tgname, xmin::text FROM pg_trigger WHERE tgrelid = '${table}'::regclass ORDER BY tgname`)).rows;
/** The SQL of a later version of reactivly. */
const newer = (table: string) => notifyTriggerSql(table).replace(/(trigger, version )\d+/, "$1999");
const source = async (table: string): Promise<string> =>
  (await query(`SELECT prosrc FROM pg_proc WHERE proname = '${table}_changes_notify'`)).rows[0].prosrc;

describe("a table without its triggers", () => {
  it("is an error, until the migration runs; the other tables work", async () => {
    await query("CREATE TABLE bare (id int); CREATE TABLE told (id int);" + notifyTriggerSql("told"));
    const listener = listen();
    const told = count(listener, "told");
    const bare = count(listener, "bare");
    await told.shows(0);
    await bare.fails();
    await settle(300); // several attempts
    expect(bare.last()?.status).toBe("error");
    const runs = told.runs();
    await settle(300);
    expect(told.runs()).toBe(runs); // looking again at a table does not run the readers of another
    await query("INSERT INTO told VALUES (1)");
    await told.shows(1);
    expect(await triggers("bare")).toEqual([]);

    await query("INSERT INTO bare VALUES (1)");
    await query(notifyTriggerSql("bare"));
    await bare.shows(1);
    await query("INSERT INTO bare VALUES (2)");
    await bare.shows(2);
  });

  it("does not keep the others from recovering after a lost connection, and stays an error", async () => {
    await query("CREATE TABLE bare2 (id int); CREATE TABLE told2 (id int);" + notifyTriggerSql("told2"));
    const listener = listen();
    const told = count(listener, "told2");
    const bare = count(listener, "bare2");
    await told.shows(0);
    await bare.fails();
    await settle(100);
    await query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_trigger%' AND pid <> pg_backend_pid()`);
    await query("INSERT INTO told2 VALUES (1)");
    await told.shows(1);
    await settle(100);
    expect(bare.last()?.status).toBe("error");
    await query("INSERT INTO told2 VALUES (2)");
    await told.shows(2);
  });

  it("is an error when one is missing, or disabled", async () => {
    await query("CREATE TABLE partly (id int);" + notifyTriggerSql("partly"));
    await query("ALTER TABLE partly DISABLE TRIGGER partly_changes_update");
    const partly = count(listen(), "partly");
    await partly.fails();
    await query("INSERT INTO partly VALUES (1)"); // told, but the next update would not be
    await settle(100);
    expect(partly.last()?.status).toBe("error");
    await query("ALTER TABLE partly ENABLE TRIGGER partly_changes_update");
    await partly.shows(1);
  });

  it("is an error for its readers only, when its channel is already read by name", async () => {
    await query("CREATE TABLE named (id int)");
    const listener = listen();
    const raw = await hear(listener, "named_changes");
    const named = count(listener, "named");
    await named.fails();
    await settle(100);
    expect(raw.every((s) => s.status === "ready")).toBe(true);
    await query(notifyTriggerSql("named"));
    await named.shows(0);
    await query("INSERT INTO named VALUES (1)");
    await named.shows(1);
  });
});

describe("install: true", () => {
  it("creates the triggers at the first reader, once, and leaves them", async () => {
    await query(`CREATE SCHEMA chat; CREATE TABLE chat.rooms (id int)`);
    const listener = listen({ install: true });
    await settle(50);
    expect(await triggers("chat.rooms")).toEqual([]); // nobody reads it
    const rooms = count(listener, "chat.rooms");
    await rooms.shows(0);
    await until(() => rooms.runs() >= 2, "the run once it is followed");
    const installed = await triggers("chat.rooms");
    expect(installed).toHaveLength(4);
    await query("INSERT INTO chat.rooms VALUES (1)");
    await rooms.shows(1);
    await rooms.stop();

    const again = count(listen({ install: true }), "chat.rooms");
    await until(() => again.runs() >= 2, "the run once it is followed");
    expect(await triggers("chat.rooms")).toEqual(installed); // left as they were
  });

  it("works for servers starting together", async () => {
    await query("CREATE TABLE crowd (id int)");
    const readers = Array.from({ length: 5 }, () => count(listen({ install: true }), "crowd"));
    await Promise.all(readers.map((r) => until(() => r.runs() >= 2, "every server")));
    expect(await triggers("crowd")).toHaveLength(4);
    await query("INSERT INTO crowd VALUES (1)");
    await Promise.all(readers.map((r) => r.shows(1)));
  });

  it("replaces the triggers of an older version, not of a newer one", async () => {
    for (const [table, version, kept] of [["older", "0", false], ["newer", "999", true]] as const) {
      await query(`CREATE TABLE ${table} (id int);` + notifyTriggerSql(table).replace(/(trigger, version )\d+/, `$1${version}`));
      const before = await source(table);
      expect(before).toContain(`version ${version}\n`);
      const reader = count(listen({ install: true }), table);
      await until(() => reader.runs() >= 2, "the run once it is followed");
      expect((await source(table)) === before).toBe(kept);
      await query(`INSERT INTO ${table} VALUES (1)`);
      await reader.shows(1);
    }
  });

  it("creates the triggers of a table whose channel is already read by name", async () => {
    await query("CREATE TABLE named2 (id int)");
    const listener = listen({ install: true });
    await hear(listener, "named2_changes");
    const named = count(listener, "named2");
    await until(() => named.runs() >= 2, "the run once it is followed");
    expect(await triggers("named2")).toHaveLength(4);
  });

  it("does not repair the triggers of a newer version with its own", async () => {
    await query("CREATE TABLE ahead (id int);" + newer("ahead") + "ALTER TABLE ahead DISABLE TRIGGER ahead_changes_update");
    const before = await triggers("ahead");
    const ahead = count(listen({ install: true }), "ahead");
    await ahead.fails();
    await settle(100);
    expect(await source("ahead")).toContain("version 999\n");
    expect((await triggers("ahead"))).toEqual(before);
    await query("ALTER TABLE ahead ENABLE TRIGGER ahead_changes_update");
    await ahead.shows(0);
  });

  it("leaves the triggers a newer server installed while it was waiting", async () => {
    await query("CREATE TABLE raced (id int)");
    const other = new pg.Client({ connectionString: server.connectionString });
    await other.connect();
    cleanups.push(() => other.end());
    await other.query("BEGIN; SELECT pg_advisory_xact_lock(hashtext('reactivly'), hashtext('raced_changes'))");
    const raced = count(listen({ install: true }), "raced");
    const waiting = async () => (await query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows.length > 0;
    while (!(await waiting())) await tick(5);
    await other.query(newer("raced") + "COMMIT");
    await until(() => raced.runs() >= 2, "the run once it is followed");
    expect(await source("raced")).toContain("version 999\n");
  });

  it("gives up on a busy table so that writes go on, and tries again", async () => {
    await query("CREATE TABLE busy (id int)");
    const writer = new pg.Client({ connectionString: server.connectionString });
    await writer.connect();
    cleanups.push(() => writer.end());
    await writer.query("BEGIN; INSERT INTO busy VALUES (1)");
    const listener = listen({ install: true, heartbeat: { interval: 30_000, timeout: 400 } }); // 100 ms for a lock
    const busy = count(listener, "busy");
    await busy.fails();
    await query("INSERT INTO busy VALUES (2)"); // while the first writer still holds the table
    expect(await triggers("busy")).toEqual([]);
    expect(listener.stats().reconnects).toBe(0); // the connection itself is fine
    await writer.query("COMMIT");
    await busy.shows(2);
    await query("INSERT INTO busy VALUES (3)");
    await busy.shows(3);
  });

  it("many busy tables do not pass for a lost connection", async () => {
    const tables = Array.from({ length: 8 }, (_, i) => `jam${i}`);
    await query(tables.map((t) => `CREATE TABLE ${t} (id int);`).join(""));
    const writer = new pg.Client({ connectionString: server.connectionString });
    await writer.connect();
    cleanups.push(() => writer.end());
    await writer.query("BEGIN;" + tables.map((t) => `INSERT INTO ${t} VALUES (1);`).join(""));
    const listener = listen({ install: true, heartbeat: { interval: 30_000, timeout: 400 } }); // 100 ms for a lock
    const raw = await hear(listener, "calm");
    const readers = tables.map((t) => count(listener, t));
    await Promise.all(readers.map((r) => r.fails()));
    await writer.query("COMMIT");
    await Promise.all(readers.map((r) => r.shows(1)));
    expect(raw.every((s) => s.status === "ready")).toBe(true);
  });

  it("repairs the triggers without replacing the function of another role", async () => {
    await query("CREATE ROLE repairer LOGIN PASSWORD 'postgres'; CREATE TABLE owned (id int);" + notifyTriggerSql("owned"));
    await query("GRANT SELECT, TRIGGER ON owned TO repairer; DROP TRIGGER owned_changes_update ON owned");
    const owned = count(listen({ install: true, user: "repairer" }), "owned");
    await until(() => owned.runs() >= 2, "the run once it is followed");
    expect(await triggers("owned")).toHaveLength(4);
    await owned.stop();

    for (const op of ["insert", "update", "delete", "truncate"]) await query(`DROP TRIGGER owned_changes_${op} ON owned`);
    const again = count(listen({ install: true, user: "repairer" }), "owned");
    await until(() => again.runs() >= 2, "the run once it is followed");
    await query("INSERT INTO owned VALUES (1)");
    await again.shows(1);
  });

  it("says so when the role may not, and works once it may", async () => {
    await query("CREATE ROLE app LOGIN PASSWORD 'postgres'; CREATE TABLE guarded (id int)");
    const guarded = count(listen({ install: true, user: "app" }), "guarded");
    await guarded.fails();
    expect(await triggers("guarded")).toEqual([]);
    await query("GRANT TRIGGER ON guarded TO app; GRANT CREATE ON SCHEMA public TO app");
    await guarded.shows(0);
    expect(await triggers("guarded")).toHaveLength(4);
  });

  it("is an error for a table that does not exist yet", async () => {
    const listener = listen({ install: true });
    const later = count(listener, "later");
    await later.fails();
    await query("CREATE TABLE later (id int)");
    await later.shows(0);
    expect(await triggers("later")).toHaveLength(4);
  });
});
