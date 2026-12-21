import { describe, expect, it } from "vitest";
import { createEffect, createMemo, createRoot, createSignal } from "@solidjs/signals";
import { createLiveQuery, live, type LiveState } from "../src/index.js";
import { settle, tick } from "./helpers/time.js";

function collect<T>(gen: AsyncGenerator<LiveState<T>>) {
  const states: LiveState<T>[] = [];
  const done = (async () => {
    for await (const s of gen) states.push(s);
  })();
  return { states, done };
}

const ready = <T>(value: T, refreshing = false): LiveState<T> => ({
  status: "ready",
  value,
  refreshing,
});

/** A deferred run: resolves when the test says so. */
function controlled() {
  const runs: { arg: number; version: number; resolve: () => void }[] = [];
  const [version, setVersion] = createSignal(0);
  const query = createLiveQuery((arg: number) => {
    const v = version();
    return new Promise<string>((resolve) => {
      runs.push({ arg, version: v, resolve: () => resolve(`${arg}@${v}`) });
    });
  });
  return { runs, version, setVersion, query };
}

describe("createLiveQuery", () => {
  it("loads, then re-runs when a read before the first await changes", async () => {
    const [n, setN] = createSignal(1);
    let runs = 0;
    const double = createLiveQuery(async () => {
      const value = n();
      runs++;
      await tick(5);
      return value * 2;
    });
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(() => double(), { signal: ctrl.signal }),
    );
    await settle(15);
    setN(2);
    await settle(15);
    ctrl.abort();
    await done;
    // A re-run caused by a change is not "refreshing": only the new value is sent.
    expect(states).toEqual([{ status: "loading" }, ready(2), ready(4)]);
    expect(runs).toBe(2);
  });

  it("shares one run between the readers of the same arguments", async () => {
    const { runs, query } = controlled();
    const ctrl = new AbortController();
    const a = collect(live(() => query(1), { signal: ctrl.signal }));
    const b = collect(live(() => query(1), { signal: ctrl.signal }));
    const c = collect(live(() => query(2), { signal: ctrl.signal }));
    await settle();
    expect(runs.map((r) => r.arg)).toEqual([1, 2]);
    for (const r of runs) r.resolve();
    await settle();
    ctrl.abort();
    await Promise.all([a.done, b.done, c.done]);
    expect(a.states.at(-1)).toEqual(ready("1@0"));
    expect(b.states.at(-1)).toEqual(ready("1@0"));
    expect(c.states.at(-1)).toEqual(ready("2@0"));
  });

  it("compares object arguments by content, whatever the key order", async () => {
    let runs = 0;
    const query = createLiveQuery(
      async (filter: { min: number; max: number }) => {
        runs++;
        return filter.max - filter.min;
      },
    );
    const ctrl = new AbortController();
    const a = collect(
      live(() => query({ min: 1, max: 5 }), { signal: ctrl.signal }),
    );
    const b = collect(
      live(() => query({ max: 5, min: 1 }), { signal: ctrl.signal }),
    );
    await settle();
    ctrl.abort();
    await Promise.all([a.done, b.done]);
    expect(runs).toBe(1);
    expect(b.states.at(-1)).toEqual(ready(4));
  });

  it("never drops a run in flight: it publishes, then one run takes every change since", async () => {
    const { runs, setVersion, query } = controlled();
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(() => query(1), { signal: ctrl.signal }),
    );
    await settle();
    runs[0]!.resolve();
    await settle();
    setVersion(1); // starts run 2
    await settle();
    setVersion(2); // while run 2 is in flight: merged
    await settle();
    setVersion(3);
    await settle();
    expect(runs.map((r) => r.version)).toEqual([0, 1]);
    runs[1]!.resolve(); // published, then one more run with the latest version
    await settle();
    expect(runs.map((r) => r.version)).toEqual([0, 1, 3]);
    runs[2]!.resolve();
    await settle();
    ctrl.abort();
    await done;
    expect(states).toEqual([
      { status: "loading" },
      ready("1@0"),
      ready("1@1"),
      ready("1@3"),
    ]);
  });

  it("keeps the previous value as refreshing when the reader moves to arguments not loaded yet", async () => {
    const { runs, query } = controlled();
    const [arg, setArg] = createSignal(1);
    const other = collect(
      live(() => query(3), { signal: AbortSignal.timeout(1000) }),
    );
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(() => query(arg()), { signal: ctrl.signal }),
    );
    await settle();
    for (const r of runs) r.resolve();
    await settle();
    setArg(2); // not loaded: the previous value, refreshing
    await settle();
    runs.find((r) => r.arg === 2)!.resolve();
    await settle();
    setArg(3); // already loaded by another reader: at once
    await settle();
    ctrl.abort();
    await done;
    expect(states).toEqual([
      { status: "loading" },
      ready("1@0"),
      ready("1@0", true),
      ready("2@0"),
      ready("3@0"),
    ]);
    void other;
  });

  it("reports an error with the last value, and recovers on the next change", async () => {
    const [n, setN] = createSignal(1);
    const query = createLiveQuery(async () => {
      const value = n();
      await tick(1);
      if (value === 2) throw new Error("boom");
      return value;
    });
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(() => query(), { signal: ctrl.signal }),
    );
    await settle(10);
    setN(2);
    await settle(10);
    setN(3);
    await settle(10);
    ctrl.abort();
    await done;
    expect(states).toEqual([
      { status: "loading" },
      ready(1),
      { status: "error", error: { message: "boom" }, value: 1 },
      ready(3),
    ]);
  });

  it("reports an error thrown before the first await", async () => {
    const query = createLiveQuery((): Promise<number> => {
      throw new Error("sync");
    });
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(() => query(), { signal: ctrl.signal }),
    );
    await settle();
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual({
      status: "error",
      error: { message: "sync" },
    });
  });

  it("stops when its last reader leaves, and starts again on the next read", async () => {
    const [n, setN] = createSignal(0);
    let runs = 0;
    const query = createLiveQuery(async () => {
      n();
      runs++;
      return runs;
    });
    const first = new AbortController();
    const a = collect(live(() => query(), { signal: first.signal }));
    await settle();
    first.abort();
    await a.done;
    await settle();
    expect(runs).toBe(1);
    setN(1); // no reader: nothing runs
    await settle();
    expect(runs).toBe(1);
    const second = new AbortController();
    const b = collect(live(() => query(), { signal: second.signal }));
    await settle();
    second.abort();
    await b.done;
    expect(runs).toBe(2);
    expect(b.states.at(-1)).toEqual(ready(2));
  });

  it("composes with Solid: a memo over a live query loads, follows it, and releases it", async () => {
    const [n, setN] = createSignal(1);
    let runs = 0;
    const query = createLiveQuery(async (factor: number) => {
      const value = n();
      runs++;
      await tick(5);
      return value * factor;
    });
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(
        () => createRoot(() => createMemo(() => query(10) + 1))(),
        { signal: ctrl.signal },
      ),
    );
    await settle(15);
    setN(2);
    await settle(15);
    ctrl.abort();
    await done;
    expect(states.filter((s) => s.status === "ready" && !s.refreshing)).toEqual([ready(11), ready(21)]);
    await settle();
    setN(3); // no reader left: nothing runs
    await settle(15);
    expect(runs).toBe(2);
  });

  it("composes with Solid outside live: a memo read by an effect", async () => {
    const query = createLiveQuery(async (x: number) => {
      await tick(5);
      return x * 2;
    });
    const seen: number[] = [];
    const dispose = createRoot((dispose) => {
      const doubled = createMemo(() => query(4));
      createEffect(doubled, (v) => void seen.push(v));
      return dispose;
    });
    await settle(15);
    dispose();
    expect(seen).toEqual([8]);
  });

  it("loads when the read transforms the value (no error before the first value)", async () => {
    const list = createLiveQuery(async () => {
      await tick(5);
      return ["a", "b"];
    });
    const ctrl = new AbortController();
    const { states, done } = collect(live(() => list().length, { signal: ctrl.signal }));
    await settle(15);
    ctrl.abort();
    await done;
    expect(states).toEqual([{ status: "loading" }, ready(2)]);
  });

  it("must be declared outside any root", () => {
    expect(() => createRoot(() => createLiveQuery(async () => 1))).toThrow(
      /module level/,
    );
  });

  it("refuses arguments that do not compare by content", () => {
    const query = createLiveQuery(async (arg: never) => (void arg, 1));
    expect(() => query((() => 1) as never)).toThrow(/plain values/);
    expect(() => query(new Date() as never)).toThrow(/plain values/);
  });
});
