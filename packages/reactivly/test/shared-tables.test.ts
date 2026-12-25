import { describe, expect, it } from "vitest";
import { pgTable, serial } from "drizzle-orm/pg-core";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { createLiveQuery, type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
import { createChannels, quoteIdent, quoteLiteral, tableAccessor, tableName } from "../src/shared/tables.js";
import { settle, tick } from "./helpers/time.js";

/** Reads `fn` through live() until the returned stop() is called. */
function observe<T>(fn: () => T) {
  const ctrl = new AbortController();
  const states: LiveState<T>[] = [];
  const done = (async () => {
    for await (const s of liveStream(fn, { signal: ctrl.signal })) states.push(s);
  })();
  return {
    states,
    async stop() {
      ctrl.abort();
      await done;
      await settle();
    },
  };
}

describe("tableName", () => {
  it("accepts names and Drizzle tables of any dialect", () => {
    expect(tableName("orders")).toBe("orders");
    expect(tableName(pgTable("pg_items", { id: serial("id") }))).toBe("pg_items");
    expect(tableName(sqliteTable("lite_items", { id: integer("id") }))).toBe("lite_items");
    expect(() => tableName({})).toThrow(TypeError);
  });

  it("quotes identifiers and literals", () => {
    expect(quoteIdent(`a"b`)).toBe(`"a""b"`);
    expect(quoteLiteral(`it's`)).toBe(`'it''s'`);
  });
});

describe("createChannels", () => {
  function setup() {
    const calls: string[] = [];
    const channels = createChannels({
      start: (name) => void calls.push(`start ${name}`),
      stop: (name) => void calls.push(`stop ${name}`),
    });
    return { calls, channels };
  }

  it("starts on the first reader, stops after the last, once per channel", async () => {
    const { calls, channels } = setup();
    expect(calls).toEqual([]);
    const a = observe(channels.channel("items"));
    const b = observe(channels.channel("items"));
    await settle();
    expect(calls).toEqual(["start items"]);
    expect(channels.active()).toEqual(["items"]);

    await a.stop();
    expect(calls).toEqual(["start items"]);
    await b.stop();
    expect(calls).toEqual(["start items", "stop items"]);
    expect(channels.active()).toEqual([]);

    const c = observe(channels.channel("items"));
    await settle();
    expect(calls).toEqual(["start items", "stop items", "start items"]);
    await c.stop();
  });

  it("forgets a channel after its last reader, and an accessor kept meanwhile still works", async () => {
    const { calls, channels } = setup();
    const kept = channels.channel("user:0");
    for (let i = 0; i < 50; i++) await observe(channels.channel(`user:${i}`)).stop();
    channels.channel("never read");
    channels.channel("read once, outside")();
    await settle();
    expect(channels.size).toBe(0);
    calls.length = 0;
    const a = observe(kept);
    const b = observe(channels.channel("user:0")); // the same channel for both
    await settle();
    channels.notify("user:0");
    await settle();
    for (const r of [a, b]) expect(r.states.at(-1)).toMatchObject({ status: "ready", value: 1 });
    expect(calls).toEqual(["start user:0"]);
    await a.stop();
    await b.stop();
    expect(channels.size).toBe(0);
  });

  it("keeps the channel of a reader that leaves while another comes", async () => {
    const { channels } = setup();
    const a = observe(channels.channel("x"));
    await settle();
    const stopping = a.stop();
    const b = observe(channels.channel("x"));
    await stopping;
    await settle();
    channels.notify("x");
    await settle();
    expect(channels.active()).toEqual(["x"]);
    expect(b.states.at(-1)).toMatchObject({ value: 1 });
    await b.stop();
    expect(channels.size).toBe(0);
  });

  it("notify() re-runs readers of that channel only, and is ignored without readers", async () => {
    const { channels } = setup();
    channels.notify("items"); // nobody reads it: no-op
    const items = observe(channels.channel("items"));
    const other = observe(channels.channel("other"));
    await settle();
    channels.notify("items");
    channels.notify("unknown");
    await settle();
    expect(items.states.map((s) => (s.status === "ready" ? s.value : s.status))).toEqual([0, 1]);
    expect(other.states.map((s) => (s.status === "ready" ? s.value : s.status))).toEqual([0]);
    await items.stop();
    await other.stop();
  });

  it("fail() reaches every reader; a failing start() reaches that channel", async () => {
    const channels = createChannels({
      start: (name) => (name === "broken" ? Promise.reject(new Error("no such channel")) : undefined),
      stop: () => {},
    });
    const ok = observe(channels.channel("ok"));
    const broken = observe(channels.channel("broken"));
    await settle();
    expect(broken.states.at(-1)).toMatchObject({ status: "error", error: { message: "no such channel" } });
    expect(ok.states.at(-1)).toMatchObject({ status: "ready", value: 0 });

    channels.fail(new Error("connection lost"));
    await settle();
    expect(ok.states.at(-1)).toMatchObject({ status: "error", error: { message: "connection lost" } });
    await ok.stop();
    await broken.stop();
  });

  it("recovers after fail(): recover() re-runs every reader, and so does a notification", async () => {
    const channels = createChannels({ start: () => {}, stop: () => {} });
    const a = observe(channels.channel("a"));
    const b = observe(channels.channel("b"));
    await settle();
    channels.fail(new Error("connection lost"));
    await settle();
    expect(a.states.at(-1)).toMatchObject({ status: "error", value: 0 });
    channels.recover();
    await settle();
    expect(a.states.at(-1)).toEqual({ status: "ready", value: 1, refreshing: false });
    expect(b.states.at(-1)).toEqual({ status: "ready", value: 1, refreshing: false });

    channels.fail(new Error("again"));
    await settle();
    channels.notify("a");
    await settle();
    expect(a.states.at(-1)).toEqual({ status: "ready", value: 2, refreshing: false });
    await a.stop();
    await b.stop();
  });

  it("a failure drops the notifications batched before it", async () => {
    const channels = createChannels({ start: () => {}, stop: () => {} }, { batch: 30 });
    const a = observe(channels.channel("a"));
    await settle();
    channels.notify("a");
    channels.fail(new Error("connection lost"));
    await settle(60);
    expect(a.states.at(-1)).toMatchObject({ status: "error", value: 0 });
    channels.notify("a"); // a notification after the failure does recover
    await settle(60);
    expect(a.states.at(-1)).toEqual({ status: "ready", value: 1, refreshing: false });
    await a.stop();
  });

  it("batch: a window that does not move, so a steady stream still flushes", async () => {
    const channels = createChannels({ start: () => {}, stop: () => {} }, { batch: 200 });
    const reads = observe(channels.channel("items"));
    await settle();
    // A notification every ~20 ms for 1 s: with a moving (debounce) window nothing would flush.
    const start = Date.now();
    let notifications = 0;
    while (Date.now() - start < 1000) {
      channels.notify("items");
      notifications++;
      await tick(20);
    }
    const elapsed = Date.now() - start;
    await settle(300);
    const flushes = reads.states.length - 1;
    expect(flushes).toBeGreaterThanOrEqual(3); // the stream keeps flushing
    expect(flushes).toBeLessThanOrEqual(Math.ceil(elapsed / 200) + 1); // at most one per window
    expect(flushes).toBeLessThan(notifications / 2);
    await reads.stop();
  });

  it("a channel first read inside a query outlives the runs of that query", async () => {
    const { calls, channels } = setup();
    let runs = 0;
    const query = createLiveQuery(async () => {
      channels.channel("items")();
      return ++runs;
    });
    const reader = observe(() => query());
    await settle();
    for (let i = 0; i < 5; i++) {
      channels.notify("items");
      await settle();
    }
    expect(runs).toBe(6);
    expect(reader.states.at(-1)).toMatchObject({ status: "ready", value: 6 });
    await reader.stop();
    expect(calls.at(-1)).toBe("stop items");
  });

  it("re-runs the readers once the source observes the channel", async () => {
    let observed!: () => void;
    const channels = createChannels({
      start: () => new Promise<void>((r) => (observed = r)),
      stop: () => {},
    });
    let stored = 1;
    const read = channels.channel("items");
    const reader = observe(() => (read(), stored));
    await settle();
    expect(reader.states.at(-1)).toMatchObject({ status: "ready", value: 1 });
    stored = 2; // written before the source observes the channel: not notified
    observed();
    await settle();
    expect(reader.states.at(-1)).toMatchObject({ status: "ready", value: 2 });
    await reader.stop();
  });

  for (const batch of [0, 10])
    for (const [name, startMs, queryMs] of [["faster", 5, 80], ["slower", 80, 5]] as const)
      it(`a source ${name} to start than the query re-runs it once (batch ${batch})`, async () => {
        const calls: string[] = [];
        const channels = createChannels(
          { start: () => (calls.push("start"), tick(startMs)), stop: () => void calls.push("stop") },
          { batch }
        );
        let runs = 0;
        const query = createLiveQuery(async () => {
          channels.channel("items")();
          const run = ++runs;
          await tick(queryMs);
          return run;
        });
        const reader = observe(() => query());
        await settle(500);
        expect(runs).toBe(2); // the first run, then one once observed
        expect(calls).toEqual(["start"]);
        expect(reader.states.at(-1)).toMatchObject({ status: "ready", value: 2 });

        channels.notify("items");
        await settle(200);
        expect(runs).toBe(3);
        expect(calls).toEqual(["start"]);
        await reader.stop();
        expect(calls).toEqual(["start", "stop"]);
      });

  it("changes during a run keep the channel observed, and make one more run", async () => {
    const { calls, channels } = setup();
    const runs: (() => void)[] = [];
    const query = createLiveQuery(() => {
      channels.channel("items")();
      const run = runs.length + 1;
      return new Promise<number>((resolve) => runs.push(() => resolve(run)));
    });
    const reader = observe(() => query());
    await settle();
    for (let i = 0; i < 3; i++) {
      channels.notify("items");
      await settle();
    }
    expect(calls).toEqual(["start items"]);
    expect(channels.active()).toEqual(["items"]);
    expect(runs).toHaveLength(1);
    runs[0]!();
    await settle();
    expect(runs).toHaveLength(2);
    runs[1]!();
    await settle();
    expect(runs).toHaveLength(2);
    expect(reader.states.at(-1)).toMatchObject({ status: "ready", value: 2 });

    channels.notify("items"); // still observed once idle
    await settle();
    expect(runs).toHaveLength(3);
    expect(calls).toEqual(["start items"]);
    await reader.stop(); // the last reader leaves during a run
    expect(calls).toEqual(["start items", "stop items"]);
  });

  it("a notification batched for readers that left does not reach the next ones", async () => {
    let starts = 0;
    const channels = createChannels(
      {
        start: () => (++starts === 1 ? Promise.resolve() : Promise.reject(new Error("LISTEN refused"))),
        stop: () => {},
      },
      { batch: 500 }
    );
    const first = observe(channels.channel("items"));
    await settle();
    await first.stop(); // its start is notified at the end of the batch window
    const second = observe(channels.channel("items"));
    await settle(700);
    expect(starts).toBe(2);
    expect(second.states.at(-1)).toMatchObject({ status: "error", error: { message: "LISTEN refused" } });
    await second.stop();
  });

  it("a source that failed while it started keeps its error", async () => {
    let observed!: () => void;
    const channels = createChannels({
      start: () => new Promise<void>((r) => (observed = r)),
      stop: () => {},
    });
    const reader = observe(channels.channel("items"));
    await settle();
    channels.fail(new Error("connection lost"));
    observed();
    await settle();
    expect(reader.states.at(-1)).toMatchObject({ status: "error", error: { message: "connection lost" } });
    await reader.stop();
  });

  it("tableAccessor() returns the table and tracks its channel", async () => {
    const { channels } = setup();
    const table = sqliteTable("lite_items", { id: integer("id") });
    const reads = observe(tableAccessor(table, channels.channel("lite_items")));
    await settle();
    expect(reads.states.at(-1)).toMatchObject({ status: "ready", value: table });
    await reads.stop();
  });
});
