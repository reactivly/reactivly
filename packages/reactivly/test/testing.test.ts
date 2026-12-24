import { createSignal } from "@solidjs/signals";
import { initTRPC } from "@trpc/server";
import { pgTable, serial, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { createLiveQuery, liveStream, type LiveUpdate } from "../src/index.js";
import type { MysqlListener } from "../src/mysql/index.js";
import type { PgListener } from "../src/pg/index.js";
import type { SqliteListener } from "../src/sqlite/index.js";
import { createTestSource, watchLive } from "../src/testing/index.js";
import { settle } from "./helpers/time.js";

const messages = pgTable("messages", { id: serial("id"), ownerId: text("owner_id") });

describe("createTestSource", () => {
  it("replaces a listener: change, fail, recover", async () => {
    const source = createTestSource();
    const listener: PgListener & MysqlListener & SqliteListener = source; // the types agree
    const rows = ["a"];
    const query = createLiveQuery(async () => (listener.table(messages)(), [...rows]));
    const list = watchLive(() => query());
    expect(await list.next()).toEqual(["a"]);
    rows.push("b");
    source.change("messages"); // by name or by table
    expect(await list.next()).toEqual(["a", "b"]);
    source.change("other");
    await expect(list.next(undefined, 50)).rejects.toThrow(/No new value after 50 ms \(last state: .*"b"/);
    await list.stop();
    expect(source.stats()).toEqual({ channels: 0, reconnects: 0 });
  });

  it("channels, failures", async () => {
    const source = createTestSource();
    const jobs = watchLive(source.channel("jobs"));
    expect(await jobs.next()).toBe(0);
    source.notify("jobs");
    expect(await jobs.next()).toBe(1);
    source.fail(new Error("down"));
    await expect(jobs.next()).rejects.toThrow(/down/);
    expect(jobs.state).toMatchObject({ status: "error", value: 1 });
    source.recover();
    expect(await jobs.next()).toBe(2);
    await jobs.stop();
  });

  it("a reader that comes while the source is down gets the error", async () => {
    const source = createTestSource();
    const read = () => source.channel("a")();
    source.fail(new Error("down"));
    const watched = watchLive(read);
    expect(await watched.nextState((s) => s.status === "error")).toMatchObject({ error: { message: "down" } });
    source.recover();
    await watched.next();
    const later = watchLive(() => source.channel("b")());
    await later.next();
    await settle(5);
    expect(later.states.some((s) => s.status === "error")).toBe(false);
    await watched.stop();
    await later.stop();
  });

  it("recover() right after a reader came leaves it no error", async () => {
    // At each step between the first read and the end of the start of the channel.
    for (let steps = 0; steps < 8; steps++) {
      const source = createTestSource();
      source.fail(new Error("down"));
      const watched = watchLive(() => source.channel("a")());
      for (let i = 0; i < steps; i++) await Promise.resolve();
      source.recover();
      await settle(5);
      expect(watched.state).toMatchObject({ status: "ready" });
      await watched.stop();
    }
  });

  it("targets the readers of a value, as the PostgreSQL listener", async () => {
    const source = createTestSource();
    const runs = { ann: 0, bob: 0, all: 0 };
    const mine = createLiveQuery(async (who: "ann" | "bob") => {
      source.table(messages, { by: messages.ownerId, value: who })();
      return ++runs[who];
    });
    const every = createLiveQuery(async () => (source.table(messages)(), ++runs.all));
    const ann = watchLive(() => mine("ann"));
    const bob = watchLive(() => mine("bob"));
    const all = watchLive(() => every());
    await Promise.all([ann.next(), bob.next(), all.next()]);
    source.change(messages, { by: "owner_id", value: "ann" });
    await Promise.all([ann.next(), all.next()]);
    expect(runs).toEqual({ ann: 2, bob: 1, all: 2 });
    source.change(messages);
    await Promise.all([ann.next(), bob.next(), all.next()]);
    expect(runs).toEqual({ ann: 3, bob: 2, all: 3 });
    await Promise.all([ann.stop(), bob.stop(), all.stop()]);
  });
});

describe("watchLive", () => {
  it("gives each value once, even those received before next()", async () => {
    const [n, setN] = createSignal(1);
    const w = watchLive(n);
    await w.next();
    for (const value of [2, 3, 4]) {
      setN(value);
      await new Promise((r) => setTimeout(r));
    }
    expect(await w.next()).toBe(2);
    expect(await w.next((v) => v > 3)).toBe(4);
    const pending = w.next();
    await w.stop();
    await expect(pending).rejects.toThrow(/ended/);
  });

  it("waits for states", async () => {
    const query = createLiveQuery(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("no");
    });
    const w = watchLive(() => query());
    expect(await w.nextState()).toEqual({ status: "loading" });
    expect(await w.nextState((s) => s.status === "error")).toEqual({ status: "error", error: { message: "no" } });
    await w.stop();
  });

  it("follows the stream of a procedure, patches applied", async () => {
    const [rows, setRows] = createSignal([{ id: 1 }, { id: 2 }]);
    const t = initTRPC.create();
    const router = t.router({
      rows: t.procedure.subscription(async function* ({ signal }) {
        yield* liveStream(rows, { signal, patch: "id" });
      }),
    });
    const ctrl = new AbortController();
    const caller = router.createCaller({}, { signal: ctrl.signal });
    const w = watchLive((await caller.rows()) as AsyncIterable<LiveUpdate<{ id: number }[]>>);
    await w.next();
    setRows((r) => [...r, { id: 3 }]);
    expect(await w.next()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    ctrl.abort();
    await w.stop();
  });
});
