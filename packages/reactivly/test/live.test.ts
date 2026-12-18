import { describe, expect, it } from "vitest";
import {
  createMemo,
  createProjection,
  createRoot,
  createSignal,
  onCleanup,
} from "@solidjs/signals";
import { live, type LiveState } from "../src/index.js";
import { settle, tick } from "./helpers/time.js";

/** Collects what a live generator emits, in the background. */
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

describe("live", () => {
  it("emits the current value of a sync signal, then each change", async () => {
    const [count, setCount] = createSignal(0);
    const ctrl = new AbortController();
    const { states, done } = collect(live(count, { signal: ctrl.signal }));
    await settle();
    setCount(1);
    await settle();
    setCount(2);
    await settle();
    ctrl.abort();
    await done;
    expect(states).toEqual([ready(0), ready(1), ready(2)]);
  });

  it("async memo: loading, ready, refreshing, ready", async () => {
    const [id, setId] = createSignal(1);
    const data = createMemo(async () => {
      const i = id();
      await tick(10);
      return i * 10;
    });
    const ctrl = new AbortController();
    const { states, done } = collect(live(data, { signal: ctrl.signal }));
    await settle(20);
    setId(2);
    await settle(20);
    ctrl.abort();
    await done;
    expect(states).toEqual([{ status: "loading" }, ready(10), ready(10, true), ready(20)]);
  });

  it("error keeps the last value, the stream stays open and recovers", async () => {
    const [n, setN] = createSignal(1);
    const data = createMemo(async () => {
      const v = n();
      await tick(5);
      if (v === 2) throw Object.assign(new Error("boom"), { secret: "sql" });
      return v;
    });
    const ctrl = new AbortController();
    const { states, done } = collect(live(data, { signal: ctrl.signal }));
    await settle(20);
    setN(2);
    await settle(20);
    setN(3);
    await settle(20);
    ctrl.abort();
    await done;
    expect(states.filter((s) => s.status !== "ready" || !s.refreshing)).toEqual([
      { status: "loading" },
      ready(1),
      { status: "error", error: { message: "boom" }, value: 1 },
      ready(3),
    ]);
  });

  it("formatError controls what the client receives", async () => {
    const data = createMemo(async () => {
      await tick(1);
      throw new Error("internal details");
    });
    const ctrl = new AbortController();
    const { states, done } = collect(
      live(data, { signal: ctrl.signal, formatError: () => ({ message: "Server error" }) })
    );
    await settle(10);
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual({ status: "error", error: { message: "Server error" } });
  });

  it("keeps only the latest state when the consumer is slow", async () => {
    const [count, setCount] = createSignal(0);
    const gen = live(count);
    expect(await gen.next()).toEqual({ done: false, value: ready(0) });
    for (let i = 1; i <= 5; i++) {
      setCount(i);
      await settle();
    }
    expect(await gen.next()).toEqual({ done: false, value: ready(5) });
    await gen.return();
  });

  it("disposes everything on abort: in-flight work is cancelled", async () => {
    const [id] = createSignal(1);
    let cleanups = 0;
    const ctrl = new AbortController();
    const { done } = collect(
      live(
        () => {
          const data = createMemo(async () => {
            id();
            onCleanup(() => cleanups++);
            await tick(50);
            return 1;
          });
          return data();
        },
        { signal: ctrl.signal }
      )
    );
    await settle(5);
    ctrl.abort();
    await done;
    expect(cleanups).toBeGreaterThan(0);
  });

  it("disposes everything when the consumer calls return()", async () => {
    const [count, setCount] = createSignal(0);
    let runs = 0;
    const gen = live(() => (runs++, count()));
    await gen.next();
    await gen.return();
    const before = runs;
    setCount(1);
    await settle();
    expect(runs).toBe(before);
  });

  it("does not start when the signal is already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    let runs = 0;
    const states: unknown[] = [];
    for await (const s of live(() => runs++, { signal: ctrl.signal })) states.push(s);
    expect(states).toEqual([]);
    expect(runs).toBe(0);
  });

  it("a lazy global memo is computed once for all subscribers and stops after the last one", async () => {
    const [count, setCount] = createSignal(1);
    let runs = 0;
    const shared = createMemo(() => (runs++, count() * 2), { lazy: true });

    const a = new AbortController();
    const b = new AbortController();
    const sa = collect(live(shared, { signal: a.signal }));
    const sb = collect(live(shared, { signal: b.signal }));
    await settle();
    setCount(2);
    await settle();
    expect(runs).toBe(2);
    expect(sa.states).toEqual([ready(2), ready(4)]);
    expect(sb.states).toEqual([ready(2), ready(4)]);

    a.abort();
    b.abort();
    await Promise.all([sa.done, sb.done]);
    setCount(3);
    await settle();
    expect(runs).toBe(2);
  });

  it("sessions created with createRoot are isolated from each other", async () => {
    const [global, setGlobal] = createSignal(0);
    const createSession = (name: string) =>
      createRoot((dispose) => {
        const [user, setUser] = createSignal(name);
        const greeting = createMemo(() => `${user()}#${global()}`);
        return { setUser, greeting, dispose };
      });
    const alice = createSession("alice");
    const bob = createSession("bob");

    const ctrl = new AbortController();
    const sa = collect(live(alice.greeting, { signal: ctrl.signal }));
    const sb = collect(live(bob.greeting, { signal: ctrl.signal }));
    await settle();
    setGlobal(1);
    await settle();
    alice.setUser("alice2");
    await settle();
    ctrl.abort();
    await Promise.all([sa.done, sb.done]);
    alice.dispose();
    bob.dispose();

    expect(sa.states).toEqual([ready("alice#0"), ready("alice#1"), ready("alice2#1")]);
    expect(sb.states).toEqual([ready("bob#0"), ready("bob#1")]);
  });

  it("projections are sent as snapshots, unchanged rows keep their identity", async () => {
    type Row = { id: number; name: string };
    const [rows, setRows] = createSignal<Row[]>([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    const posts = createProjection<Row[]>(
      async () => {
        const r = rows();
        await tick(1);
        return structuredClone(r);
      },
      [],
      { key: "id" }
    );
    const ctrl = new AbortController();
    const { states, done } = collect(live(() => posts, { signal: ctrl.signal }));
    await settle(10);
    setRows([
      { id: 1, name: "a" },
      { id: 2, name: "B" },
    ]);
    await settle(10);
    ctrl.abort();
    await done;

    const values = states.flatMap((s) => (s.status === "ready" && !s.refreshing ? [s.value] : []));
    expect(values).toEqual([
      [
        { id: 1, name: "a" },
        { id: 2, name: "b" },
      ],
      [
        { id: 1, name: "a" },
        { id: 2, name: "B" },
      ],
    ]);
    expect(values[1]![0]).toBe(values[0]![0]);
  });
});
