import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createMemo, createProjection, createSignal, flush } from "@solidjs/signals";
import { liveStream, type LivePatch, type LiveState, type LiveUpdate } from "../src/index.js";
import { copy, diff, equal } from "../src/core/patch.js";
import { applyLiveUpdate, applyPatch, liveStates } from "../src/client/index.js";
import { settle, tick } from "./helpers/time.js";

type Row = { id: number; name: string; tags?: string[]; at?: Date };
const row = (id: number, name = `r${id}`): Row => ({ id, name });
const rows = (...ids: number[]) => ids.map((id) => row(id));

/** The patch between two lists of rows with an `id`, or `undefined` to send the list whole. */
const diffRows = (prev: unknown, next: unknown, key = "id") => diff(prev, next, key).patch;

/** diff, then apply: the result must be `next`. */
function roundTrip(prev: Row[], next: Row[]) {
  const patch = diffRows(prev, next);
  if (patch) expect(applyPatch(prev, patch)).toEqual(next);
  return patch;
}

describe("diff / applyPatch, a list", () => {
  it("added rows carry their index in the new list", () => {
    const patch = roundTrip(rows(1, 2, 3), rows(0, 1, 2, 9, 3, 4));
    expect(patch).toEqual({
      key: "id",
      added: [
        [0, row(0)],
        [3, row(9)],
        [5, row(4)],
      ],
    });
  });

  it("removed rows are sent by key", () => {
    expect(roundTrip(rows(1, 2, 3, 4), rows(1, 3))).toEqual({ key: "id", removed: [2, 4] });
  });

  it("updated rows are compared by content: new objects with the same content are not sent", () => {
    const prev = rows(1, 2, 3);
    const next = [row(1), row(2, "two"), { ...prev[2]! }];
    expect(roundTrip(prev, next)).toEqual({ key: "id", updated: [row(2, "two")] });
  });

  it("nested values, arrays and dates are compared by content", () => {
    const at = new Date(0);
    const prev: Row[] = [
      { id: 1, name: "a", tags: ["x"], at },
      { id: 2, name: "b", tags: ["y"], at },
      { id: 3, name: "c", tags: ["z"], at },
    ];
    const next: Row[] = [
      { id: 1, name: "a", tags: ["x"], at: new Date(0) },
      { id: 2, name: "b", tags: ["y", "w"], at },
      { id: 3, name: "c", tags: ["z"], at: new Date(1) },
    ];
    expect(roundTrip(prev, next)).toEqual({
      key: "id",
      in: [
        [2, { set: { tags: ["y", "w"] } }],
        [3, { set: { at: new Date(1) } }],
      ],
    });
  });

  it("an unchanged list gives an empty patch", () => {
    const list = rows(1, 2);
    expect(roundTrip(list, list)).toEqual({});
    expect(roundTrip(list, rows(1, 2))).toEqual({});
  });

  it("reordering sends the order of the keys", () => {
    const patch = roundTrip(rows(1, 2, 3, 4), [row(4), row(2), row(3, "three"), row(5), row(1)]);
    expect(patch).toEqual({
      key: "id",
      updated: [row(3, "three")],
      added: [[3, row(5)]],
      order: [4, 2, 3, 5, 1],
    });
  });

  it("removals and insertions alone are not a reordering", () => {
    expect(roundTrip(rows(1, 2, 3, 4), rows(5, 1, 3, 6, 4))).not.toHaveProperty("order");
  });

  it("falls back to the full value when a patch is not worth it or not possible", () => {
    expect(diffRows(rows(1, 2), rows(3, 4))).toBeUndefined(); // every row is new
    expect(diffRows(rows(1, 2), [row(1, "a"), row(2, "b")])).toBeUndefined(); // every row changed
    expect(diffRows(rows(1, 2), [])).toBeUndefined(); // [] is smaller
    expect(diffRows(undefined, rows(1, 2))).toBeUndefined(); // no list yet
    expect(diffRows({ id: 1 }, rows(1, 2))).toBeUndefined(); // not a list
    expect(diffRows(rows(1, 2), [row(1), row(1)])).toBeUndefined(); // duplicate key
    expect(diffRows(rows(1, 2), [row(1), { name: "x" }])).toBeUndefined(); // no key
    expect(diffRows(rows(1, 2), [row(1), 2])).toBeUndefined(); // not a row
    expect(diffRows([{ id: {} }, row(2)], [{ id: {} }, row(2, "b")])).toBeUndefined(); // key not a string or number
    expect(diffRows(rows(1, 2, 3, 4), rows(1))).toBeUndefined(); // the keys removed are more than what is left
  });

  it("string keys", () => {
    const prev = ["a", "b", "c"].map((slug) => ({ slug, n: 1 }));
    const next = ["c", "a", "b"].map((slug) => ({ slug, n: 1 }));
    const patch = diffRows(prev, next, "slug");
    expect(patch).toEqual({ key: "slug", order: ["c", "a", "b"] });
    expect(applyPatch(prev, patch!)).toEqual(next);
  });

  it("applyPatch keeps unchanged rows and never mutates the list", () => {
    const prev = Object.freeze(rows(1, 2, 3)) as Row[];
    const next = applyPatch(prev, { key: "id", removed: [1], updated: [row(3, "c")], added: [[2, row(4)]] });
    expect(next).toEqual([row(2), row(3, "c"), row(4)]);
    expect(next[0]).toBe(prev[1]);
    expect(prev).toEqual(rows(1, 2, 3));
  });

  it("random lists survive the round trip", () => {
    let seed = 42;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const shuffle = <T>(a: T[]) => {
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [a[i], a[j]] = [a[j]!, a[i]!];
      }
      return a;
    };
    let list = rows(...Array.from({ length: 30 }, (_, i) => i));
    let next = 30;
    for (let i = 0; i < 500; i++) {
      let after = list.filter(() => random() > 0.1);
      after = after.map((r) => (random() < 0.1 ? row(r.id, `${r.name}'`) : r));
      for (let n = Math.floor(random() * 4); n > 0; n--)
        after.splice(Math.floor(random() * (after.length + 1)), 0, row(next++));
      if (random() < 0.2) after = shuffle(after);
      roundTrip(list, after);
      list = after;
    }
  });
});

describe("copy", () => {
  it("copies plain data deeply", () => {
    const value = { a: [1, { b: null }], at: new Date(0), none: undefined, tags: new Map([["k", 1]]) };
    const copied = copy(value);
    expect(copied).toStrictEqual(value);
    expect(copied.a).not.toBe(value.a);
    expect(copied.a[1]).not.toBe(value.a[1]);
    expect(copied.at).not.toBe(value.at);
    expect(copied.tags).not.toBe(value.tags);
  });

  it("keeps a `__proto__` key as data", () => {
    const value = JSON.parse('{"id":1,"__proto__":{"x":1}}') as object;
    const copied = copy(value);
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
    expect(JSON.stringify(copied)).toBe(JSON.stringify(value));
  });

  it("copies a shared object once, and follows cycles", () => {
    const at = new Date(0);
    const leaf = { n: 1, at };
    const shared = copy({ left: leaf, right: leaf, list: [leaf], at });
    expect(shared).toEqual({ left: leaf, right: leaf, list: [leaf], at });
    expect(shared.left).not.toBe(leaf);
    expect(shared.right).toBe(shared.left);
    expect(shared.list[0]).toBe(shared.left);
    expect(shared.at).not.toBe(at);
    expect(shared.at).toBe(shared.left.at);

    // 41 objects, but 2^41 paths: copying each path would never end.
    let deep: object = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep = { left: deep, right: deep };
    const { left, right } = copy(deep) as { left: object; right: object };
    expect(right).toBe(left);

    const parent: { children: object[] } = { children: [] };
    parent.children.push({ parent });
    const cycle = copy(parent) as { children: { parent: object }[] };
    expect(cycle).not.toBe(parent);
    expect(cycle.children[0]!.parent).toBe(cycle);
  });

  it("equal ends on cycles and shared objects", () => {
    type Node = { n: number; next?: Node };
    const ring = (...values: number[]) => {
      const nodes: Node[] = values.map((n) => ({ n }));
      nodes.forEach((node, i) => (node.next = nodes[(i + 1) % nodes.length]));
      return nodes[0]!;
    };
    expect(equal(ring(1, 2), ring(1, 2))).toBe(true);
    expect(equal(ring(1, 2), ring(1, 3))).toBe(false);
    expect(equal(ring(1, 1), ring(1, 1, 1))).toBe(true); // same content, met in other pairs
    expect(equal(ring(1, 1), ring(1, 1, 2))).toBe(false);

    const deep = (leaf: number) => {
      let value: object = { leaf };
      for (let i = 0; i < 40; i++) value = { left: value, right: [value] };
      return value;
    };
    expect(equal(deep(1), deep(1))).toBe(true);
    expect(equal(deep(1), deep(2))).toBe(false);
  });

  it("compares rows with a cycle", () => {
    const cyclic = (name: string) => {
      const item: Record<string, unknown> = { id: 1, a: 1, b: 2, c: 3 };
      item.self = item;
      item.name = name;
      return item;
    };
    const other = { id: 2, a: 1, b: 2, c: 3 };
    const base = copy([cyclic("x"), other]);
    expect(diffRows(base, [cyclic("x"), other])).toEqual({});
    const next = diff(base, [cyclic("y"), other], "id");
    expect((next.base as { name: string; self: { name: string } }[])[0]).toMatchObject({ name: "y", self: { name: "y" } });
  });

  it("sends an own property equal to the one the old row inherits", () => {
    const base = { id: 1, a: 1, b: 2, c: 3, d: 4 };
    const next = { id: 1, b: 2, c: 3, d: 4 };
    Object.defineProperty(next, "__proto__", { value: Object.prototype, enumerable: true });
    const other = { id: 2, a: 1, b: 2, c: 3, d: 4 };
    const patch = diffRows([base, other], [next, other]) as { in: [number, { set: object; unset: string[] }][] };
    const { set, unset } = patch.in[0]![1];
    expect(Object.keys(set)).toEqual(["__proto__"]);
    expect(unset).toEqual(["a"]);
  });

  it("throws on what has no copy", () => {
    expect(() => copy({ fn: () => 1 })).toThrow();
    expect(() => copy([Symbol("s")])).toThrow();
  });
});

describe("applyLiveUpdate", () => {
  it("states replace the previous one, patches apply to the last value", () => {
    let state: LiveState<Row[]> | undefined;
    const apply = (u: LiveUpdate<Row[]>) => (state = applyLiveUpdate(state, u));
    apply({ status: "loading" });
    apply({ status: "ready", value: rows(1, 2), refreshing: false });
    apply({ status: "patch", patch: { key: "id", added: [[2, row(3)]] }, refreshing: true });
    expect(state).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: true });
    apply({ status: "error", error: { message: "boom" }, value: rows(1, 2, 3) });
    apply({ status: "patch", patch: { key: "id", removed: [1] }, refreshing: false });
    expect(state).toEqual({ status: "ready", value: rows(2, 3), refreshing: false });
  });

  it("a patch without a value is a protocol error", () => {
    expect(() =>
      applyLiveUpdate<Row[]>({ status: "loading" }, { status: "patch", patch: {}, refreshing: false })
    ).toThrow(/without a value/);
  });

  it("liveStates turns a stream of updates into states", async () => {
    async function* updates(): AsyncGenerator<LiveUpdate<Row[]>> {
      yield { status: "ready", value: rows(1), refreshing: false };
      yield { status: "patch", patch: { key: "id", added: [[1, row(2)]] }, refreshing: false };
    }
    const states: LiveState<Row[]>[] = [];
    for await (const s of liveStates(updates())) states.push(s);
    expect(states.at(-1)).toEqual({ status: "ready", value: rows(1, 2), refreshing: false });
  });
});

/** Collects what live emits, and the states a client rebuilds from it. */
function client<T>(gen: AsyncGenerator<LiveUpdate<T>>) {
  const updates: LiveUpdate<T>[] = [];
  let state: LiveState<T> | undefined;
  const done = (async () => {
    for await (const u of gen) {
      updates.push(u);
      state = applyLiveUpdate(state, u);
    }
  })();
  return { updates, state: () => state, done };
}

describe("live with a list", () => {
  it("a keyed projection: the whole list first, then patches", async () => {
    const [source, setSource] = createSignal<Row[]>(rows(1, 2, 3));
    const posts = createProjection<Row[]>(
      async () => {
        const r = source();
        await tick(1);
        return structuredClone(r);
      },
      [],
      { key: "id" }
    );
    const ctrl = new AbortController();
    const c = client(liveStream(() => posts, { signal: ctrl.signal, patch: "id" }));
    await settle(10);
    setSource([row(1), row(2, "two"), row(3), row(4)]);
    await settle(10);
    setSource([row(4), row(2, "two"), row(3)]);
    await settle(10);
    ctrl.abort();
    await c.done;

    const sent = c.updates.filter((u) => !("refreshing" in u) || !u.refreshing);
    expect(sent).toEqual([
      { status: "loading" },
      { status: "ready", value: rows(1, 2, 3), refreshing: false },
      {
        status: "patch",
        patch: { key: "id", updated: [row(2, "two")], added: [[3, row(4)]] },
        refreshing: false,
      },
      { status: "patch", patch: { key: "id", removed: [1], order: [4, 2, 3] }, refreshing: false },
    ]);
    expect(c.state()).toEqual({ status: "ready", value: [row(4), row(2, "two"), row(3)], refreshing: false });
  });

  it("a refreshing state sends an empty patch, not the list", async () => {
    const [id, setId] = createSignal(1);
    const ctrl = new AbortController();
    const data = createProjection<Row[]>(
      async () => {
        const i = id();
        await tick(5);
        return [row(1), row(2), row(i + 10)];
      },
      [],
      { key: "id" }
    );
    const c = client(liveStream(() => data, { signal: ctrl.signal, patch: "id" }));
    await settle(20);
    setId(2);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(2)).toEqual([
      { status: "patch", patch: {}, refreshing: true },
      { status: "patch", patch: { key: "id", removed: [11], added: [[2, row(12)]] }, refreshing: false },
    ]);
  });

  it("a recompute that ends with the same list still ends the refreshing state", async () => {
    const [version, setVersion] = createSignal(1);
    const ctrl = new AbortController();
    const data = createProjection<Row[]>(
      async () => {
        version();
        await tick(5);
        return rows(1, 2, 3); // same content every time
      },
      [],
      { key: "id" }
    );
    const c = client(liveStream(() => data, { signal: ctrl.signal, patch: "id" }));
    await settle(20);
    setVersion(2);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(2)).toEqual([
      { status: "patch", patch: {}, refreshing: true },
      { status: "patch", patch: {}, refreshing: false },
    ]);
    expect(c.state()).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
  });

  it("recovering from an error with the same list still sends the ready state", async () => {
    const [n, setN] = createSignal(1);
    const data = createProjection<Row[]>(
      async () => {
        const v = n();
        await tick(5);
        if (v === 2) throw new Error("boom");
        return rows(1, 2, 3);
      },
      [],
      { key: "id" }
    );
    const ctrl = new AbortController();
    const c = client(liveStream(() => data, { signal: ctrl.signal, patch: "id" }));
    await settle(20);
    setN(2);
    await settle(20);
    setN(3);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.at(-1)).toEqual({ status: "patch", patch: {}, refreshing: false });
    expect(c.state()).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
  });

  it("a per-subscriber view sends nothing when only rows it leaves out change", async () => {
    // A shared list, and one subscriber's view of it: every row but its own.
    const [players, setPlayers] = createSignal<Row[]>(rows(1, 2, 3));
    const me = 1;
    const others = createMemo(() => players().filter((p) => p.id !== me));
    const ctrl = new AbortController();
    const c = client(liveStream(others, { signal: ctrl.signal, patch: "id" }));
    await settle();
    setPlayers((prev) => prev.map((p) => (p.id === me ? row(me, "moved") : p))); // new array, same view
    await settle();
    setPlayers([]); // empty view…
    await settle();
    setPlayers(rows(1)); // …and empty again: nothing to send either
    await settle();
    setPlayers([row(1), row(2, "two")]);
    await settle();
    ctrl.abort();
    await c.done;
    expect(c.updates).toEqual([
      { status: "ready", value: rows(2, 3), refreshing: false },
      { status: "ready", value: [], refreshing: false },
      { status: "ready", value: [row(2, "two")], refreshing: false },
    ]);
  });

  it("a slow consumer gets patches from what it has, not from skipped states", async () => {
    const [list, setList] = createSignal<Row[]>(rows(1, 2, 3, 4));
    const gen = liveStream(list, { patch: "id" });
    let state: LiveState<Row[]> | undefined;
    const next = async () => (state = applyLiveUpdate(state, (await gen.next()).value as LiveUpdate<Row[]>));
    await next();
    setList(rows(1, 2, 3, 4, 5));
    await settle();
    setList(rows(2, 3, 4, 5, 6)); // the consumer never sees 1..5
    await settle();
    await next();
    expect(state).toEqual({ status: "ready", value: rows(2, 3, 4, 5, 6), refreshing: false });
    await gen.return();
  });

  it("an error keeps the stream patchable from its last value", async () => {
    const [n, setN] = createSignal(1);
    const data = createProjection<Row[]>(
      async () => {
        const v = n();
        await tick(5);
        if (v === 2) throw new Error("boom");
        return [row(1), row(2), row(v + 10)];
      },
      [],
      { key: "id" }
    );
    const ctrl = new AbortController();
    const c = client(liveStream(() => data, { signal: ctrl.signal, patch: "id" }));
    await settle(20);
    setN(2);
    await settle(20);
    setN(3);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.some((u) => u.status === "error")).toBe(true);
    expect(c.updates.at(-1)).toEqual({
      status: "patch",
      patch: { key: "id", removed: [11], added: [[2, row(13)]] },
      refreshing: false,
    });
    expect(c.state()).toEqual({ status: "ready", value: rows(1, 2, 13), refreshing: false });
  });

  it("values that are not keyed lists are sent whole", async () => {
    const [value, setValue] = createSignal<Row[] | null>(null);
    const ctrl = new AbortController();
    const c = client(liveStream(value, { signal: ctrl.signal, patch: "id" }));
    await settle();
    setValue(rows(1, 2));
    await settle();
    setValue(rows(3, 4));
    await settle();
    setValue(rows(3, 4, 5));
    await settle();
    ctrl.abort();
    await c.done;
    expect(c.updates.map((u) => u.status)).toEqual(["ready", "ready", "ready", "patch"]);
    expect(c.state()).toEqual({ status: "ready", value: rows(3, 4, 5), refreshing: false });
  });

  it("every new subscriber starts from the whole list", async () => {
    const [list, setList] = createSignal<Row[]>(rows(1, 2));
    const a = liveStream(list, { patch: "id" });
    await a.next();
    setList(rows(1, 2, 3));
    await settle();
    expect((await a.next()).value?.status).toBe("patch");
    const b = liveStream(list, { patch: "id" });
    expect((await b.next()).value).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
    await a.return();
    await b.return();
  });

  it("live without `patch` is unchanged", async () => {
    const [list, setList] = createSignal<Row[]>(rows(1, 2));
    const gen = liveStream(list);
    await gen.next();
    setList(rows(1, 2, 3));
    await settle();
    expect((await gen.next()).value).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
    await gen.return();
  });

  it("a row mutated in place is still sent as updated", async () => {
    const [list, setList] = createSignal<Row[]>(rows(1, 2, 3));
    const gen = liveStream(list, { patch: "id" });
    let state: LiveState<Row[]> | undefined;
    // Through JSON, as a transport sends it: the client never shares the server's objects.
    const wire = (u: unknown) => JSON.parse(JSON.stringify(u)) as LiveUpdate<Row[]>;
    const next = async () => (state = applyLiveUpdate(state, wire((await gen.next()).value)));
    await next();
    setList((prev) => {
      prev[0]!.name = "new"; // same row object, new array
      return [...prev];
    });
    await settle();
    await next();
    expect(state).toEqual({ status: "ready", value: [row(1, "new"), row(2), row(3)], refreshing: false });
    await gen.return();
  });

  it("a row mutated in place is sent even when the array is the same one", async () => {
    const list = rows(1, 2, 3);
    const [version, setVersion] = createSignal(0);
    const gen = liveStream(() => (version(), list), { patch: "id" });
    await gen.next();
    list[0]!.name = "new"; // same array, same row object
    setVersion(1);
    await settle();
    expect((await gen.next()).value).toEqual({
      status: "patch",
      patch: { key: "id", updated: [row(1, "new")] },
      refreshing: false,
    });
    await gen.return();
  });

  it("an empty property name is a key like the others", async () => {
    const list = [{ "": 1, name: "a" }];
    const [version, setVersion] = createSignal(0);
    const gen = liveStream(() => (version(), list), { patch: "" });
    await gen.next();
    list[0]!.name = "b";
    setVersion(1);
    await settle();
    const { value } = await gen.next();
    expect(value).toMatchObject({ status: "ready", value: [{ "": 1, name: "b" }] });
    await gen.return();
  });

  it("a row whose copy was reused is still compared by content", async () => {
    // Row 1 stays the same for two updates (its copy is reused, also after moving), then
    // changes in place, nested data included.
    const first: Row = { id: 1, name: "r1", tags: ["a"] };
    const [list, setList] = createSignal<Row[]>([first, row(2), row(3)]);
    const gen = liveStream(list, { patch: "id" });
    let state: LiveState<Row[]> | undefined;
    const next = async () => {
      // Through JSON, as over the network: the client shares no object with the server.
      const update = JSON.parse(JSON.stringify((await gen.next()).value)) as LiveUpdate<Row[]>;
      state = applyLiveUpdate(state, update);
      return update;
    };
    await next();
    setList([first, row(2, "two"), row(3)]);
    await settle();
    await next();
    setList([row(3), first, row(2, "2")]);
    await settle();
    await next();
    first.tags!.push("b");
    setList((prev) => [...prev]);
    await settle();
    expect(await next()).toEqual({
      status: "patch",
      patch: { key: "id", in: [[1, { set: { tags: ["a", "b"] } }]] },
      refreshing: false,
    });
    expect(state).toEqual({ status: "ready", value: list(), refreshing: false });
    await gen.return();
  });

  it("random changes, in place or not, keep the client equal to the server", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    let current: Row[] = rows(1, 2, 3, 4, 5, 6).map((r) => ({ ...r, tags: ["t"] }));
    let id = 6;
    const [list, setList] = createSignal<Row[]>(current);
    const [version, setVersion] = createSignal(0);
    const ctrl = new AbortController();
    const gen = liveStream(() => (version(), list()), { signal: ctrl.signal, patch: "id" });
    let state: LiveState<Row[]> | undefined;
    const pull = async () => {
      const update = JSON.parse(JSON.stringify((await gen.next()).value)) as LiveUpdate<Row[]>;
      state = applyLiveUpdate(state, update);
      expect(state).toEqual({ status: "ready", value: current, refreshing: false });
      return update.status;
    };
    await pull();
    const seen = new Set<string>();
    for (let i = 1; i <= 200; i++) {
      const at = random(current.length);
      const kind = random(5);
      if (kind === 0) current[at]!.tags!.push(`t${i}`); // in place, same array
      else if (kind === 1) current = current.map((r, j) => (j === at ? { ...r, name: `n${i}` } : r));
      else if (kind === 2) current = [...current.slice(0, at), { ...row(++id), tags: [] }, ...current.slice(at)];
      else if (kind === 3 && current.length > 3) current = current.filter((_, j) => j !== at);
      else current = [...current.slice(1), { ...current[0]!, name: `m${i}` }];
      setList(current);
      setVersion(i);
      flush();
      seen.add(await pull());
    }
    expect(seen).toContain("patch");
    ctrl.abort();
  });

  it("a value with the same content is not sent again, list or not", async () => {
    for (const value of [rows(1, 2), [row(1), row(1)], [], null] as (Row[] | null)[]) {
      const [version, setVersion] = createSignal(0);
      const ctrl = new AbortController();
      const c = client(liveStream(() => (version(), value), { signal: ctrl.signal, patch: "id" }));
      await settle();
      setVersion(1);
      await settle();
      ctrl.abort();
      await c.done;
      expect(c.updates).toEqual([{ status: "ready", value, refreshing: false }]);
    }
  });

  it("rows without a prototype (node:sqlite) are patched", async () => {
    const bare = (r: Row): Row => Object.assign(Object.create(null) as Row, r);
    const [list, setList] = createSignal<Row[]>(rows(1, 2, 3).map(bare));
    const gen = liveStream(list, { patch: "id" });
    await gen.next();
    setList([row(1), row(2, "two"), row(3)].map(bare));
    await settle();
    const { value } = await gen.next();
    expect(JSON.parse(JSON.stringify(value))).toEqual({
      status: "patch",
      patch: { key: "id", updated: [row(2, "two")] },
      refreshing: false,
    });
    await gen.return();
  });

  it("options with a widened key are a type error, not a whole-state stream", () => {
    const [list] = createSignal<Row[]>(rows(1));
    const options = { signal: new AbortController().signal, patch: "id" as string };
    // @ts-expect-error a `string` key is neither a key of Row nor absent
    void liveStream(list, options);
    expectTypeOf(liveStream(list, { patch: "id" })).toEqualTypeOf<AsyncGenerator<LiveUpdate<Row[]>, void, undefined>>();
    expectTypeOf(liveStream(list, {})).toEqualTypeOf<AsyncGenerator<LiveState<Row[]>, void, undefined>>();
  });
});

describe("nested patches", () => {
  const overJson = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  /** diff, then apply what JSON keeps of it: the client must have `next`, and so must the base. */
  const change = <T>(prev: T, next: T, keys: unknown = true) => {
    const before = copy(prev);
    const { patch, base } = diff(before, next, keys);
    expect(before).toStrictEqual(prev); // the base in use is never changed
    expect(overJson(base)).toEqual(overJson(next));
    if (patch) expect(applyPatch(overJson(prev), overJson(patch))).toEqual(overJson(next));
    return patch;
  };
  const player = (id: string, more: object = {}) => ({ id, x: 0, z: 0, name: `p${id}`, ...more });
  const room = () => ({
    name: "Main",
    owner: { id: "u1", profile: { city: "Paris", status: { online: true, since: "10:00" } } },
    messages: ["m1", "m2", "m3"].map((id) => ({
      id,
      text: `text ${id}`,
      author: { name: "Ann", online: true },
      reactions: [
        { userId: "u1", emoji: "a", at: 1 },
        { userId: "u2", emoji: "b", at: 2 },
      ],
    })),
    cart: [
      { line: 1, id: "shirt", size: "S" },
      { line: 2, id: "shirt", size: "M" },
      { line: 3, id: "shirt", size: "L" },
    ],
  });

  it("sends only the properties that changed in a row, or the row when nearly all did", () => {
    const prev = [player("a"), player("b"), player("c")];
    expect(change(prev, [player("a"), player("b", { x: 12 }), player("c")], "id")).toEqual({
      key: "id",
      in: [["b", { set: { x: 12 } }]],
    });
    const b = player("b", { x: 1, z: 1, name: "new" });
    expect(change(prev, [player("a"), b, player("c")], "id")).toEqual({ key: "id", updated: [b] });
    // every row changed a little: still a patch
    expect(change(prev, prev.map((p) => ({ ...p, x: 1 })), "id")).toHaveProperty("in.length", 3);
    expect(change(prev, prev.map((p) => ({ id: p.id, x: 1, z: 1, name: "new" })), "id")).toBeUndefined();
  });

  it("combines with rows removed, added and moved", () => {
    const prev = ["a", "b", "c", "d"].map((id) => player(id));
    expect(change(prev, [player("d", { x: 5 }), player("e"), player("a")], "id")).toEqual({
      key: "id",
      removed: ["b", "c"],
      in: [["d", { set: { x: 5 } }]],
      added: [[1, player("e")]],
      order: ["d", "e", "a"],
    });
  });

  it("follows objects at any depth, without a key", () => {
    const next = room();
    next.owner.profile.status.online = false;
    const patch = { in: { owner: { in: { profile: { in: { status: { set: { online: false } } } } } } } };
    expect(change(room(), next)).toEqual(patch);
    expect(change(room(), next, { messages: "id" })).toEqual(patch); // a key adds, it restricts nothing
  });

  it("deletes properties, also those set to undefined", () => {
    const prev = { a: 1, b: { c: 1, d: 2, e: 3 }, f: 4 };
    expect(change(prev, { a: 1, b: { c: 1, d: undefined, e: 3 }, f: undefined } as unknown as typeof prev)).toEqual({
      unset: ["f"],
      in: { b: { unset: ["d"] } },
    });
    expect(change({ a: 1 } as object, { a: 1, b: undefined })).toEqual({});
  });

  it("an object becoming null, a list or a date, and back", () => {
    for (const other of [null, 1, [1], new Date(0), "x"]) {
      expect(change({ a: { b: 1 }, c: 1 } as object, { a: other, c: 1 })).toEqual({ set: { a: other } });
      expect(change({ a: other, c: 1 } as object, { a: { b: 1 }, c: 1 })).toEqual({ set: { a: { b: 1 } } });
    }
  });

  it("a dictionary: one entry changed, added, removed", () => {
    const at = (x: number) => ({ x, y: 0 });
    const five = { u1: at(1), u2: at(2), u3: at(3), u5: at(5), u6: at(6) };
    expect(change(five as object, { ...five, u2: at(9), u3: undefined, u4: at(4) })).toEqual({
      set: { u4: at(4) },
      unset: ["u3"],
      in: { u2: { set: { x: 9 } } },
    });
  });

  it("follows the rows of a list in an object, each list by its own key", () => {
    const next = room();
    next.messages[1]!.author.online = false;
    next.cart[2]!.size = "XL";
    expect(change(room(), next, { messages: "id", cart: "line" })).toEqual({
      in: {
        messages: { key: "id", in: [["m2", { in: { author: { set: { online: false } } } }]] },
        cart: { key: "line", in: [[3, { set: { size: "XL" } }]] },
      },
    });
  });

  it("a list without a key is sent whole, alone", () => {
    const next = room();
    next.messages[1]!.text = "edited";
    expect(change(room(), next, true)).toEqual({ set: { messages: next.messages } });
  });

  it("a list in the rows of a list: whole, or by its key with `rows`", () => {
    const next = room();
    next.messages[0]!.reactions[1]!.emoji = "c";
    expect(change(room(), next, { messages: "id" })).toEqual({
      in: { messages: { key: "id", in: [["m1", { set: { reactions: next.messages[0]!.reactions } }]] } },
    });
    expect(change(room(), next, { messages: { key: "id", rows: { reactions: "userId" } } })).toEqual({
      in: {
        messages: {
          key: "id",
          in: [["m1", { in: { reactions: { key: "userId", in: [["u2", { set: { emoji: "c" } }]] } } }]],
        },
      },
    });
  });

  it("a key that is not unique: the list is sent whole, with one warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const next = room();
    next.cart[2]!.size = "XL";
    for (let i = 0; i < 3; i++) expect(change(room(), next, { cart: "id" })).toEqual({ set: { cart: next.cart } });
    expect(warn.mock.calls).toEqual([[expect.stringContaining('the rows of the list "cart" have no unique "id"')]]);
    warn.mockRestore();
  });

  it("a property named `key` is one like the others", () => {
    const value = (n: number) => ({ key: [{ id: 1, n, a: 0, b: 0 }, { id: 2, n: 0, a: 0, b: 0 }], other: { key: "x", n } });
    expect(change(value(0), value(1), { key: "id" })).toEqual({
      in: { key: { key: "id", in: [[1, { set: { n: 1 } }]] }, other: { set: { n: 1 } } },
    });
  });

  it("what did not change keeps its reference, on the client and in the base", () => {
    const prev = room();
    const next = room();
    next.messages[1]!.author.online = false;
    const { patch, base } = diff(prev, next, { messages: "id" });
    for (const result of [applyPatch(prev, patch!), base as typeof prev]) {
      expect(result).toEqual(next);
      expect(result.owner).toBe(prev.owner);
      expect(result.cart).toBe(prev.cart);
      expect(result.messages[0]).toBe(prev.messages[0]);
      expect(result.messages[1]!.reactions).toBe(prev.messages[1]!.reactions);
      expect(result.messages[1]!.author).not.toBe(prev.messages[1]!.author);
    }
    expect(prev).toEqual(room());
    expect(applyPatch(prev, {})).toBe(prev);
    // the base shares nothing with the value given
    next.messages[1]!.author.name = "changed in place";
    expect((base as typeof prev).messages[1]!.author.name).toBe("Ann");
  });

  it("a `__proto__` property stays data", () => {
    const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;
    const safe = '{"a":1,"b":2,"c":3,"d":4';
    const cases = [
      [`${safe}}`, `${safe},"__proto__":{"admin":true}}`],
      [`${safe},"__proto__":{"x":1,"y":2}}`, `${safe},"__proto__":{"x":1,"y":3}}`],
      [`${safe},"__proto__":{"x":1}}`, `${safe}}`],
    ];
    for (const [from, to] of cases) {
      const { patch, base } = diff(parse(from!), parse(to!), true);
      const result = applyPatch(parse(from!), JSON.parse(JSON.stringify(patch)) as LivePatch);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(JSON.stringify(result)).toBe(JSON.stringify(parse(to!)));
      expect(JSON.stringify(base)).toBe(JSON.stringify(parse(to!)));
    }
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });

  it("cycles and shared objects", () => {
    const tree = (name: string) => {
      const parent: Record<string, unknown> = { name, a: 1, b: 2, c: 3 };
      parent.children = [1, 2, 3].map((id) => ({ id, parent, more: { n: id } }));
      return parent;
    };
    const base = copy(tree("x"));
    expect(diff(base, tree("x"), { children: "id" })).toEqual({ patch: {}, base });
    const changed = diff(base, tree("y"), { children: "id" });
    expect((changed.base as { name: string }).name).toBe("y");
    const { children } = changed.base as { children: { parent: { name: string } }[] };
    expect(children.map((c) => c.parent.name)).toEqual(["y", "y", "y"]);

    // 41 objects, but 2^41 paths.
    const deep = (leaf: number) => {
      let value: object = { leaf, other: 0 };
      for (let i = 0; i < 40; i++) value = { left: value, right: value };
      return value;
    };
    const first = copy(deep(1));
    expect(diff(first, deep(1), true).patch).toEqual({});
    expect(diff(first, deep(2), true).base).toBeDefined();
  });

  it("many objects that become the same one", () => {
    // Each pair is found at once: searched one by one, 100,000 take far longer than the test may.
    const nested = (entry: (i: number) => object) => ({
      a: { b: { c: { items: Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, entry(i)])) } } },
    });
    const shared = { v: 1 };
    const next = nested(() => shared);
    expect(diff(nested((i) => ({ v: i % 2 })), next, true).base).toEqual(next);
  });

  it("applying to something else is an error", () => {
    expect(() => applyPatch([1], { set: { a: 1 } })).toThrow(/no object/);
    expect(() => applyPatch({ a: 1 }, { key: "id" })).toThrow(/no list/);
    expect(() => applyPatch({ a: 1 }, { in: { b: { set: { c: 1 } } } })).toThrow(/no object/);
  });

  it("random trees survive the round trip", () => {
    let seed = 11;
    // The high bits: the low ones of this generator repeat quickly.
    const random = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n);
    const names = ["p", "q", "r", "list"];
    const leaf = () => [0, 1, "a", "b", null, true, new Date(0), new Date(1), undefined][random(9)];
    const value = (depth: number): unknown => (depth > 0 && random(2) ? object(depth - 1) : leaf());
    const list = (depth: number) =>
      Array.from({ length: random(5) }, () => random(9))
        .filter((id, i, ids) => ids.indexOf(id) === i || !random(4)) // a key found twice, sometimes
        .map((id) => ({ id, ...object(depth - 1) }));
    const object = (depth: number): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const name of names) if (random(4)) out[name] = name === "list" && depth > 0 ? list(depth) : value(depth);
      return out;
    };
    const mutate = (v: unknown, depth: number): unknown => {
      if (!random(6)) return value(depth);
      if (Array.isArray(v)) {
        let rows = (v as { id: number }[]).map((r) => (random(3) ? { ...r } : { ...(mutate(r, 1) as object), id: r.id }));
        if (!random(3)) rows = rows.slice(1);
        if (!random(3)) rows.splice(random(rows.length + 1), 0, { id: random(20), ...object(1) });
        if (!random(4)) rows.reverse();
        return rows;
      }
      if (v === null || typeof v !== "object" || v instanceof Date) return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "id" || random(3) ? x : mutate(x, depth - 1)]));
    };
    const rows = { key: "id", rows: { list: "id" } };
    const keys = { p: { list: rows }, q: { list: "id" }, list: rows };
    const seen = { patch: 0, whole: 0, same: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 1500; i++) {
      let current: unknown = object(3);
      let base = copy(current);
      let client = overJson(current);
      for (let step = 0; step < 8; step++) {
        current = { ...(mutate(current, 3) as object) };
        const before = JSON.stringify(base);
        const result = diff(base, current, keys);
        expect(JSON.stringify(base)).toBe(before);
        client = result.patch ? applyPatch(client, overJson(result.patch)) : overJson(current);
        expect(client).toEqual(overJson(current));
        base = result.base;
        expect(overJson(base)).toEqual(client);
        seen[!result.patch ? "whole" : Object.keys(result.patch).length ? "patch" : "same"]++;
      }
    }
    warn.mockRestore();
    for (const count of Object.values(seen)) expect(count, JSON.stringify(seen)).toBeGreaterThan(100);
  });
});

describe("live with an object", () => {
  it("random changes, in place or not, keep the client equal to the server", async () => {
    let seed = 5;
    // The high bits: the low ones of this generator repeat quickly.
    const random = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n);
    type Item = { id: number; text: string; likes: { user: number; n: number }[]; author: { on: boolean; n: number } };
    const item = (id: number): Item => ({ id, text: `t${id}`, likes: [{ user: 1, n: 0 }], author: { on: true, n: 0 } });
    let room = { name: "r", me: { read: 0, muted: false, more: "x" }, items: [1, 2, 3, 4, 5].map(item) };
    const [source, setSource] = createSignal(room);
    const [version, setVersion] = createSignal(0);
    const ctrl = new AbortController();
    const gen = liveStream(() => (version(), source()), {
      signal: ctrl.signal,
      patch: { items: { key: "id", rows: { likes: "user" } } },
    });
    let state: LiveState<typeof room> | undefined;
    const pull = async () => {
      const update = JSON.parse(JSON.stringify((await gen.next()).value)) as LiveUpdate<typeof room>;
      state = applyLiveUpdate(state, update);
      expect(state).toEqual({ status: "ready", value: room, refreshing: false });
      return update.status;
    };
    expect(await pull()).toBe("ready");
    let id = 5;
    for (let i = 1; i <= 300; i++) {
      const at = random(room.items.length);
      const row = room.items[at]!;
      const kind = random(7);
      if (kind === 0) room.me.read = i; // in place, same object
      else if (kind === 1) row.author.n = i;
      else if (kind === 2) row.likes.push({ user: i + 1, n: i });
      else if (kind === 3) room = { ...room, items: [...room.items.slice(1), item(++id)] };
      else if (kind === 4) room = { ...structuredClone(room), name: `n${i}` };
      else if (kind === 5) room = { ...room, items: [{ ...row, text: `e${i}` }, ...room.items.filter((r) => r !== row)] };
      else row.likes[0]!.n = i;
      setSource(room);
      setVersion(i);
      flush();
      expect(await pull()).toBe("patch");
    }
    ctrl.abort();
  });

  it("the same content sends nothing, an empty patch ends a refresh", async () => {
    const [version, setVersion] = createSignal(1);
    const data = createMemo(async () => {
      version();
      await tick(5);
      return { a: 1, b: { c: 2 } };
    });
    const ctrl = new AbortController();
    const c = client(liveStream(data, { signal: ctrl.signal, patch: true }));
    await settle(20);
    setVersion(2);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(1)).toEqual([
      { status: "ready", value: { a: 1, b: { c: 2 } }, refreshing: false },
      { status: "patch", patch: {}, refreshing: true },
      { status: "patch", patch: {}, refreshing: false },
    ]);
  });

  it("a value that cannot be copied is sent whole, then patches start again", async () => {
    const fn = () => 1;
    const [value, setValue] = createSignal<object>({ a: 1, b: 2, c: 3 });
    const gen = liveStream(value, { patch: true });
    const status = async (next?: object) => {
      if (next) setValue(next);
      flush();
      return (await gen.next()).value?.status;
    };
    expect(await status()).toBe("ready");
    expect(await status({ a: 1, b: 2, c: fn })).toBe("ready");
    expect(await status({ a: 1, b: 2, c: 4 })).toBe("ready");
    expect(await status({ a: 1, b: 2, c: 5 })).toBe("patch");
    await gen.return();
  });
});

describe("types of `patch`", () => {
  type Room = {
    name: string;
    tags: string[];
    at: Date;
    owner: { id: string; devices: { deviceId: string; battery: number }[] };
    messages: { id: string; text: string; read: boolean; reactions: { userId: string; emoji: string }[] }[];
    cart?: { line: number; id: string }[] | null;
  };
  type Comment = { id: string; replies: Comment[] };
  const room = (): Room => null!;
  const ok = (...calls: (() => unknown)[]) => expect(calls).not.toHaveLength(0); // for the types: not called

  it("follows the shape of the value", () => {
    ok(
      () => liveStream(room, { patch: true }),
      () => liveStream(room, { patch: { messages: "id", cart: "line" } }),
      () => liveStream(room, { patch: { owner: { devices: "deviceId" } } }),
      () => liveStream(room, { patch: { messages: { key: "id", rows: { reactions: "userId" } } } }),
      () => liveStream((): Room["messages"] | null => null!, { patch: "id" }),
      () => liveStream((): Comment[] => null!, { patch: { key: "id", rows: { replies: { key: "id", rows: { replies: "id" } } } } }),
      () => liveStream((): Record<string, { x: number }> => null!, { patch: true }),
      () => liveStream(() => JSON.parse("null"), { patch: { anything: "id" } })
    );
  });

  it("refuses the rest", () => {
    ok(
      // @ts-expect-error not a property of the rows
      () => liveStream(room, { patch: { messages: "idd" } }),
      // @ts-expect-error not a list of the value
      () => liveStream(room, { patch: { mesages: "id" } }),
      // @ts-expect-error a boolean identifies nothing
      () => liveStream(room, { patch: { messages: "read" } }),
      // @ts-expect-error the key of another list
      () => liveStream(room, { patch: { cart: "userId" } }),
      // @ts-expect-error a text
      () => liveStream(room, { patch: { name: "id" } }),
      // @ts-expect-error a list of texts
      () => liveStream(room, { patch: { tags: "length" } }),
      // @ts-expect-error not a property of the inner rows
      () => liveStream(room, { patch: { messages: { key: "id", rows: { reactions: "id" } } } }),
      // @ts-expect-error a list needs the key of its rows
      () => liveStream((): Room["messages"] => null!, { patch: true }),
      // @ts-expect-error a widened key is neither a key nor absent
      () => liveStream(room, { patch: { messages: "id" as string } }),
      // @ts-expect-error a boolean could mean either type of result
      () => liveStream(room, { patch: true as boolean })
    );
  });

  it("changes what is sent", () => {
    ok(() => {
      expectTypeOf(liveStream(room, { patch: true })).toEqualTypeOf<AsyncGenerator<LiveUpdate<Room>, void, undefined>>();
      expectTypeOf(liveStream(room, { patch: false })).toEqualTypeOf<AsyncGenerator<LiveState<Room>, void, undefined>>();
      expectTypeOf(liveStream(room)).toEqualTypeOf<AsyncGenerator<LiveState<Room>, void, undefined>>();
    });
  });
});
