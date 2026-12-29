import { createHash } from "node:crypto";
import net from "node:net";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { createMemo } from "@solidjs/signals";
import { pgSchema, pgTable, serial, text } from "drizzle-orm/pg-core";
import { createLiveQuery, type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
import { channelFor, createPgListener, notifyTriggerSql, type ListenClient } from "../src/pg/index.js";
import { settle, tick, until } from "./helpers/time.js";

class FakeClient implements ListenClient {
  queries: string[] = [];
  connects = 0;
  ended = false;
  /** What every table is said to have. */
  triggers = { found: true, complete: true, current: true };
  /** Replaces what a query does. */
  asked?: (sql: string) => Promise<void>;
  private handlers: Record<string, ((arg: unknown) => void)[]> = {};
  async connect() {
    this.connects++;
  }
  async query(sql: string) {
    if (this.asked) await this.asked(sql);
    else if (!sql.includes("pg_trigger")) this.queries.push(sql);
    return { rows: [this.triggers] };
  }
  on(event: string, listener: (arg: never) => void) {
    (this.handlers[event] ??= []).push(listener as (arg: unknown) => void);
    return this;
  }
  async end() {
    this.ended = true;
  }
  notify(channel: string, payload?: string) {
    this.handlers.notification?.forEach((h) => h({ channel, payload }));
  }
  fail(err: Error) {
    this.handlers.error?.forEach((h) => h(err));
  }
  end_() {
    this.handlers.end?.forEach((h) => h(undefined));
  }
}

/** Creates fake clients on demand; `refuse` makes the next connections fail. */
function clients() {
  const made: FakeClient[] = [];
  const state = { refuse: 0 };
  const make = () => {
    const client = new FakeClient();
    if (state.refuse > 0) {
      state.refuse--;
      client.connect = async () => {
        client.connects++;
        throw new Error("connection refused");
      };
    }
    made.push(client);
    return client;
  };
  return { made, state, make, last: () => made.at(-1)! };
}

/** Observes a channel through live(). */
function observeChannel(read: () => number) {
  const ctrl = new AbortController();
  const states: LiveState<number>[] = [];
  const done = (async () => {
    for await (const s of liveStream(read, { signal: ctrl.signal })) states.push(s);
  })();
  return {
    states,
    last: () => states.at(-1),
    async stop() {
      ctrl.abort();
      await done;
      await settle();
    },
  };
}

const fast = { minDelay: 10, maxDelay: 40 };

const items = pgTable("items", { id: serial("id").primaryKey(), name: text("name") });

describe("createPgListener", () => {
  it("resolves channel names from strings and Drizzle tables", () => {
    expect(channelFor("orders")).toBe("orders_changes");
    expect(channelFor(items)).toBe("items_changes");
    expect(() => channelFor({})).toThrow(TypeError);
    expect(channelFor(pgSchema("chat").table("rooms", { id: serial("id") }))).toBe("chat.rooms_changes");
    expect(channelFor("chat.rooms")).toBe("chat.rooms_changes");
    for (const name of ["", ".rooms", "chat.", "app.chat.rooms"]) expect(() => channelFor(name)).toThrow(/"schema.table"/);
    expect(notifyTriggerSql(items)).toContain(`pg_notify('items_changes',`);
    expect(notifyTriggerSql(items)).toContain(`ON "items"`);
  });

  it("re-runs readers on notification, LISTEN only while observed, one connection", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client, batch: 0 });
    const items$ = listener.table(items);
    let runs = 0;
    const list = createMemo(() => (runs++, items$() === items ? `run` : "wrong"), { lazy: true });

    expect(client.connects).toBe(0);
    const a = new AbortController();
    const b = new AbortController();
    const states: LiveState<string>[] = [];
    const da = (async () => {
      for await (const s of liveStream(list, { signal: a.signal })) states.push(s);
    })();
    const db = (async () => {
      for await (const s of liveStream(() => listener.channel("other")(), { signal: b.signal })) void s;
    })();
    await settle();
    expect(client.connects).toBe(1);
    expect(client.queries).toEqual([`LISTEN "items_changes"`, `LISTEN "other"`]);
    expect(states).toEqual([{ status: "ready", value: "run", refreshing: false }]);

    const before = runs;
    client.notify("items_changes");
    await settle();
    expect(runs).toBe(before + 1);
    client.notify("unrelated");
    await settle();
    expect(runs).toBe(before + 1);

    a.abort();
    await da;
    await settle();
    expect(client.queries.at(-1)).toBe(`UNLISTEN "items_changes"`);
    b.abort();
    await db;
    await settle();
    expect(client.queries.at(-1)).toBe(`UNLISTEN "other"`);
    expect(client.connects).toBe(1);

    await listener.close();
    expect(client.ended).toBe(true);
  });

  it("a late answer of a lost connection does not hide that a table has no triggers", async () => {
    const pool = clients();
    let answer!: () => void;
    let checkedAgain = false;
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        if (pool.made.length === 1) c.asked = (sql) => (sql.includes("pg_trigger") ? new Promise<void>((r) => (answer = r)) : Promise.resolve());
        else {
          c.triggers = { found: true, complete: false, current: false };
          c.asked = async (sql) => void (checkedAgain ||= sql.includes("pg_trigger"));
        }
        return c;
      },
      batch: 0,
      reconnect: fast,
    });
    const items$ = listener.table(items);
    const reader = observeChannel(() => (items$(), 1));
    await until(() => answer !== undefined, "the check");
    pool.last().fail(new Error("lost"));
    await until(() => checkedAgain, "the second check");
    answer();
    await settle();
    pool.last().triggers = { found: true, complete: true, current: true };
    await until(() => reader.last()?.status === "ready", "the triggers");
    await reader.stop();
    await listener.close();
  });

  it("a notification received during the check does not hide that a table has no triggers", async () => {
    const client = new FakeClient();
    client.triggers = { found: true, complete: false, current: false };
    let answer: (() => void) | undefined;
    client.asked = (sql) => (sql.includes("pg_trigger") ? new Promise<void>((r) => (answer = r)) : Promise.resolve());
    const listener = createPgListener({ client: () => client, batch: 30, reconnect: { minDelay: 10_000 } });
    const items$ = listener.table(items);
    const reader = observeChannel(() => (items$(), 1));
    await until(() => answer !== undefined, "the check");
    client.notify("items_changes", "#");
    answer!();
    await until(() => reader.last()?.status === "error", "the error");
    await settle(80); // past the end of the batch
    expect(reader.last()?.status).toBe("error");
    expect(reader.states.filter((s) => s.status === "error")).toHaveLength(1);
    await reader.stop();
    await listener.close();
  });

  it("a repair started for readers that left says nothing to the next ones", async () => {
    const client = new FakeClient();
    const answers = (complete: boolean) => (client.triggers = { found: true, complete, current: complete });
    let checks = 0;
    let answer: (() => void) | undefined;
    client.asked = async (sql) => {
      if (!sql.includes("pg_trigger")) return;
      const repairing = ++checks === 2;
      if (repairing) await new Promise<void>((r) => (answer = r));
      answers(repairing);
    };
    const listener = createPgListener({ client: () => client, batch: 0, reconnect: fast });
    const items$ = listener.table(items);
    const raw = observeChannel(listener.channel("items_changes"));
    const first = observeChannel(() => (items$(), 1));
    await until(() => answer !== undefined, "the repair");
    await first.stop();
    const second = observeChannel(() => (items$(), 1));
    await settle(20);
    answer!();
    await until(() => checks >= 4, "the next repair");
    expect(second.last()?.status).toBe("error");
    await second.stop();
    await raw.stop();
    await listener.close();
  });

  it("LISTENs once for all the values of a table, until the last one leaves", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client: () => client, batch: 0 });
    const hash = (text: string) => createHash("md5").update(text).digest("hex").slice(0, 8);
    const runs = [0, 0, 0];
    const one = observeChannel(createLiveQuery(async () => (listener.table(items, { by: "name", value: "a" })(), ++runs[0]!)));
    await until(() => runs[0] === 2, "the run once LISTEN is active");
    const two = observeChannel(createLiveQuery(async () => (listener.table(items, { by: items.name, value: "b" })(), ++runs[1]!)));
    const all = observeChannel(createLiveQuery(async () => (listener.table(items)(), ++runs[2]!)));
    await settle();
    expect(runs).toEqual([2, 1, 1]); // already heard: nothing was missed
    expect(client.queries).toEqual([`LISTEN "items_changes"`]);

    client.notify("items_changes", `#${hash("4:nameb")}${hash("2:id1")}`);
    await settle();
    expect(runs).toEqual([2, 2, 2]);
    client.notify("items_changes", "INSERT"); // a trigger of your own: it does not say which values
    await settle();
    expect(runs).toEqual([3, 3, 3]);

    await one.stop();
    await all.stop();
    expect(client.queries).toHaveLength(1);
    await two.stop();
    expect(client.queries.slice(1)).toEqual([`UNLISTEN "items_changes"`]);
    await listener.close();
  });

  it("groups a burst of notifications into one re-run per channel", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client, batch: 300 });
    const items$ = listener.table(items);
    const other$ = listener.table("other");
    let runs = 0;
    let otherRuns = 0;
    const list = createMemo(() => (items$(), ++runs), { lazy: true });
    const other = createMemo(() => (other$(), ++otherRuns), { lazy: true });
    const ctrl = new AbortController();
    const done = Promise.all([
      (async () => { for await (const s of liveStream(list, { signal: ctrl.signal })) void s; })(),
      (async () => { for await (const s of liveStream(other, { signal: ctrl.signal })) void s; })(),
    ]);
    await settle(400);
    expect([runs, otherRuns]).toEqual([2, 2]); // the first run, then one once LISTEN is active

    for (let i = 0; i < 5; i++) client.notify("items_changes");
    client.notify("other_changes");
    await tick(50);
    expect([runs, otherRuns]).toEqual([2, 2]); // still inside the 300 ms window
    await settle(400);
    expect([runs, otherRuns]).toEqual([3, 3]); // one re-run each

    client.notify("items_changes");
    await settle(400);
    expect(runs).toBe(4); // a later notification opens a new window

    ctrl.abort();
    await done;
    await listener.close();
  });

  it("surfaces connection errors to live subscribers", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client, batch: 0 });
    const ctrl = new AbortController();
    const states: LiveState<number>[] = [];
    const done = (async () => {
      for await (const s of liveStream(listener.channel("items_changes"), { signal: ctrl.signal })) states.push(s);
    })();
    await settle();
    client.fail(new Error("connection lost"));
    await settle();
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual({ status: "error", error: { message: "connection lost" }, value: 1 });
    await settle(100);
    expect(client.connects).toBe(1); // a client instance cannot reconnect
  });

  it("counts the reconnection of a reader that comes after the others left", async () => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: { minDelay: 10_000, maxDelay: 10_000 } });
    const a = observeChannel(listener.channel("a"));
    await settle();
    expect(listener.stats().reconnects).toBe(0);
    pool.last().fail(new Error("connection lost"));
    await settle();
    await a.stop(); // cancels the reconnection
    await settle();
    const b = observeChannel(listener.channel("b"));
    await settle();
    expect(pool.made).toHaveLength(2);
    expect(listener.stats()).toEqual({ channels: 1, reconnects: 1 });
    const c = observeChannel(listener.channel("c"));
    await settle();
    expect(listener.stats()).toEqual({ channels: 2, reconnects: 1 });
    await b.stop();
    await c.stop();
    await listener.close();
  });

  it("reconnects: LISTEN again on a new client, then every reader re-runs", async () => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: fast });
    const a = observeChannel(listener.channel("a"));
    const b = observeChannel(listener.channel("b"));
    await settle();
    const first = pool.last();
    expect(first.queries).toEqual(['LISTEN "a"', 'LISTEN "b"']);

    first.fail(new Error("connection lost"));
    await settle();
    expect(a.states).toContainEqual({ status: "error", error: { message: "connection lost" }, value: 1 });
    expect(first.ended).toBe(true);

    await settle(60);
    const second = pool.last();
    expect(second).not.toBe(first);
    expect(second.queries.sort()).toEqual(['LISTEN "a"', 'LISTEN "b"']);
    expect(a.last()).toEqual({ status: "ready", value: 2, refreshing: false }); // changes may be missed: re-run
    expect(b.last()).toEqual({ status: "ready", value: 2, refreshing: false });

    first.notify("a"); // the old connection is ignored
    second.notify("b");
    await settle();
    expect(a.last()).toMatchObject({ value: 2 });
    expect(b.last()).toMatchObject({ value: 3 });

    second.end_(); // ended without an error (server restart)
    await settle(60);
    expect(pool.made).toHaveLength(3);
    expect(a.last()).toEqual({ status: "ready", value: 3, refreshing: false });
    expect(listener.stats()).toEqual({ channels: 2, reconnects: 2 });

    await a.stop();
    await b.stop();
    await listener.close();
    expect(pool.last().ended).toBe(true);
  });

  it.each(["between two runs", "during a run"])("a live query reports a connection lost %s", async (when) => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: { minDelay: 500 } });
    const items$ = listener.table(items);
    let runs = 0;
    const list = createLiveQuery(async () => {
      items$();
      const run = ++runs;
      await tick(20);
      return run;
    });
    const reader = observeChannel(() => list());
    await settle(60);
    expect(reader.last()).toEqual({ status: "ready", value: 2, refreshing: false });
    if (when === "during a run") {
      pool.last().notify("items_changes");
      await tick(5);
    }
    pool.last().fail(new Error("connection lost"));
    await settle(60);
    // The last value it showed: one computed during the failure is not shown as up to date.
    expect(reader.last()).toEqual({ status: "error", error: { message: "connection lost" }, value: 2 });
    await settle(800);
    expect(pool.made).toHaveLength(2);
    expect(reader.last()).toEqual({ status: "ready", value: runs, refreshing: false }); // back: run again
    await reader.stop();
    await listener.close();
  });

  it("a live query that never ends does not hide a lost connection", async () => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: { minDelay: 300 } });
    const items$ = listener.table(items);
    let runs = 0;
    let release: (() => void) | undefined;
    const list = createLiveQuery(async () => {
      items$();
      const run = ++runs;
      if (run === 3) await new Promise<void>((r) => (release = r));
      return run;
    });
    const reader = observeChannel(() => list());
    await settle(20);
    pool.last().notify("items_changes");
    await settle();
    expect(runs).toBe(3); // in flight
    pool.last().fail(new Error("connection lost"));
    await settle();
    const down = { status: "error", error: { message: "connection lost" } };
    expect(reader.last()).toEqual({ ...down, value: 2 });
    release!(); // its result does not hide the error either
    await settle();
    expect(reader.last()).toMatchObject(down);
    await settle(700);
    expect(pool.made).toHaveLength(2);
    expect(reader.last()).toEqual({ status: "ready", value: runs, refreshing: false });
    await reader.stop();
    await listener.close();
  });

  it("retries a refused connection with a growing delay, and stops with the last reader", async () => {
    const pool = clients();
    pool.state.refuse = 3;
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: { minDelay: 10, maxDelay: 1000 } });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    expect(reader.last()).toMatchObject({ status: "error", error: { message: "connection refused" } });
    await settle(200); // 10, 20, 40 ms (±25%)
    expect(pool.made).toHaveLength(4);
    expect(reader.last()).toEqual({ status: "ready", value: 1, refreshing: false });

    pool.state.refuse = 100;
    pool.last().fail(new Error("connection lost"));
    await settle(30);
    const attempts = pool.made.length;
    await reader.stop();
    await settle(300);
    expect(pool.made.length).toBeLessThanOrEqual(attempts + 1); // no reader: no more attempts
    await listener.close();
  });

  it("keeps the error when the new connection is lost while it LISTENs again", async () => {
    const pool = clients();
    let n = 0;
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        if (++n === 2) {
          // The second connection fails during its LISTEN, the next ones are refused.
          c.asked = async (sql) => {
            c.queries.push(sql);
            pool.state.refuse = 100;
            c.fail(new Error("lost again"));
          };
        }
        return c;
      },
      batch: 0,
      reconnect: { minDelay: 10, maxDelay: 20 },
    });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    pool.last().fail(new Error("connection lost"));
    await settle(150);
    expect(reader.last()).toMatchObject({ status: "error", error: { message: "lost again" } });
    await reader.stop();
    await listener.close();
  });

  it("LISTENs the channels of readers that came during a reconnection before re-running them", async () => {
    const pool = clients();
    let release!: () => void;
    const hooks: { onListenA?: () => void } = {};
    let n = 0;
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        if (++n === 2) {
          const query = c.query.bind(c);
          c.query = async (sql) => {
            if (sql === 'LISTEN "a"') {
              hooks.onListenA?.();
              await new Promise<void>((r) => (release = r));
            }
            return query(sql);
          };
        }
        return c;
      },
      batch: 0,
      reconnect: fast,
    });
    const a = observeChannel(listener.channel("a"));
    await settle();
    let b: ReturnType<typeof observeChannel> | undefined;
    hooks.onListenA = () => (b = observeChannel(listener.channel("b"))); // joins while "a" is LISTENed again
    pool.last().fail(new Error("connection lost"));
    await settle(60);
    expect(a.last()?.status).toBe("error");
    release();
    await settle();
    const second = pool.last();
    // Recovered only once "b" is LISTENed by the reconnection itself.
    expect(second.queries.filter((q) => q === 'LISTEN "b"').length).toBeGreaterThanOrEqual(1);
    expect(a.last()).toEqual({ status: "ready", value: 2, refreshing: false });
    second.notify("b");
    await settle();
    expect(b!.last()).toMatchObject({ status: "ready" });
    await a.stop();
    await b!.stop();
    await listener.close();
  });

  it("waits longer each time a new connection is lost while it LISTENs again", async () => {
    const pool = clients();
    let n = 0;
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        if (++n > 1)
          c.asked = async (sql) => {
            c.queries.push(sql);
            c.fail(new Error("lost again"));
          };
        return c;
      },
      batch: 0,
      reconnect: { minDelay: 10, maxDelay: 1000 },
    });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    pool.last().fail(new Error("connection lost"));
    await settle(250); // 10, 20, 40, 80 ms (±25%): about 4 attempts, not 20
    expect(pool.made.length - 1).toBeLessThanOrEqual(5);
    expect(reader.last()).toMatchObject({ status: "error" });
    await reader.stop();
    await listener.close();
  });

  it("works with a client that has no end event", async () => {
    const pool = clients();
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        const on = c.on.bind(c);
        c.on = ((event: string, listener: (arg: never) => void) => {
          if (event === "end") throw new Error("unknown event");
          return on(event, listener);
        }) as typeof c.on;
        return c;
      },
      batch: 0,
      reconnect: fast,
    });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    pool.last().notify("a");
    await settle();
    expect(reader.last()).toEqual({ status: "ready", value: 2, refreshing: false });
    await reader.stop();
    await listener.close();
  });

  it("creates no client after close()", async () => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: fast });
    await listener.close();
    const reader = observeChannel(listener.channel("a"));
    await settle(60);
    expect(pool.made).toHaveLength(0);
    expect(reader.last()).toMatchObject({ status: "error" });
    await reader.stop();
  });

  it("UNLISTENs a channel whose last reader left while it was being LISTENed", async () => {
    const pool = clients();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const listener = createPgListener({
      client: () => {
        const c = pool.make();
        c.connect = async () => {
          c.connects++;
          await gate;
        };
        return c;
      },
      batch: 0,
      reconnect: fast,
    });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    await reader.stop(); // before the connection is up
    release();
    await settle();
    expect(pool.last().queries.at(-1)).toBe('UNLISTEN "a"'); // the LISTEN does not outlive its reader
    await listener.close();
  });

  describe("heartbeat", () => {
    const pings = (c: FakeClient) => c.queries.filter((q) => q === "SELECT 1").length;
    /** The connection stays open, but nothing answers any more. */
    const mute = (c: FakeClient) => {
      c.asked = async (sql) => {
        c.queries.push(sql);
        await new Promise(() => {});
      };
    };

    it("checks the connection while someone reads, and only then", async () => {
      const pool = clients();
      const listener = createPgListener({ client: pool.make, batch: 0, heartbeat: { interval: 20, timeout: 200 } });
      const reader = observeChannel(listener.channel("a"));
      await until(() => pool.made.length === 1 && pings(pool.last()) >= 2);
      expect(reader.last()).toMatchObject({ value: 1 }); // a check re-runs nobody
      await reader.stop();
      const before = pings(pool.last());
      await settle(100);
      expect(pings(pool.last())).toBe(before);
      const again = observeChannel(listener.channel("a"));
      await until(() => pings(pool.last()) > before);
      expect(pool.made).toHaveLength(1);
      await again.stop();
      await listener.close();
      const closed = pings(pool.last());
      await settle(60);
      expect(pings(pool.last())).toBe(closed);
    });

    it("a connection that stops answering is lost: error, new connection, re-run", async () => {
      const pool = clients();
      const listener = createPgListener({
        client: pool.make,
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 20, timeout: 40 },
      });
      const reader = observeChannel(listener.channel("a"));
      await settle();
      const first = pool.last();
      mute(first);
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      expect(first.ended).toBe(true);
      expect(reader.states).toContainEqual({
        status: "error",
        error: { message: "The PostgreSQL listener connection does not answer" },
        value: 1,
      });
      expect(pool.made).toHaveLength(2);
      expect(reader.last()).toEqual({ status: "ready", value: 2, refreshing: false });
      pool.last().notify("a");
      await settle();
      expect(reader.last()).toMatchObject({ value: 3 });
      await reader.stop();
      await listener.close();
    });

    it("the driver giving up on the check first is a loss too", async () => {
      const pool = clients();
      const listener = createPgListener({
        client: pool.make,
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 20, timeout: 5000 },
      });
      const reader = observeChannel(listener.channel("a"));
      await settle();
      pool.last().query = async () => {
        await tick(10);
        throw new Error("Query read timeout"); // `query_timeout` of pg: neither "error" nor "end"
      };
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      expect(reader.states).toContainEqual({ status: "error", error: { message: "Query read timeout" }, value: 1 });
      expect(reader.last()).toMatchObject({ status: "ready" });
      await reader.stop();
      await listener.close();
    });

    it("a LISTEN still pending on the lost connection does not fail its reader again", async () => {
      const pool = clients();
      const listener = createPgListener({
        client: pool.make,
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 60, timeout: 150 },
      });
      const a = observeChannel(listener.channel("a"));
      await settle();
      mute(pool.last());
      await until(() => pings(pool.last()) === 1); // the check is waiting
      await tick(60);
      const b = observeChannel(listener.channel("b")); // and so is this LISTEN, for longer
      await until(() => pool.made.length === 2 && b.last()?.status === "ready");
      await settle(250); // past the end of its wait
      expect(pool.made).toHaveLength(2);
      const statuses = b.states.map((s) => s.status);
      expect(statuses.filter((s) => s === "error")).toHaveLength(1);
      expect(statuses.at(-1)).toBe("ready");
      await a.stop();
      await b.stop();
      await listener.close();
    });

    it("destroys the socket of a lost pg.Client, which end() may wait for", async () => {
      const pool = clients();
      let destroyed = 0;
      const listener = createPgListener({
        client: () => Object.assign(pool.make(), { connection: { stream: { destroy: () => destroyed++ } } }),
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 20, timeout: 40 },
      });
      const reader = observeChannel(listener.channel("a"));
      await settle();
      mute(pool.last());
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      expect(destroyed).toBe(1);
      await reader.stop();
      await listener.close();
    });

    it("a connection lost before it was connected does not fail its reader again", async () => {
      const pool = clients();
      const listener = createPgListener({
        client: () => {
          const c = pool.make();
          if (pool.made.length === 1) c.connect = () => new Promise(() => {});
          return c;
        },
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 5000, timeout: 200 },
      });
      const reader = observeChannel(listener.channel("a"));
      await settle();
      pool.last().fail(new Error("socket error"));
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      await settle(300); // past the end of the first attempt
      expect(reader.states.filter((s) => s.status === "error")).toHaveLength(1);
      expect(reader.last()).toMatchObject({ status: "ready" });
      await reader.stop();
      await listener.close();
    });

    it.each([false, true])("close() does not wait for a dead connection (pg.Client, pipeline: %s)", async (pipeline) => {
      // Just enough of a PostgreSQL server: accepts the connection and the LISTEN, then nothing.
      const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
      const sockets: net.Socket[] = [];
      let queries = 0;
      const server = net.createServer((socket) => {
        sockets.push(socket);
        let started = false;
        socket.on("error", () => {});
        socket.on("data", () => {
          if (!started) socket.write(Buffer.concat([Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), ready]));
          else if (++queries === 1)
            socket.write(Buffer.concat([Buffer.from([0x43, 0, 0, 0, 11]), Buffer.from("LISTEN\0"), ready]));
          started = true;
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as net.AddressInfo;
      const config = { host: "127.0.0.1", port, user: "u", database: "d", pipeline };
      const listener = createPgListener({
        client: () => new pg.Client(config),
        heartbeat: { interval: 30, timeout: 60_000 },
      });
      const reader = observeChannel(listener.channel("a"));
      try {
        await until(() => queries === 2); // the check is waiting
        await listener.close();
        await until(() => sockets.every((s) => s.destroyed));
      } finally {
        sockets.forEach((s) => s.destroy());
        server.close();
        await reader.stop();
      }
    });

    it("a connection that died without readers is replaced for the next one", async () => {
      const pool = clients();
      const listener = createPgListener({
        client: pool.make,
        batch: 0,
        reconnect: fast,
        heartbeat: { interval: 10_000, timeout: 30 },
      });
      await (async () => {
        const reader = observeChannel(listener.channel("a"));
        await settle();
        await reader.stop();
      })();
      mute(pool.last());
      const reader = observeChannel(listener.channel("b"));
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      expect(pool.last().queries).toEqual(['LISTEN "b"']);
      expect(reader.last()).toMatchObject({ status: "ready" });
      await reader.stop();
      await listener.close();
    });

    it("a connection attempt without an answer is retried", async () => {
      const pool = clients();
      let n = 0;
      const listener = createPgListener({
        client: () => {
          const c = pool.make();
          if (++n === 1) c.connect = () => new Promise(() => {});
          return c;
        },
        batch: 0,
        reconnect: fast,
        heartbeat: { timeout: 30 },
      });
      const reader = observeChannel(listener.channel("a"));
      await until(() => pool.made.length === 2 && reader.last()?.status === "ready");
      expect(pool.made[0]!.ended).toBe(true);
      expect(reader.last()).toMatchObject({ status: "ready" });
      await reader.stop();
      await listener.close();
    });

    it("an answer that waited for a blocked event loop counts", async () => {
      const pool = clients();
      const listener = createPgListener({ client: pool.make, batch: 0, reconnect: fast, heartbeat: { interval: 20, timeout: 30 } });
      const reader = observeChannel(listener.channel("a"));
      await settle();
      const first = pool.last();
      let blocked = false;
      first.asked = async (sql) => {
        first.queries.push(sql);
        if (sql !== "SELECT 1" || blocked) return;
        blocked = true;
        await new Promise<void>((answer) => {
          setImmediate(() => {
            setImmediate(answer); // read right after the timers
            const end = performance.now() + 60;
            while (performance.now() < end);
          });
        });
      };
      await until(() => pings(first) >= 2); // the blocked check, then another
      expect(blocked).toBe(true);
      expect(pool.made).toHaveLength(1);
      expect(reader.last()).toMatchObject({ status: "ready", value: 1 });
      await reader.stop();
      await listener.close();
    });

    it("false sends no check", async () => {
      const pool = clients();
      const listener = createPgListener({ client: pool.make, batch: 0, heartbeat: false });
      const reader = observeChannel(listener.channel("a"));
      await settle(50);
      expect(pool.last().queries).toEqual(['LISTEN "a"']);
      await reader.stop();
      await listener.close();
    });
  });

  it("reconnect: false gives up at the first loss", async () => {
    const pool = clients();
    const listener = createPgListener({ client: pool.make, batch: 0, reconnect: false });
    const reader = observeChannel(listener.channel("a"));
    await settle();
    pool.last().fail(new Error("connection lost"));
    await settle(100);
    expect(pool.made).toHaveLength(1);
    expect(reader.last()).toMatchObject({ status: "error" });
    await reader.stop();
    const again = observeChannel(listener.channel("b"));
    await settle();
    expect(again.last()).toMatchObject({ status: "error", error: { message: "connection lost" } });
    await again.stop();
    await listener.close();
  });
});
