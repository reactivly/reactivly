import { describe, expect, it } from "vitest";
import {
  createMemo,
  createProjection,
  createRoot,
  createSignal,
  createStore,
  flush,
  onCleanup,
} from "@solidjs/signals";
import { applyLiveUpdate } from "../src/client/index.js";
import { type LiveState } from "../src/index.js";
import { liveStream } from "./helpers/live.js";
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
    const { states, done } = collect(liveStream(count, { signal: ctrl.signal }));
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
    const { states, done } = collect(liveStream(data, { signal: ctrl.signal }));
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
    const { states, done } = collect(liveStream(data, { signal: ctrl.signal }));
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
      liveStream(data, { signal: ctrl.signal, formatError: () => ({ message: "Server error" }) })
    );
    await settle(10);
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual({ status: "error", error: { message: "Server error" } });
  });

  it("keeps only the latest state when the consumer is slow", async () => {
    const [count, setCount] = createSignal(0);
    const gen = liveStream(count);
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
      liveStream(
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
    const gen = liveStream(() => (runs++, count()));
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
    for await (const s of liveStream(() => runs++, { signal: ctrl.signal })) states.push(s);
    expect(states).toEqual([]);
    expect(runs).toBe(0);
  });

  it("a lazy global memo is computed once for all subscribers and stops after the last one", async () => {
    const [count, setCount] = createSignal(1);
    let runs = 0;
    const shared = createMemo(() => (runs++, count() * 2), { lazy: true });

    const a = new AbortController();
    const b = new AbortController();
    const sa = collect(liveStream(shared, { signal: a.signal }));
    const sb = collect(liveStream(shared, { signal: b.signal }));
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
    const sa = collect(liveStream(alice.greeting, { signal: ctrl.signal }));
    const sb = collect(liveStream(bob.greeting, { signal: ctrl.signal }));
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
    const { states, done } = collect(liveStream(() => posts, { signal: ctrl.signal }));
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

describe("live over store rows held by plain values", () => {
  type Row = { id: number; name: string; tags: string[] };
  const setup = () => createStore({ list: [{ id: 1, name: "a", tags: ["x"] }, { id: 2, name: "b", tags: [] }] as Row[] });

  it.each<[string, (list: Row[]) => unknown, unknown]>([
    ["a mapped list", (list) => list.map((r) => r), [{ id: 1, name: "a", tags: ["x"] }, { id: 2, name: "B", tags: ["y"] }]],
    ["a filtered list", (list) => list.filter((r) => r.id > 1), [{ id: 2, name: "B", tags: ["y"] }]],
    ["a list in an object", (list) => ({ n: 1, rows: list }), { n: 1, rows: [{ id: 1, name: "a", tags: ["x"] }, { id: 2, name: "B", tags: ["y"] }] }],
    ["a row deeper", (list) => [{ in: { row: list[1] } }], [{ in: { row: { id: 2, name: "B", tags: ["y"] } } }]],
  ])("sends a change of a row: %s", async (_, view, expected) => {
    const [store, setStore] = setup();
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => view(store.list), { signal: ctrl.signal }));
    await settle();
    const first = structuredClone(states[0]); // plain data, not proxies: it can be cloned
    setStore((s) => {
      s.list[1]!.name = "B";
      s.list[1]!.tags.push("y");
    });
    await settle();
    setStore((s) => void (s.list[1]!.tags[0] = "y")); // same content
    await settle();
    ctrl.abort();
    await done;
    expect(states[0]).toEqual(first); // what was sent does not change
    expect(states[1]).toEqual(ready(expected));
  });

  it("through a memo, and as patches", async () => {
    const [store, setStore] = setup();
    const ctrl = new AbortController();
    const view = createRoot(() => createMemo(() => store.list.filter((r) => r.id > 0)));
    const updates: unknown[] = [];
    let state: LiveState<Row[]> | undefined;
    const done = (async () => {
      for await (const u of liveStream(view, { signal: ctrl.signal, patch: "id" })) {
        updates.push(u);
        state = applyLiveUpdate(state, u);
      }
    })();
    await settle();
    setStore((s) => void (s.list[0]!.name = "A"));
    await settle();
    ctrl.abort();
    await done;
    expect(updates[1]).toMatchObject({ status: "patch", patch: { key: "id", in: [[1, { set: { name: "A" } }]] } });
    expect(state).toMatchObject({ value: [{ name: "A" }, { name: "b" }] });
  });

  it("sees a store put in place into a value that held none", async () => {
    const [store, setStore] = setup();
    const box: { row?: Row } = {};
    const [version, setVersion] = createSignal(0);
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => (version(), { box }), { signal: ctrl.signal }));
    await settle();
    box.row = store.list[0];
    setVersion(1);
    await settle();
    setStore((s) => void (s.list[0]!.name = "A"));
    await settle();
    ctrl.abort();
    await done;
    expect(states.at(-1)).toMatchObject({ value: { box: { row: { name: "A" } } } });
  });

  it("sees a store put in place just after a read, in the same turn", async () => {
    for (const settled of [false, true]) {
      const [store, setStore] = setup();
      const box: { row?: Row } = {};
      const [version, setVersion] = createSignal(0);
      const ctrl = new AbortController();
      const read = () => liveStream(() => (version(), box), { signal: ctrl.signal });
      const first = collect(read());
      if (settled) {
        await settle();
        flush(() => setVersion(1)); // read again, then changed before the end of the turn
      }
      box.row = store.list[0];
      const second = collect(read()); // a new reader
      flush(() => setVersion(2));
      await settle();
      const before = [first, second].map((r) => r.states.length);
      setStore((s) => void (s.list[0]!.name = "changed"));
      await settle();
      ctrl.abort();
      await Promise.all([first.done, second.done]);
      expect([first, second].map((r, i) => r.states.length > before[i]!)).toEqual([true, true]);
      expect(second.states.at(-1)).toMatchObject({ value: { row: { name: "changed" } } });
    }
  });

  it("keeps the length of a list, and a __proto__ key", async () => {
    const [store] = setup();
    const rows: unknown[] = new Array(3);
    rows[0] = store.list[0];
    const parsed = JSON.parse('{"__proto__":{"label":"x"}}') as Record<string, unknown>;
    parsed.row = store.list[0];
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => ({ rows, parsed }), { signal: ctrl.signal }));
    await settle();
    ctrl.abort();
    await done;
    const { value } = states.at(-1) as { value: { rows: unknown[]; parsed: object } };
    expect(value.rows).toHaveLength(3);
    expect(JSON.stringify(value.parsed)).toContain('"__proto__":{"label":"x"}');
    expect(Object.getPrototypeOf(value.parsed)).toBe(Object.prototype);
  });

  it("leaves other values alone: instances, dates, cycles", async () => {
    const [store] = setup();
    class Price {
      constructor(readonly amount: number) {}
    }
    const price = new Price(3);
    const at = new Date(0);
    const loop: { self?: unknown; row: Row; price: Price; at: Date } = { row: store.list[0]!, price, at };
    loop.self = loop;
    const ctrl = new AbortController();
    const { states, done } = collect(liveStream(() => loop, { signal: ctrl.signal }));
    await settle();
    ctrl.abort();
    await done;
    const { value } = states[0] as { value: typeof loop };
    expect(value.price).toBe(price);
    expect(value.at).toBe(at);
    expect(value.self).toBe(value);
    expect(value.row).toEqual({ id: 1, name: "a", tags: ["x"] });
  });
});
