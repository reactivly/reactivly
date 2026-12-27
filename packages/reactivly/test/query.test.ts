import { describe, expect, it } from "vitest";
import { createEffect, createMemo, createRoot, createSignal } from "@solidjs/signals";
import { createLiveQuery, type LiveQueryOptions, type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
import { settle, tick, until } from "./helpers/time.js";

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
      liveStream(() => double(), { signal: ctrl.signal }),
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
    const a = collect(liveStream(() => query(1), { signal: ctrl.signal }));
    const b = collect(liveStream(() => query(1), { signal: ctrl.signal }));
    const c = collect(liveStream(() => query(2), { signal: ctrl.signal }));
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
      liveStream(() => query({ min: 1, max: 5 }), { signal: ctrl.signal }),
    );
    const b = collect(
      liveStream(() => query({ max: 5, min: 1 }), { signal: ctrl.signal }),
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
      liveStream(() => query(1), { signal: ctrl.signal }),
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
      liveStream(() => query(3), { signal: AbortSignal.timeout(1000) }),
    );
    const ctrl = new AbortController();
    const { states, done } = collect(
      liveStream(() => query(arg()), { signal: ctrl.signal }),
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
      liveStream(() => query(), { signal: ctrl.signal }),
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
      liveStream(() => query(), { signal: ctrl.signal }),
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
    const a = collect(liveStream(() => query(), { signal: first.signal }));
    await settle();
    first.abort();
    await a.done;
    await settle();
    expect(runs).toBe(1);
    setN(1); // no reader: nothing runs
    await settle();
    expect(runs).toBe(1);
    const second = new AbortController();
    const b = collect(liveStream(() => query(), { signal: second.signal }));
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
      liveStream(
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
    const { states, done } = collect(liveStream(() => list().length, { signal: ctrl.signal }));
    await settle(15);
    ctrl.abort();
    await done;
    expect(states).toEqual([{ status: "loading" }, ready(2)]);
  });

  describe("retry", () => {
    /** A query over a signal, whose runs fail as told; reads it through live(). */
    function failing(retry: LiveQueryOptions["retry"]) {
      const [n, setN] = createSignal(0);
      const state = { fail: undefined as string | undefined, times: Infinity, runs: [] as number[] };
      const query = createLiveQuery(
        async () => {
          const value = n();
          state.runs.push(performance.now());
          await tick(1);
          if (state.fail && state.times-- > 0) throw new Error(state.fail);
          return value;
        },
        { retry },
      );
      const ctrl = new AbortController();
      const { states, done } = collect(liveStream(() => query(), { signal: ctrl.signal }));
      return { state, setN, states, stop: () => (ctrl.abort(), done) };
    }

    it("readers keep the last value while the query is retried, later and later", async () => {
      const { state, setN, states, stop } = failing({ minDelay: 40, maxDelay: 80 });
      await until(() => states.at(-1)?.status === "ready");
      state.fail = "down";
      state.times = 4;
      state.runs.length = 0;
      setN(1);
      await until(() => state.runs.length === 5);
      await settle(100);
      await stop();
      const gaps = state.runs.slice(1).map((t, i) => t - state.runs[i]!);
      expect(state.runs).toHaveLength(5); // no more once it worked
      expect(gaps[0]).toBeGreaterThan(25);
      expect(gaps[1]).toBeGreaterThan(55);
      expect(gaps[3]).toBeLessThan(200); // capped (80 ms ±25%, and slow timers)
      expect(states).toEqual([{ status: "loading" }, ready(0), ready(1)]);
    });

    it("stays loading without a first value", async () => {
      const { state, states, stop } = failing(true);
      state.fail = "down";
      state.times = 1;
      await until(() => states.at(-1)?.status === "ready");
      await stop();
      expect(state.runs).toHaveLength(2);
      expect(states).toEqual([{ status: "loading" }, ready(0)]);
    });

    it("a change meanwhile runs it at once", async () => {
      const { state, setN, states, stop } = failing({ minDelay: 60_000 });
      state.fail = "down";
      await until(() => state.runs.length === 1);
      await settle(10);
      state.fail = undefined;
      setN(5);
      await until(() => states.at(-1)?.status === "ready");
      await stop();
      expect(states.at(-1)).toEqual(ready(5));
      expect(state.runs).toHaveLength(2);
    });

    it("gives a final refusal at once, without retrying", async () => {
      const { state, setN, states, stop } = failing({
        minDelay: 5,
        when: (e) => (e as Error).message !== "forbidden",
      });
      await until(() => states.at(-1)?.status === "ready");
      state.fail = "forbidden";
      setN(1);
      await until(() => states.at(-1)?.status === "error");
      await settle(50);
      expect(state.runs).toHaveLength(2);
      expect(states.at(-1)).toEqual({ status: "error", error: { message: "forbidden" }, value: 0 });
      state.fail = undefined;
      setN(2);
      await until(() => states.at(-1)?.status === "ready");
      await stop();
    });

    it("gives the error after `attempts` failures, and still recovers", async () => {
      const { state, states, stop } = failing({ minDelay: 40, maxDelay: 40, attempts: 2 });
      state.fail = "down";
      let runs = 0; // when the error came: the attempts go on
      await until(() => states.at(-1)?.status === "error" && (runs ||= state.runs.length) > 0);
      expect(runs).toBe(2);
      await until(() => state.runs.length > 4);
      state.fail = undefined;
      await until(() => states.at(-1)?.status === "ready");
      await stop();
    });

    it("stops with the last reader", async () => {
      const { state, stop } = failing({ minDelay: 20 });
      state.fail = "down";
      await until(() => state.runs.length === 2);
      await settle(5);
      await stop();
      const { length } = state.runs;
      await settle(150);
      expect(state.runs).toHaveLength(length);
    });

    it("a `when` that throws gives the error of the query", async () => {
      const { state, states, stop } = failing({
        when: () => {
          throw new Error("bug");
        },
      });
      state.fail = "down";
      await until(() => states.at(-1)?.status === "error");
      await stop();
      expect(states.at(-1)).toEqual({ status: "error", error: { message: "down" } });
    });
  });

  // The pattern of docs/server.md for a result that changes without a notification.
  it("runs again at each tick of a signal, once for all its readers, while there are some", async () => {
    const [clock, setClock] = createSignal(0);
    const timer = setInterval(() => setClock((n) => n + 1), 30);
    let runs = 0;
    const query = createLiveQuery(async () => (clock(), await tick(1), ++runs));
    const ctrl = new AbortController();
    const a = collect(liveStream(() => query(), { signal: ctrl.signal }));
    const b = collect(liveStream(() => query(), { signal: ctrl.signal }));
    try {
      await until(() => Math.min(a.states.length, b.states.length) >= 4);
      ctrl.abort();
      await Promise.all([a.done, b.done]);
      const first = [{ status: "loading" }, ready(1), ready(2), ready(3)];
      expect(a.states.slice(0, 4)).toEqual(first);
      expect(b.states.slice(0, 4)).toEqual(first);
      await settle();
      const [before, ticks] = [runs, clock()];
      await until(() => clock() >= ticks + 3);
      expect(runs).toBe(before); // no reader: no run
    } finally {
      clearInterval(timer);
    }
  });

  it("a run with the same content changes nothing for its readers, nor for a query reading it", async () => {
    const [version, setVersion] = createSignal(0);
    const [names, setNames] = createSignal(["a", "b"]);
    const rows = createLiveQuery(async () => {
      version();
      return names().map((name) => ({ name, at: new Date(0) })); // new objects, as from a database
    });
    let outer = 0;
    const count = createLiveQuery(async () => {
      outer++;
      return rows()?.length;
    });
    const ctrl = new AbortController();
    const a = collect(liveStream(() => rows(), { signal: ctrl.signal }));
    const b = collect(liveStream(() => count(), { signal: ctrl.signal }));
    await settle(5);
    const sent = a.states.length;
    const runs = outer;
    for (let v = 1; v <= 3; v++) {
      setVersion(v);
      await settle();
    }
    expect(a.states).toHaveLength(sent);
    expect(outer).toBe(runs);
    setNames(["a", "c"]);
    await settle();
    ctrl.abort();
    await Promise.all([a.done, b.done]);
    expect(a.states).toHaveLength(sent + 1);
    expect(a.states.at(-1)).toEqual(ready(["a", "c"].map((name) => ({ name, at: new Date(0) }))));
    expect(outer).toBe(runs + 1);
  });

  it("a result that cannot be compared is a new one", async () => {
    const [id, setId] = createSignal(1);
    const query = createLiveQuery(async () => {
      const current = id();
      return {
        get detail(): string {
          throw new Error("unused");
        },
        id: current,
      };
    });
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => query()?.id, { signal: ctrl.signal }));
    await settle();
    setId(2);
    await settle();
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual(ready(2));
  });

  it("an object changed in place is still sent, even though it equals itself", async () => {
    const player = { x: 0 };
    const [version, setVersion] = createSignal(0);
    const players = createLiveQuery(() => (version(), [player]));
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => players(), { signal: ctrl.signal }));
    await settle();
    const sent = states.length;
    player.x = 1;
    setVersion(1);
    await settle();
    ctrl.abort();
    await done;
    expect(states).toHaveLength(sent + 1);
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
