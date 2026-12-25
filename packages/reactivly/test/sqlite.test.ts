import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemo } from "@solidjs/signals";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
import { changesTriggerSql, createSqliteListener, type SqliteListenerMode } from "../src/sqlite/index.js";

const items = sqliteTable("items", { id: integer("id").primaryKey(), name: text("name") });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

let dir: string;
let path: string;
let app: DatabaseSync;
const open: DatabaseSync[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reactivly-sqlite-"));
  path = join(dir, "app.db");
  app = connect();
  app.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE other (id INTEGER PRIMARY KEY, v TEXT);`);
});
afterEach(() => {
  open.splice(0).forEach((db) => db.close());
  rmSync(dir, { recursive: true, force: true });
});

function connect() {
  const db = new DatabaseSync(path);
  open.push(db);
  return db;
}

/** A listener on its own connection, counting the queries it runs; `stats.broken` makes them fail. */
function listen(mode?: SqliteListenerMode, interval = 1000, debounce?: number) {
  const watcherDb = connect();
  const stats = { queries: 0, broken: false };
  const listener = createSqliteListener({
    path,
    mode,
    interval,
    debounce,
    query: (sql) => {
      stats.queries++;
      if (stats.broken) throw new Error("database is locked");
      return watcherDb.prepare(sql).all();
    },
  });
  return { listener, stats };
}

/** Observes a table: counts how many times a reader of it re-ran. */
function observe(listener: ReturnType<typeof listen>["listener"], table: Parameters<typeof listener.table>[0]) {
  const table$ = listener.table(table);
  let runs = 0;
  let initial = 0;
  const reader = createMemo(() => (table$(), ++runs), { lazy: true });
  const ctrl = new AbortController();
  const states: LiveState<number>[] = [];
  const done = (async () => {
    for await (const s of liveStream(reader, { signal: ctrl.signal })) states.push(s);
  })();
  return {
    states,
    /** Runs, the one made when the listener starts observing left out once `started()`. */
    runs: () => runs - initial,
    /** Waits until the listener observes the table: the reader re-runs then. */
    async started() {
      await until(() => runs === 2);
      initial = 1;
    },
    async stop() {
      ctrl.abort();
      await done;
      await sleep(20);
    },
  };
}

describe("changesTriggerSql", () => {
  it("creates the counter row and one trigger per operation, idempotently", () => {
    const sql = changesTriggerSql(items);
    expect(sql).toContain(`INSERT OR IGNORE INTO "_reactivly_changes" (tbl) VALUES ('items')`);
    for (const op of ["insert", "update", "delete"]) {
      expect(sql).toContain(`DROP TRIGGER IF EXISTS "_reactivly_changes_items_${op}"`);
    }
    app.exec(sql);
    app.exec(sql); // twice: no error
    app.prepare("INSERT INTO items (name) VALUES ('a')").run();
    app.prepare("UPDATE items SET name = 'b'").run();
    app.prepare("DELETE FROM items").run();
    expect(app.prepare(`SELECT version FROM _reactivly_changes WHERE tbl = 'items'`).get()).toEqual({ version: 3 });
  });

  it("quotes names", () => {
    expect(changesTriggerSql(`we"ird`)).toContain(`ON "we""ird"`);
    expect(changesTriggerSql(`it's`)).toContain(`VALUES ('it''s')`);
  });
});

describe("createSqliteListener, failures", () => {
  for (const mode of ["triggers", "data_version"] as const)
    it(`${mode}: a failed check reaches the readers, the next successful one re-runs them`, async () => {
      if (mode === "triggers") app.exec(changesTriggerSql(items));
      const { listener, stats } = listen(mode, 50);
      const reader = observe(listener, items);
      await reader.started();
      await sleep(100);

      stats.broken = true;
      await until(() => reader.states.some((s) => s.status === "error"));
      app.exec("INSERT INTO items (name) VALUES ('while down')");
      await sleep(100);
      stats.broken = false;
      await until(() => reader.states.at(-1)?.status === "ready");
      const runs = reader.runs();
      expect(runs).toBe(2);

      app.exec("INSERT INTO items (name) VALUES ('after')"); // the baselines were renewed
      await until(() => reader.runs() === runs + 1);
      await sleep(150);
      expect(reader.runs()).toBe(runs + 1);
      await reader.stop();
      listener.close();
    });

  it("polls again for a reader that comes after the last one left", async () => {
    app.exec(changesTriggerSql(items));
    const { listener, stats } = listen("triggers", 50);
    const first = observe(listener, items);
    await first.started();
    await first.stop();
    const second = observe(listener, items);
    await second.started();
    await sleep(100);
    const before = stats.queries;
    // No write, no file event: only the polling queries.
    await expect.poll(() => stats.queries, { timeout: 3000 }).toBeGreaterThan(before + 2);
    await second.stop();
    listener.close();
  });

  it("a failing first read is retried by the polling", async () => {
    app.exec(changesTriggerSql(items));
    const { listener, stats } = listen("triggers", 50);
    stats.broken = true;
    const reader = observe(listener, items);
    await until(() => reader.states.some((s) => s.status === "error"));
    stats.broken = false;
    await until(() => reader.states.at(-1)?.status === "ready");
    app.exec("INSERT INTO items (name) VALUES ('a')");
    const runs = reader.runs();
    await until(() => reader.runs() === runs + 1);
    await reader.stop();
    listener.close();
  });

  it("a first read that fails after its readers left does not re-run the next ones", async () => {
    app.exec(changesTriggerSql(items));
    let failLate: ((error: Error) => void) | undefined;
    const query = async (sql: string): Promise<unknown[]> => {
      if (!failLate) await new Promise((_, reject) => (failLate = reject)); // the first query only
      return app.prepare(sql).all();
    };
    const listener = createSqliteListener({ path, query, interval: 50 });
    const first = observe(listener, items);
    await until(() => failLate !== undefined);
    await first.stop();

    const second = observe(listener, items);
    await second.started();
    await sleep(100);
    const runs = second.runs();
    failLate!(new Error("late"));
    await sleep(200);
    expect(second.runs()).toBe(runs);
    await second.stop();
    listener.close();
  });
});

describe("createSqliteListener, triggers mode", () => {
  beforeEach(() => {
    app.exec(changesTriggerSql(items));
    app.exec(changesTriggerSql("other"));
  });

  it("re-runs the readers of a table after a commit to it, from any connection", async () => {
    const { listener } = listen();
    const reader = observe(listener, items);
    await reader.started();
    await sleep(50);

    app.prepare("INSERT INTO items (name) VALUES ('from the app')").run();
    await until(() => reader.runs() === 2);

    connect().prepare("INSERT INTO items (name) VALUES ('from another connection')").run();
    await until(() => reader.runs() === 3);

    app.prepare("INSERT INTO other (v) VALUES ('x')").run();
    await sleep(200);
    expect(reader.runs()).toBe(3); // another table: not re-run

    await reader.stop();
    listener.close();
  });

  it("groups a burst of commits, and waits for the commit", async () => {
    const { listener } = listen();
    const reader = observe(listener, items);
    await reader.started();
    await sleep(50);

    app.exec("BEGIN");
    for (let i = 0; i < 50; i++) app.prepare("INSERT INTO items (name) VALUES (?)").run(`row ${i}`);
    await sleep(200);
    expect(reader.runs()).toBe(1); // not committed yet
    app.exec("COMMIT");
    await until(() => reader.runs() === 2);
    for (let i = 0; i < 20; i++) app.prepare("INSERT INTO items (name) VALUES (?)").run(`burst ${i}`);
    await sleep(300);
    expect(reader.runs()).toBeGreaterThan(2);
    expect(reader.runs()).toBeLessThan(10); // 20 commits, far fewer re-runs

    await reader.stop();
    listener.close();
  });

  it("only watches while read, and resumes after", async () => {
    const { listener, stats } = listen(undefined, 50);
    await sleep(200);
    expect(stats.queries).toBe(0); // nobody reads: no query, no polling

    const first = observe(listener, items);
    await first.started();
    await sleep(100);
    expect(stats.queries).toBeGreaterThan(0);
    await first.stop();

    const after = stats.queries;
    await sleep(200);
    expect(stats.queries).toBe(after); // stopped: polling off

    const second = observe(listener, items);
    await second.started();
    await sleep(50);
    app.prepare("INSERT INTO items (name) VALUES ('again')").run();
    await until(() => second.runs() === 2);
    await second.stop();
    listener.close();
  });

  it("reports a table without triggers", async () => {
    app.exec("CREATE TABLE bare (id INTEGER PRIMARY KEY)");
    const { listener } = listen();
    const reader = observe(listener, "bare");
    await until(() => reader.states.some((s) => s.status === "error"));
    expect(reader.states.at(-1)).toMatchObject({
      status: "error",
      error: { message: expect.stringContaining(`changesTriggerSql("bare")`) },
    });
    await reader.stop();
    listener.close();
  });
});

describe("createSqliteListener, data_version mode", () => {
  it("needs no trigger, and re-runs every watched table on any commit", async () => {
    const { listener } = listen("data_version");
    const reader = observe(listener, items);
    await reader.started();
    await sleep(50);

    app.prepare("INSERT INTO items (name) VALUES ('a')").run();
    await until(() => reader.runs() === 2);
    app.prepare("INSERT INTO other (v) VALUES ('x')").run();
    await until(() => reader.runs() === 3); // coarse: another table counts too

    await reader.stop();
    listener.close();
  });

  it("still notices commits when file events are missed, through the interval", async () => {
    // A 10 s debounce: within this test, only the 100 ms interval can notice the commit.
    const { listener } = listen("data_version", 100, 10_000);
    const reader = observe(listener, items);
    await reader.started();
    await sleep(50);
    connect().prepare("INSERT INTO items (name) VALUES ('b')").run();
    await until(() => reader.runs() === 2, 1000);
    await reader.stop();
    listener.close();
  });
});
