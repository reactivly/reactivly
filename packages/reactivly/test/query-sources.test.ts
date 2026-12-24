// What a live query reads can be not loaded yet (a file, an async memo, another live query), or down.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemo, createRoot, createSignal } from "@solidjs/signals";
import { afterEach, describe, expect, it } from "vitest";
import { watchFile } from "../src/fs/index.js";
import { createLiveQuery, liveStats, type LiveState } from "../src/index.js";
import { createTestSource, watchLive } from "../src/testing/index.js";
import { settle, tick, until } from "./helpers/time.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function follow<T>(read: () => T) {
  const watched = watchLive(read);
  cleanups.push(() => watched.stop());
  return watched;
}
const loading = { status: "loading" };
const ready = <T>(value: T): LiveState<T> => ({ status: "ready", value, refreshing: false });
const down = (value?: unknown) => ({ status: "error", error: { message: "down" }, ...(value === undefined ? {} : { value }) });

describe("a live query reading something not loaded yet", () => {
  for (const kind of ["async", "plain"] as const) {
    const query = <T>(fn: () => T) => (kind === "async" ? createLiveQuery(async () => fn()) : createLiveQuery(() => fn()));

    it(`waits for a file (${kind} function)`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "reactivly-query-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const path = join(dir, "a.txt");
      await writeFile(path, "a");
      const file = watchFile(path);
      const watched = follow(query(() => file()));
      expect(await watched.next()).toBe("a");
      await writeFile(path, "b");
      expect(await watched.next((v) => v === "b")).toBe("b");
      expect(watched.states[0]).toEqual(loading);
      expect(watched.states.every((s) => s.status !== "error")).toBe(true);
    });

    it(`waits for another live query (${kind} function)`, async () => {
      const source = createTestSource();
      let n = 0;
      const inner = createLiveQuery(async () => (source.table("items")(), await tick(5), ++n));
      const watched = follow(query(() => inner() * 10));
      expect(await watched.next()).toBe(10);
      source.change("items");
      expect(await watched.next()).toBe(20);
      expect(watched.states).toEqual([loading, ready(10), ready(20)]);
    });
  }

  it("is neither an error nor a retry, and a change meanwhile runs it at once", async () => {
    let give!: (value: string) => void;
    const slow = createRoot(() => createMemo(() => new Promise<string>((resolve) => (give = resolve)), { lazy: true }));
    const [n, setN] = createSignal(0);
    let runs = 0;
    const query = createLiveQuery(async () => (runs++, `${n()} ${n() === 1 ? "short" : slow()}`), { retry: { minDelay: 1 } });
    const before = liveStats();
    const watched = follow(() => query());
    await settle(50);
    expect(runs).toBe(2); // called once more, up to that read, to wait for it: then nothing
    setN(1);
    expect(await watched.next()).toBe("1 short");
    setN(2);
    await settle(20);
    expect(watched.state).toEqual(ready("1 short")); // the last value, until `slow` is there
    give("long");
    expect(await watched.next()).toBe("2 long");
    expect(runs).toBe(6);
    expect(liveStats().errors).toBe(before.errors);
    expect(liveStats().retries).toBe(before.retries);
  });

  it("gives the error of a file that is missing, then its content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reactivly-query-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "a.txt");
    const file = watchFile(path, { reconnect: { minDelay: 20 } });
    const watched = follow(createLiveQuery(async () => file()));
    const state = await watched.nextState((s) => s.status === "error");
    expect(state).toMatchObject({ error: { message: expect.stringContaining("ENOENT") } });
    await writeFile(path, "a");
    expect(await watched.nextState((s) => s.status === "ready" && s.value === "a")).toEqual(ready("a"));
  });

  it("stops waiting with its last reader", async () => {
    let give!: (value: string) => void;
    const slow = createRoot(() => createMemo(() => new Promise<string>((resolve) => (give = resolve))));
    let runs = 0;
    const query = createLiveQuery(async () => (runs++, slow()));
    const { queries } = liveStats();
    const watched = watchLive(() => query());
    await settle(10);
    await watched.stop();
    await settle(10);
    give("late");
    await settle(10);
    expect(runs).toBe(2);
    expect(liveStats().queries).toBe(queries);
  });
});

describe("a live query whose source is down", () => {
  function numbers(options?: Parameters<typeof createLiveQuery>[1]) {
    const source = createTestSource();
    let n = 0;
    const query = createLiveQuery(async () => (source.table("items")(), await tick(2), ++n), options);
    return { source, watched: follow(() => query()), runs: () => n };
  }

  it("gives the error with the last value, then a fresh one", async () => {
    const { source, watched } = numbers();
    await watched.next();
    source.fail(new Error("down"));
    await watched.nextState((s) => s.status === "error");
    await settle(30);
    source.recover();
    expect(await watched.next()).toBe(2);
    source.change("items");
    expect(await watched.next()).toBe(3);
    source.fail(new Error("down"));
    await watched.nextState((s) => s.status === "error");
    source.recover();
    expect(await watched.next()).toBe(4);
    expect(watched.states).toEqual([loading, ready(1), down(1), ready(2), ready(3), down(3), ready(4)]);
  });

  it("keeps the last value with retry, and runs again when the source is back", async () => {
    const { source, watched } = numbers({ retry: { minDelay: 5, maxDelay: 5 } });
    await watched.next();
    source.fail(new Error("down"));
    await settle(40);
    source.recover();
    expect(await watched.next()).toBe(2);
    expect(watched.states).toEqual([loading, ready(1), ready(2)]);
  });

  it("with retry.when returning false, gives the error at once", async () => {
    const { source, watched } = numbers({ retry: { when: () => false } });
    await watched.next();
    source.fail(new Error("down"));
    await watched.nextState((s) => s.status === "error");
    source.recover();
    expect(await watched.next()).toBe(2);
  });

  /** Runs that end when the test says so. */
  function held(options?: Parameters<typeof createLiveQuery>[1]) {
    const source = createTestSource();
    const runs: (() => void)[] = [];
    const query = createLiveQuery(
      () => (source.table("items")(), new Promise<number>((r) => { const n = runs.length + 1; runs.push(() => r(n)); })),
      options
    );
    return { source, runs, watched: follow(() => query()) };
  }

  it("failing during a run: the error comes at once, the value of that run is not given", async () => {
    const { source, runs, watched } = held();
    await until(() => runs.length === 1);
    source.fail(new Error("down"));
    await watched.nextState((s) => s.status === "error");
    runs[0]!();
    await settle(10);
    expect(watched.states.some((s) => s.status === "ready")).toBe(false);
    source.recover();
    await until(() => runs.length === 2);
    runs[1]!();
    expect(await watched.next()).toBe(2);
  });

  it("failing during a run, with retry: readers see values only", async () => {
    const { source, runs, watched } = held({ retry: { minDelay: 5, maxDelay: 5 } });
    await until(() => runs.length === 1);
    source.fail(new Error("down"));
    await settle(10);
    runs[0]!();
    expect(await watched.next()).toBe(1);
    source.recover();
    await until(() => runs.length === 2);
    runs[1]!();
    expect(await watched.next()).toBe(2);
    expect(watched.states).toEqual([loading, ready(1), ready(2)]);
  });
});
