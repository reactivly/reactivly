// Runs against a real MySQL: mysql-memory-server downloads it once (cached in the temp folder)
// and starts a throwaway server.
import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemo } from "@solidjs/signals";
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { createDB } from "mysql-memory-server";
import mysql from "mysql2/promise";
import { type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
import {
  changesTriggerSql,
  createMysqlListener,
  SHARDS,
  type MysqlListener,
  type MysqlListenerConfig,
} from "../src/mysql/index.js";

const items = mysqlTable("items", { id: int("id").primaryKey().autoincrement(), name: varchar("name", { length: 50 }) });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(10);
  }
}

let server: Awaited<ReturnType<typeof createDB>>;
let app: mysql.Pool;
const connection = () => ({ host: "127.0.0.1", port: server.port, user: server.username, database: server.dbName });
const listeners: MysqlListener[] = [];

beforeAll(async () => {
  server = await createDB({ version: "8.4.x", dbName: "app", logLevel: "ERROR", xEnabled: "OFF" });
  // In GitHub Actions, an annotation says which MySQL ran (the runner image may already have one).
  // process.stdout, not console: Vitest prefixes console output, which hides the workflow command.
  if (process.env.GITHUB_ACTIONS)
    process.stdout.write(
      `\n::notice title=MySQL tests::MySQL ${server.mysql.version}${server.mysql.versionIsInstalledOnSystem ? " (installed on the runner)" : " (downloaded)"}\n`
    );
  app = mysql.createPool({ ...connection(), connectionLimit: 8 });
}, 600_000);
afterAll(async () => {
  await app?.end();
  await server?.stop();
});

beforeEach(async () => {
  await app.query("DROP TABLE IF EXISTS items, other, `_reactivly_changes`");
  await app.query("CREATE TABLE items (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50))");
  await app.query("CREATE TABLE other (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(50))");
});
afterEach(async () => {
  await Promise.all(listeners.splice(0).map((l) => l.close()));
});

function listen(config: MysqlListenerConfig) {
  const listener = createMysqlListener(config);
  listeners.push(listener);
  return listener;
}
const binlog = (extra: Partial<MysqlListenerConfig> = {}) =>
  listen({ connection: connection(), database: "app", ...extra } as MysqlListenerConfig);
const triggers = (extra: Partial<MysqlListenerConfig> = {}) =>
  listen({
    mode: "triggers",
    interval: 50,
    query: async (sql) => (await app.query(sql))[0] as unknown[],
    ...extra,
  } as MysqlListenerConfig);

/** Observes a table: counts how many times a reader of it re-ran. */
function observe(listener: MysqlListener, table: Parameters<MysqlListener["table"]>[0]) {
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
      await sleep(50);
    },
  };
}

/** Runs a test on a simulated clock: `advance` moves it. For listeners that do not reach the server. */
async function onFakeClock(test: (advance: (ms: number) => Promise<unknown>) => Promise<void>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  try {
    await test((ms) => vi.advanceTimersByTimeAsync(ms));
  } finally {
    vi.useRealTimers();
  }
}

/** The id of the binlog dump connection, once the stream is open. */
async function dumpId(timeout = 5000) {
  const end = Date.now() + timeout;
  for (;;) {
    const [rows] = await app.query("SHOW PROCESSLIST");
    const dump = (rows as { Id: number; Command: string }[]).find((r) => r.Command.startsWith("Binlog Dump"));
    if (dump) return dump.Id;
    if (Date.now() > end) throw new Error("no binlog dump connection");
    await sleep(20);
  }
}

const binlogDumps = async () => {
  const [rows] = await app.query("SHOW PROCESSLIST");
  return (rows as { Command: string }[]).filter((r) => r.Command.startsWith("Binlog Dump")).length;
};

/** A relay to the server that can go silent without closing anything, as a dead network does. */
async function relay() {
  const pairs: { client: net.Socket; server: net.Socket; muted: boolean }[] = [];
  const proxy = net.createServer((client) => {
    const pair = { client, server: net.connect(server.port, "127.0.0.1"), muted: state.muteNew };
    pairs.push(pair);
    const pipe = (from: net.Socket, to: net.Socket) => {
      from.on("data", (data) => void (pair.muted || to.write(data)));
      from.on("error", () => {});
      from.on("close", () => void (pair.muted || to.destroy()));
    };
    pipe(client, pair.server);
    pipe(pair.server, client);
  });
  const state = { muteNew: false };
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  return {
    state,
    port: (proxy.address() as net.AddressInfo).port,
    connections: () => pairs.length,
    open: () => pairs.filter((p) => !p.client.destroyed).length,
    mute: () => pairs.forEach((p) => (p.muted = true)),
    close() {
      pairs.forEach((p) => (p.client.destroy(), p.server.destroy()));
      proxy.close();
    },
  };
}

describe("changesTriggerSql", () => {
  it("creates the sharded counters and one trigger per operation, idempotently", async () => {
    const statements = changesTriggerSql(items);
    expect(statements).toHaveLength(8);
    for (let run = 0; run < 2; run++) for (const sql of statements) await app.query(sql);
    await app.query("INSERT INTO items (name) VALUES ('a'), ('b')");
    await app.query("UPDATE items SET name = 'c'");
    await app.query("DELETE FROM items");
    const [rows] = await app.query("SELECT COUNT(*) AS shards, SUM(version) AS version FROM _reactivly_changes WHERE tbl = 'items'");
    expect(rows).toEqual([{ shards: SHARDS, version: "6" }]);
  });

  it("quotes names", () => {
    expect(changesTriggerSql("we`ird").join("\n")).toContain("ON `we``ird`");
    expect(changesTriggerSql("it's").join("\n")).toContain("tbl = 'it''s'");
    expect(() => changesTriggerSql("x".repeat(40))).toThrow(/too long/);
  });
});

describe("createMysqlListener, binlog mode", () => {
  it("re-runs the readers of a table after each commit to it, and only then", async () => {
    const listener = binlog();
    const reader = observe(listener, items);
    await reader.started();
    await sleep(200); // the stream is open

    await app.query("INSERT INTO items (name) VALUES ('a')");
    await until(() => reader.runs() === 2);

    await app.query("INSERT INTO other (v) VALUES ('x')");
    await sleep(200);
    expect(reader.runs()).toBe(2); // another table

    const tx = await app.getConnection();
    await tx.beginTransaction();
    await tx.query("UPDATE items SET name = 'b'");
    await sleep(200);
    expect(reader.runs()).toBe(2); // not committed
    await tx.commit();
    await until(() => reader.runs() === 3);

    await tx.beginTransaction();
    await tx.query("DELETE FROM items");
    await tx.rollback();
    tx.release();
    await sleep(200);
    expect(reader.runs()).toBe(3); // rolled back

    await app.query("TRUNCATE items");
    await until(() => reader.runs() === 4); // DDL

    await reader.stop();
  });

  it("groups a burst of commits into one re-run per batch window", async () => {
    const batch = 500;
    const listener = binlog({ batch });
    const reader = observe(listener, items);
    await reader.started();
    await sleep(200);

    const start = performance.now();
    for (let i = 0; i < 20; i++) await app.query("INSERT INTO items (name) VALUES (?)", [`row ${i}`]);
    // One window in general, more when a busy machine takes longer to insert.
    const windows = 1 + Math.floor((performance.now() - start) / batch);
    await until(() => reader.runs() >= 2);
    await sleep(batch + 300);
    expect(reader.runs() - 1).toBeLessThanOrEqual(windows);

    await reader.stop();
  });

  it("opens one stream while observed, and closes it after the last reader", async () => {
    const listener = binlog();
    const before = await binlogDumps();
    const a = observe(listener, items);
    const b = observe(listener, "other");
    await Promise.all([a.started(), b.started()]);
    await sleep(200);
    expect(await binlogDumps()).toBe(before + 1);

    await app.query("INSERT INTO other (v) VALUES ('x')");
    await until(() => b.runs() === 2);
    expect(a.runs()).toBe(1);

    await a.stop();
    await app.query("INSERT INTO other (v) VALUES ('y')");
    await until(() => b.runs() === 3); // still listening for "other"

    await b.stop();
    await sleep(300);
    expect(await binlogDumps()).toBe(before);

    const c = observe(listener, items); // reopens
    await c.started();
    await sleep(200);
    await app.query("INSERT INTO items (name) VALUES ('again')");
    await until(() => c.runs() === 2);
    await c.stop();
  });

  it("opens a new stream when the binlog connection is killed, then re-runs the readers", async () => {
    const listener = binlog({ reconnect: { minDelay: 50, maxDelay: 200 } });
    const reader = observe(listener, items);
    await reader.started();
    await app.query(`KILL ${await dumpId()}`);
    await until(() => reader.states.some((s) => s.status === "error"));
    await until(() => reader.states.at(-1)?.status === "ready" && reader.runs() === 2);
    await sleep(200);
    await app.query("INSERT INTO items (name) VALUES ('after')");
    await until(() => reader.runs() === 3);
    await reader.stop();
  });

  it("reconnect: false: a later reader reopens the stream and re-runs the readers that had the error", async () => {
    const listener = binlog({ reconnect: false });
    const a = observe(listener, items);
    await a.started();
    await app.query(`KILL ${await dumpId()}`);
    await until(() => a.states.some((s) => s.status === "error"));
    await sleep(300);
    expect(a.runs()).toBe(1); // no retry
    const b = observe(listener, "other");
    await until(() => a.states.at(-1)?.status === "ready" && a.runs() === 2);
    await b.stop();
    await a.stop();
  });

  it("re-runs the readers once a stream that failed to open finally opens", async () => {
    const config = { ...connection(), password: "wrong" } as ReturnType<typeof connection> & { password?: string };
    const listener = binlog({ connection: config, reconnect: { minDelay: 50, maxDelay: 200 } });
    const reader = observe(listener, items);
    await until(() => reader.states.some((s) => s.status === "error"));
    delete config.password; // the server is reachable again
    await until(() => reader.states.at(-1)?.status === "ready");
    await reader.stop();
  });

  it("a stream that goes silent is lost: error, new stream, re-run", async () => {
    const network = await relay();
    try {
      const listener = binlog({
        connection: { ...connection(), port: network.port },
        heartbeat: { interval: 300, timeout: 500 },
        reconnect: { minDelay: 50, maxDelay: 200 },
      });
      const reader = observe(listener, items);
      await reader.started();
      const opened = network.connections();
      await sleep(1500);
      expect(network.connections()).toBe(opened); // no write, but the server is there
      expect(reader.runs()).toBe(1);

      network.mute();
      await app.query("INSERT INTO items (name) VALUES ('missed')");
      await until(() => reader.states.some((s) => s.status === "error"));
      expect(reader.states.find((s) => s.status === "error")).toMatchObject({ error: { message: "The MySQL binlog stream does not answer" } });
      await until(() => reader.states.at(-1)?.status === "ready" && reader.runs() === 2);
      await app.query("INSERT INTO items (name) VALUES ('after')");
      await until(() => reader.runs() === 3);
      await until(() => network.open() === opened); // the dead connections are closed
      await reader.stop();
    } finally {
      network.close();
    }
  });

  it("writes to other tables are a sign of life", async () => {
    const listener = binlog({ heartbeat: { interval: 200, timeout: 500 } });
    const reader = observe(listener, items);
    await reader.started();
    // More often than the interval: the server sends no heartbeat then.
    for (let i = 0; i < 24; i++) {
      await app.query("INSERT INTO other (v) VALUES ('x')");
      await sleep(50);
    }
    expect(reader.states.some((s) => s.status === "error")).toBe(false);
    expect(reader.runs()).toBe(1);
    await reader.stop();
  });

  it("a stream that gets no answer while opening is retried", async () => {
    const network = await relay();
    try {
      network.state.muteNew = true;
      const listener = binlog({
        connection: { ...connection(), port: network.port },
        heartbeat: { timeout: 300 },
        reconnect: { minDelay: 50, maxDelay: 200 },
      });
      const reader = observe(listener, items);
      await until(() => reader.states.some((s) => s.status === "error"));
      network.state.muteNew = false;
      await until(() => reader.states.at(-1)?.status === "ready");
      await reader.stop();
    } finally {
      network.close();
    }
  });

  it("sends a connection error to the readers", async () => {
    const listener = binlog({ connection: { ...connection(), password: "wrong" } });
    const reader = observe(listener, items);
    await until(() => reader.states.some((s) => s.status === "error"));
    await reader.stop();
  });
});

describe("createMysqlListener, triggers mode", () => {
  beforeEach(async () => {
    for (const sql of [...changesTriggerSql(items), ...changesTriggerSql("other")]) await app.query(sql);
  });

  it("re-runs the readers of a table after each commit to it, and only then", async () => {
    const listener = triggers();
    const reader = observe(listener, items);
    await reader.started();
    await sleep(150); // the baseline is read

    await app.query("INSERT INTO items (name) VALUES ('a')");
    await until(() => reader.runs() === 2);

    await app.query("INSERT INTO other (v) VALUES ('x')");
    await sleep(200);
    expect(reader.runs()).toBe(2);

    const tx = await app.getConnection();
    await tx.beginTransaction();
    await tx.query("UPDATE items SET name = 'b'");
    await sleep(200);
    expect(reader.runs()).toBe(2); // not committed
    await tx.commit();
    tx.release();
    await until(() => reader.runs() === 3);

    await reader.stop();
  });

  it("sees concurrent writers on every connection", async () => {
    const listener = triggers({ interval: 1000 });
    const reader = observe(listener, items);
    await reader.started();
    await sleep(150);

    await Promise.all(Array.from({ length: 8 }, (_, i) => app.query("INSERT INTO items (name) VALUES (?)", [`w${i}`])));
    await until(() => reader.runs() === 2, 3000); // one re-run for the whole poll interval
    await sleep(1200);
    expect(reader.runs()).toBe(2);

    await reader.stop();
  });

  it("a failed read reaches the readers, the next successful one re-runs them", async () => {
    let broken = false;
    const listener = triggers({
      query: async (sql: string) => {
        if (broken) throw new Error("connection lost");
        return (await app.query(sql))[0] as unknown[];
      },
    });
    const reader = observe(listener, items);
    await reader.started();
    await sleep(150);
    broken = true;
    await until(() => reader.states.some((s) => s.status === "error"));
    broken = false;
    await until(() => reader.states.at(-1)?.status === "ready" && reader.runs() === 2);
    await app.query("INSERT INTO items (name) VALUES ('after')");
    await until(() => reader.runs() === 3);
    await reader.stop();
  });

  it("a read without an answer does not stop the polling", async () => {
    let silent = false;
    let held = 0;
    const listener = triggers({
      heartbeat: { timeout: 100 },
      query: async (sql: string) => {
        const [rows] = await app.query(sql);
        if (silent) {
          held++; // also a read already sent when the silence begins
          await new Promise(() => {});
        }
        return rows as unknown[];
      },
    });
    const reader = observe(listener, items);
    await reader.started();
    await sleep(150);
    silent = true;
    await until(() => held === 1);
    await app.query("INSERT INTO items (name) VALUES ('missed')");
    await until(() => reader.states.some((s) => s.status === "error"));
    expect(reader.states.at(-1)).toMatchObject({ error: { message: "The MySQL server does not answer" } });
    await sleep(1000);
    // Each may hold a connection: 100, 200, 400 ms between them, not one per 50 ms interval.
    expect(held).toBeLessThanOrEqual(5);
    silent = false;
    await until(() => reader.states.at(-1)?.status === "ready" && reader.runs() === 2);
    await reader.stop();
  });

  it("readers that come and go do not add reads while the server is silent", () =>
    onFakeClock(async (advance) => {
      let reads = 0;
      const listener = triggers({
        heartbeat: { timeout: 500 },
        query: () => {
          reads++;
          return new Promise(() => {});
        },
      });
      const status = (reader: ReturnType<typeof observe>) => reader.states.at(-1)?.status;
      let reader = observe(listener, items);
      await advance(560); // the first reads are given up on: a pause of 500 ms at least
      expect(status(reader)).toBe("error");
      const before = reads;
      for (let i = 0; i < 4; i++) {
        await Promise.all([reader.stop(), advance(50)]);
        reader = observe(listener, items);
        await advance(10);
        expect(status(reader)).toBe("error");
      }
      expect(reads).toBe(before);
      await advance(2000);
      expect(reads).toBeGreaterThan(before); // the pause ends
      await Promise.all([reader.stop(), advance(50)]);
    }));

  it("the lost read of a reader that left does not disturb the others", () =>
    onFakeClock(async (advance) => {
      let reads = 0;
      const listener = triggers({
        heartbeat: { timeout: 300 },
        query: async () => {
          if (++reads === 1) await new Promise(() => {});
          return [{ tbl: "items", version: 1 }];
        },
      });
      const gone = observe(listener, items);
      await advance(1);
      expect(reads).toBe(1);
      await Promise.all([gone.stop(), advance(50)]);
      const reader = observe(listener, items);
      await advance(200);
      expect(reader.states.at(-1)?.status).toBe("ready");
      const runs = reader.runs();
      await advance(60); // the first read is given up on, 300 ms after it began
      const before = reads;
      await advance(200);
      expect(reads - before).toBeGreaterThanOrEqual(3); // one per 50 ms: no pause
      expect(reader.runs()).toBe(runs);
      expect(reader.states.some((s) => s.status === "error")).toBe(false);
      await Promise.all([reader.stop(), advance(50)]);
    }));

  it("the query of docs/sources.md gives up dead connections, and recovers", async () => {
    const network = await relay();
    const pool = mysql.createPool({ ...connection(), port: network.port, connectionLimit: 2 });
    try {
      const listener = triggers({
        query: async (sql: string) => {
          const conn = await pool.getConnection();
          try {
            const [rows] = await conn.query({ sql, timeout: 200 });
            conn.release();
            return rows as unknown[];
          } catch (err) {
            conn.destroy();
            throw err;
          }
        },
      });
      const reader = observe(listener, items);
      await reader.started();
      await sleep(150);
      network.mute();
      await app.query("INSERT INTO items (name) VALUES ('missed')");
      await until(() => reader.states.some((s) => s.status === "error"));
      await until(() => reader.states.at(-1)?.status === "ready" && reader.runs() === 2);
      expect(network.open()).toBeLessThanOrEqual(2);
      await reader.stop();
    } finally {
      pool.end().catch(() => {});
      network.close();
    }
  });

  it("reports a table without triggers", async () => {
    const listener = triggers();
    const reader = observe(listener, "missing");
    await until(() => reader.states.some((s) => s.status === "error"));
    const error = reader.states.find((s) => s.status === "error");
    expect(JSON.stringify(error)).toMatch(/changesTriggerSql/);
    await reader.stop();
  });
});
