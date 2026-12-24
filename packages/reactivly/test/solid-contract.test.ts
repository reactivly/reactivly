// Contract tests: the @solidjs/signals behaviours Reactivly relies on, on Node.
// If an upgrade of Solid breaks one of these, Reactivly's assumptions must be revisited.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  $PROXY,
  createEffect,
  createErrorBoundary,
  createLoadingBoundary,
  createMemo,
  createProjection,
  createReaction,
  createRoot,
  createSignal,
  createStore,
  deep,
  flush,
  isPending,
  onCleanup,
  snapshot,
} from "@solidjs/signals";
import { settle, tick } from "./helpers/time.js";

let warn: MockInstance;
beforeEach(() => {
  warn = vi.spyOn(console, "warn");
});
afterEach(() => {
  warn.mockRestore();
});

describe("Solid 2 contract", () => {
  it("module-level signals and memos work outside any root, without warnings", () => {
    const [count, setCount] = createSignal(1);
    const double = createMemo(() => count() * 2);
    expect(double()).toBe(2);
    setCount(2);
    flush();
    expect(double()).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a reaction whose re-run throws keeps its dependencies, and does not fire", async () => {
    const [count, setCount] = createSignal(0);
    let observed = 0;
    let released = 0;
    const source = createMemo(() => (onCleanup(() => released++), observed++, 1), { lazy: true });
    let fired = 0;
    let passes = 0;
    let keep = true;
    const dispose = createRoot((d) => {
      const track = createReaction({ effect: () => void fired++, error: () => {} });
      track(() => {
        if (passes++ && keep) throw new Error("keep");
        if (passes === 1) return void [count(), source()];
      });
      return d;
    });
    await settle();
    setCount(1);
    await settle();
    setCount(2); // still a dependency after a first re-run that threw
    await settle();
    expect(passes).toBe(3);
    expect([fired, observed, released]).toEqual([0, 1, 0]);
    keep = false; // a re-run that reads nothing releases them, and fires
    setCount(3);
    await settle();
    expect([fired, released]).toEqual([1, 1]);
    dispose();
  });

  it("lazy memo: computed on first observer, stops after the last one leaves", async () => {
    const [count, setCount] = createSignal(1);
    let runs = 0;
    const lazy = createMemo(() => (runs++, count()), { lazy: true });
    expect(runs).toBe(0);

    const seen: number[] = [];
    const dispose = createRoot((dispose) => {
      createEffect(lazy, (v) => void seen.push(v));
      return dispose;
    });
    await settle();
    setCount(2);
    await settle();
    expect(seen).toEqual([1, 2]);
    expect(runs).toBe(2);

    dispose();
    setCount(3);
    await settle();
    expect(runs).toBe(2);
  });

  it("non-lazy memo is computed eagerly", () => {
    let runs = 0;
    createRoot(() => {
      createMemo(() => (runs++, 1));
    });
    expect(runs).toBe(1);
  });

  it("superseded async run: onCleanup fires, its rejection is swallowed, only the last value lands", async () => {
    const [id, setId] = createSignal(1);
    const aborted: number[] = [];
    const seen: unknown[] = [];
    const errors: unknown[] = [];
    createRoot(() => {
      const data = createMemo(async () => {
        const current = id();
        const ctrl = new AbortController();
        onCleanup(() => {
          aborted.push(current);
          ctrl.abort();
        });
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 20);
          ctrl.signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(ctrl.signal.reason);
          });
        });
        return current;
      });
      createEffect(data, {
        effect: (v) => void seen.push(v),
        error: (e) => void errors.push(e),
      });
    });
    await tick(5);
    setId(2);
    flush();
    await tick(5);
    setId(3);
    await settle(50);
    expect(aborted).toEqual([1, 2]);
    expect(seen).toEqual([3]);
    expect(errors).toEqual([]);
  });

  it("async memos chain by reading each other synchronously", async () => {
    const [id, setId] = createSignal(1);
    const seen: unknown[] = [];
    createRoot(() => {
      const user = createMemo(async () => {
        const i = id();
        await tick(5);
        return { name: `u${i}` };
      });
      const posts = createMemo(async () => {
        const u = user();
        await tick(5);
        return `posts of ${u.name}`;
      });
      createEffect(posts, (v) => void seen.push(v));
    });
    await settle(30);
    setId(2);
    await settle(30);
    expect(seen).toEqual(["posts of u1", "posts of u2"]);
  });

  it("isPending is true while a refetch is in flight, the old value stays readable", async () => {
    const [id, setId] = createSignal(1);
    const states: unknown[] = [];
    createRoot(() => {
      const data = createMemo(async () => {
        const i = id();
        await tick(10);
        return i;
      });
      createEffect(
        () => ({ pending: isPending(data), value: data() }),
        (v) => void states.push(v)
      );
    });
    await settle(20);
    setId(2);
    await settle(20);
    expect(states).toEqual([
      { pending: false, value: 1 },
      { pending: true, value: 1 },
      { pending: false, value: 2 },
    ]);
  });

  it("error boundary around a loading boundary created once: loading → ready/refreshing → error → recovery", async () => {
    const [n, setN] = createSignal(1);
    const log: string[] = [];
    createRoot(() => {
      const data = createMemo(async () => {
        const v = n();
        await tick(5);
        if (v === 2) throw new Error("boom");
        return v;
      });
      const loading = createLoadingBoundary(
        () => `ready:${data()}${isPending(data) ? ":refreshing" : ""}`,
        () => "loading"
      );
      const view = createErrorBoundary(
        () => loading(),
        (err) => `error:${(err() as Error).message}`
      );
      createEffect(view, (v) => void log.push(v));
    });
    for (const v of [null, 4, 2, 3]) {
      if (v !== null) setN(v);
      await settle(20);
    }
    // Consecutive duplicates are possible (refreshing emitted twice): dedupe before comparing.
    const states = log.filter((s, i) => s !== log[i - 1]);
    expect(states).toEqual([
      "loading",
      "ready:1",
      "ready:1:refreshing",
      "ready:4",
      "ready:4:refreshing",
      "error:boom",
      "ready:3",
    ]);
  });

  it("async projection with key reconciles: unchanged rows keep their identity, in the store and in snapshots", async () => {
    type Row = { id: number; name: string };
    const [rows, setRows] = createSignal<Row[]>([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    let store!: Row[];
    const snaps: Row[][] = [];
    createRoot(() => {
      store = createProjection<Row[]>(
        async () => {
          const r = rows();
          await tick(1);
          return structuredClone(r);
        },
        [],
        { key: "id" }
      );
      createEffect(
        () => snapshot(deep(store)),
        (v) => void snaps.push(v)
      );
    });
    await settle(10);
    const first = store[0];
    setRows([
      { id: 1, name: "a" },
      { id: 2, name: "B" },
      { id: 3, name: "c" },
    ]);
    await settle(10);
    expect(store.map((r) => r.name)).toEqual(["a", "B", "c"]);
    expect(store[0]).toBe(first);
    expect(snaps).toHaveLength(2);
    expect(snaps[1]![0]).toBe(snaps[0]![0]);
    expect(snaps[1]![1]).not.toBe(snaps[0]![1]);
  });
});

describe("stores held by plain values (src/core/stores.ts)", () => {
  it("a store, its rows and a projection carry $PROXY; plain values do not; deep() does not look into a plain array", async () => {
    const [store, setStore] = createStore({ list: [{ id: 1 }] });
    const projection = createRoot(() => createProjection(() => [{ id: 1 }], [] as { id: number }[]));
    for (const value of [store, store.list, store.list[0]!, projection]) expect($PROXY in value).toBe(true);
    for (const value of [{}, [], snapshot(store), store.list.map((r) => r)]) expect($PROXY in value).toBe(false);
    let runs = 0;
    const dispose = createRoot((d) => {
      createEffect(() => (runs++, deep(store.list.map((r) => r))), () => {});
      return d;
    });
    await settle();
    setStore((s) => void (s.list[0]!.id = 2));
    await settle();
    dispose();
    expect(runs).toBe(1); // when Solid sees this change, stores.ts can go
  });
});

describe("reading a value right after writing it (README, Patterns)", () => {
  it("writes are grouped: read what the setter returns, or flush", async () => {
    const [n, setN] = createSignal(1);
    const double = createMemo(() => n() * 2);
    expect(setN(2)).toBe(2);
    expect(n()).toBe(1); // not applied yet
    expect(setN((x) => x + 1)).toBe(3); // the updater starts from the last write
    expect(flush(() => setN((x) => x + 1))).toBe(4);
    expect([n(), double()]).toEqual([4, 8]);
    const [store, setStore] = createStore({ list: [1] });
    flush(() => setStore((s) => void s.list.push(2)));
    expect(store.list).toEqual([1, 2]);
  });

  it("also while an async memo that reads it is running", async () => {
    const [n, setN] = createSignal(1);
    const dispose = createRoot((d) => {
      const slow = createMemo(async () => (n(), await tick(20), n));
      createEffect(slow, () => {});
      return d;
    });
    await settle(40);
    flush(() => setN(2));
    expect(n()).toBe(2);
    dispose();
  });

  it("not inside an effect: it is already part of a flush", async () => {
    const [n, setN] = createSignal(1);
    let seen = 0;
    const dispose = createRoot((d) => {
      createEffect(n, (value) => {
        if (value !== 2) return;
        flush(() => setN(3));
        seen = n();
      });
      return d;
    });
    await settle();
    setN(2);
    await settle();
    expect([seen, n()]).toEqual([2, 3]);
    dispose();
  });
});
