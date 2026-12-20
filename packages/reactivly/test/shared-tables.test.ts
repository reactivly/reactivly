import { describe, expect, it } from "vitest";
import { pgTable, serial } from "drizzle-orm/pg-core";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { live, type LiveState } from "../src/index.js";
import { createChannels, quoteIdent, quoteLiteral, tableAccessor, tableName } from "../src/shared/tables.js";
import { settle } from "./helpers/time.js";

/** Reads `fn` through live() until the returned stop() is called. */
function observe<T>(fn: () => T) {
  const ctrl = new AbortController();
  const states: LiveState<T>[] = [];
  const done = (async () => {
    for await (const s of live(fn, { signal: ctrl.signal })) states.push(s);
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

  it("tableAccessor() returns the table and tracks its channel", async () => {
    const { channels } = setup();
    const table = sqliteTable("lite_items", { id: integer("id") });
    const reads = observe(tableAccessor(table, channels.channel("lite_items")));
    await settle();
    expect(reads.states.at(-1)).toMatchObject({ status: "ready", value: table });
    await reads.stop();
  });
});
