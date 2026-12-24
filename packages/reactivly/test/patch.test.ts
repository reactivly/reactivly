import { describe, expect, expectTypeOf, it } from "vitest";
import { createMemo, createProjection, createSignal, flush } from "@solidjs/signals";
import { liveStream, type LiveState, type LiveUpdate } from "../src/index.js";
import { copy, diffList, equal } from "../src/core/patch.js";
import { applyLiveUpdate, applyPatch, liveStates } from "../src/client/index.js";
import { settle, tick } from "./helpers/time.js";

type Row = { id: number; name: string; tags?: string[]; at?: Date };
const row = (id: number, name = `r${id}`): Row => ({ id, name });
const rows = (...ids: number[]) => ids.map((id) => row(id));

/** diff, then apply: the result must be `next`. */
function roundTrip(prev: Row[], next: Row[]) {
  const patch = diffList<Row>(prev, next, "id");
  if (patch) expect(applyPatch(prev, patch)).toEqual(next);
  return patch;
}

describe("diffList / applyPatch", () => {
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
    expect(roundTrip(prev, next)).toEqual({ key: "id", updated: [next[1], next[2]] });
  });

  it("an unchanged list gives an empty patch", () => {
    const list = rows(1, 2);
    expect(roundTrip(list, list)).toEqual({ key: "id" });
    expect(roundTrip(list, rows(1, 2))).toEqual({ key: "id" });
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
    expect(roundTrip(rows(1, 2, 3, 4), rows(5, 1, 3, 6, 4))?.order).toBeUndefined();
  });

  it("falls back to the full value when a patch is not worth it or not possible", () => {
    expect(diffList(rows(1, 2), rows(3, 4), "id")).toBeUndefined(); // every row is new
    expect(diffList(rows(1, 2), [row(1, "a"), row(2, "b")], "id")).toBeUndefined(); // every row changed
    expect(diffList(rows(1, 2), [], "id")).toBeUndefined(); // [] is smaller
    expect(diffList(undefined, rows(1, 2), "id")).toBeUndefined(); // no list yet
    expect(diffList({ id: 1 }, { id: 1 }, "id")).toBeUndefined(); // not a list
    expect(diffList(rows(1, 2), [row(1), row(1)], "id")).toBeUndefined(); // duplicate key
    expect(diffList(rows(1, 2), [row(1), { name: "x" }], "id")).toBeUndefined(); // no key
    expect(diffList(rows(1, 2), [row(1), 2], "id")).toBeUndefined(); // not a row
    expect(diffList([{ id: {} }, row(2)], [{ id: {} }, row(2)], "id")).toBeUndefined(); // key not a string or number
  });

  it("string keys", () => {
    const prev = [{ slug: "a" }, { slug: "b" }, { slug: "c" }];
    const next = [{ slug: "c" }, { slug: "a" }, { slug: "b" }];
    const patch = diffList<{ slug: string }>(prev, next, "slug");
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

  it.each([false, true])("compares rows with a cycle (partial: %s)", (partial) => {
    const cyclic = (name: string) => {
      const item: Record<string, unknown> = { id: 1, a: 1, b: 2, c: 3 };
      item.self = item;
      item.name = name;
      return item;
    };
    const other = { id: 2, a: 1, b: 2, c: 3 };
    const base = copy([cyclic("x"), other]);
    expect(diffList(base, [cyclic("x"), other], "id", [], partial)).toEqual({ key: "id" });
    const patch = diffList<{ id: number }>(base, [cyclic("y"), other], "id", [], partial)!;
    expect(patch.updated ?? patch.changed).toHaveLength(1);
  });

  it("partial: sends an own property equal to the one the old row inherits", () => {
    const base = { id: 1, a: 1, b: 2, c: 3, d: 4 };
    const next = { id: 1, b: 2, c: 3, d: 4 };
    Object.defineProperty(next, "__proto__", { value: Object.prototype, enumerable: true });
    const other = { id: 2, a: 1, b: 2, c: 3, d: 4 };
    const { changed } = diffList<typeof next>([base, other], [next, other], "id", [], true)!;
    const [, set, unset] = changed![0]!;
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

  it("a patch without a list is a protocol error", () => {
    expect(() =>
      applyLiveUpdate<Row[]>({ status: "loading" }, { status: "patch", patch: { key: "id" }, refreshing: false })
    ).toThrow(/without a list/);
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

describe("live with key", () => {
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
    const c = client(liveStream(() => posts, { signal: ctrl.signal, key: "id" }));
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
    const c = client(liveStream(() => data, { signal: ctrl.signal, key: "id" }));
    await settle(20);
    setId(2);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(2)).toEqual([
      { status: "patch", patch: { key: "id" }, refreshing: true },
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
    const c = client(liveStream(() => data, { signal: ctrl.signal, key: "id" }));
    await settle(20);
    setVersion(2);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(2)).toEqual([
      { status: "patch", patch: { key: "id" }, refreshing: true },
      { status: "patch", patch: { key: "id" }, refreshing: false },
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
    const c = client(liveStream(() => data, { signal: ctrl.signal, key: "id" }));
    await settle(20);
    setN(2);
    await settle(20);
    setN(3);
    await settle(20);
    ctrl.abort();
    await c.done;
    expect(c.updates.at(-1)).toEqual({ status: "patch", patch: { key: "id" }, refreshing: false });
    expect(c.state()).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
  });

  it("a per-subscriber view sends nothing when only rows it leaves out change", async () => {
    // A shared list, and one subscriber's view of it: every row but its own.
    const [players, setPlayers] = createSignal<Row[]>(rows(1, 2, 3));
    const me = 1;
    const others = createMemo(() => players().filter((p) => p.id !== me));
    const ctrl = new AbortController();
    const c = client(liveStream(others, { signal: ctrl.signal, key: "id" }));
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
    const gen = liveStream(list, { key: "id" });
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
    const c = client(liveStream(() => data, { signal: ctrl.signal, key: "id" }));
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
    const c = client(liveStream(value, { signal: ctrl.signal, key: "id" }));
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
    const a = liveStream(list, { key: "id" });
    await a.next();
    setList(rows(1, 2, 3));
    await settle();
    expect((await a.next()).value?.status).toBe("patch");
    const b = liveStream(list, { key: "id" });
    expect((await b.next()).value).toEqual({ status: "ready", value: rows(1, 2, 3), refreshing: false });
    await a.return();
    await b.return();
  });

  it("live without key is unchanged", async () => {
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
    const gen = liveStream(list, { key: "id" });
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
    const gen = liveStream(() => (version(), list), { key: "id" });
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

  it("a row whose copy was reused is still compared by content", async () => {
    // Row 1 stays the same for two updates (its copy is reused, also after moving), then
    // changes in place, nested data included.
    const first: Row = { id: 1, name: "r1", tags: ["a"] };
    const [list, setList] = createSignal<Row[]>([first, row(2), row(3)]);
    const gen = liveStream(list, { key: "id" });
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
      patch: { key: "id", updated: [{ id: 1, name: "r1", tags: ["a", "b"] }] },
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
    const gen = liveStream(() => (version(), list()), { signal: ctrl.signal, key: "id" });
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
      const c = client(liveStream(() => (version(), value), { signal: ctrl.signal, key: "id" }));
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
    const gen = liveStream(list, { key: "id" });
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
    const options = { signal: new AbortController().signal, key: "id" as string };
    // @ts-expect-error a `string` key is neither a key of Row nor absent
    void liveStream(list, options);
    expectTypeOf(liveStream(list, { key: "id" })).toEqualTypeOf<AsyncGenerator<LiveUpdate<Row[]>, void, undefined>>();
    expectTypeOf(liveStream(list, {})).toEqualTypeOf<AsyncGenerator<LiveState<Row[]>, void, undefined>>();
  });
});

describe("partial rows", () => {
  type Player = { id: string; x: number; z: number; name: string; target?: string; pos?: { y: number; tags: string[] } };
  const player = (id: string, more: Partial<Player> = {}): Player => ({ id, x: 0, z: 0, name: `p${id}`, ...more });
  const overJson = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  /** diff with `partial`, then apply what JSON keeps of it: the result must be `next`. */
  const change = (prev: Player[], next: Player[]) => {
    const patch = diffList<Player>(prev, next, "id", undefined, true);
    if (patch) expect(applyPatch(overJson(prev), overJson(patch))).toEqual(overJson(next));
    return patch;
  };

  it("sends only the properties that changed", () => {
    const prev = [player("a"), player("b"), player("c")];
    expect(change(prev, [player("a"), player("b", { x: 12 }), player("c")])).toEqual({
      key: "id",
      changed: [["b", { x: 12 }]],
    });
  });

  it("still patches when every row changed a little", () => {
    const prev = [player("a"), player("b")];
    const next = [player("a", { x: 1 }), player("b", { x: 2 })];
    expect(change(prev, next)).toEqual({ key: "id", changed: [["a", { x: 1 }], ["b", { x: 2 }]] });
    expect(diffList(prev, next, "id")).toBeUndefined(); // whole rows: as much as the list
  });

  it("sends a row whole when nearly all of it changed, and the list when all rows did", () => {
    const prev = [player("a"), player("b")];
    const b = player("b", { x: 1, z: 1, name: "new" });
    expect(change(prev, [player("a"), b])).toEqual({ key: "id", updated: [b] });
    expect(change(prev, [player("a", { x: 1, z: 1, name: "new" }), b])).toBeUndefined();
  });

  it("deletes properties, also those set to undefined", () => {
    const prev = [player("a", { target: "b", pos: { y: 1, tags: [] } }), player("b")];
    expect(change(prev, [player("a", { target: undefined }), player("b")])).toEqual({
      key: "id",
      changed: [["a", {}, ["target", "pos"]]],
    });
    // absent and undefined are the same in JSON: nothing to send
    expect(change([player("a")], [player("a", { target: undefined })])).toEqual({ key: "id" });
  });

  it("sends a nested value whole", () => {
    const prev = [player("a", { pos: { y: 1, tags: ["t"] } }), player("b")];
    expect(change(prev, [player("a", { pos: { y: 2, tags: ["t"] } }), player("b")])).toEqual({
      key: "id",
      changed: [["a", { pos: { y: 2, tags: ["t"] } }]],
    });
  });

  it("combines with rows removed, added and moved", () => {
    const prev = ["a", "b", "c", "d"].map((id) => player(id));
    expect(change(prev, [player("d", { x: 5 }), player("e"), player("a")])).toEqual({
      key: "id",
      removed: ["b", "c"],
      changed: [["d", { x: 5 }]],
      added: [[1, player("e")]],
      order: ["d", "e", "a"],
    });
  });

  it("applying a change mutates nothing and keeps the other rows", () => {
    const list = [player("a", { target: "b" }), player("b")];
    const before = structuredClone(list);
    const result = applyPatch(list, { key: "id", changed: [["a", { x: 1 }, ["target"]]] });
    expect(list).toEqual(before);
    expect(result[1]).toBe(list[1]);
    expect(result[0]).toStrictEqual(player("a", { x: 1 }));
  });

  it("a `__proto__` property stays data", () => {
    const evil = JSON.parse('{"id":"a","x":0,"z":0,"name":"n","__proto__":{"admin":true}}') as Player;
    const patch = diffList<Player>([player("a", { name: "n" }), player("b")], [evil, player("b")], "id", undefined, true)!;
    const [first] = applyPatch([player("a", { name: "n" }), player("b")], overJson(patch));
    expect(Object.getPrototypeOf(first)).toBe(Object.prototype);
    expect(JSON.stringify(first)).toBe(JSON.stringify(evil));
  });

  it("live: random changes, in place or not, keep the client equal to the server", async () => {
    let seed = 11;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    let current = ["a", "b", "c", "d", "e"].map((id) => player(id));
    const [list, setList] = createSignal<Player[]>(current);
    const [version, setVersion] = createSignal(0);
    const ctrl = new AbortController();
    const gen = liveStream(() => (version(), list()), { signal: ctrl.signal, key: "id", partial: true });
    let state: LiveState<Player[]> | undefined;
    const pull = async () => {
      const update = overJson((await gen.next()).value as LiveUpdate<Player[]>);
      state = applyLiveUpdate(state, update);
      expect(state).toEqual({ status: "ready", value: overJson(current), refreshing: false });
      return update;
    };
    await pull();
    const seen = new Set<string>();
    for (let i = 1; i <= 300; i++) {
      const at = random(current.length);
      const kind = random(7);
      const p = current[at]!;
      if (kind === 0) p.x = i; // in place, same array
      else if (kind === 1) current = current.map((q) => ({ ...q, x: q.x + 1, z: i })); // all move
      else if (kind === 2) p.pos = { y: i, tags: [...(p.pos?.tags ?? []).slice(-2), `t${i}`] };
      else if (kind === 3 && p.target) delete p.target;
      else if (kind === 3) p.target = `t${i}`;
      else if (kind === 4) current = [...current.slice(0, at), player(`n${i}`), ...current.slice(at)];
      else if (kind === 5 && current.length > 3) current = current.filter((q) => q !== p);
      else current = [...current.slice(1), { ...current[0]!, name: `m${i}` }];
      setList(current);
      setVersion(i);
      flush();
      const update = await pull();
      if (update.status === "patch") Object.keys(update.patch).forEach((k) => seen.add(k));
    }
    for (const part of ["changed", "added", "removed", "order"]) expect(seen).toContain(part);
    ctrl.abort();
  });

  it("live: an unchanged list sends nothing, a change is still found after it", async () => {
    const [list, setList] = createSignal([player("a"), player("b")]);
    const ctrl = new AbortController();
    const c = client(liveStream(list, { signal: ctrl.signal, key: "id", partial: true }));
    await settle();
    setList([player("a"), player("b")]);
    await settle();
    setList([player("a", { x: 1 }), player("b")]);
    await settle();
    ctrl.abort();
    await c.done;
    expect(c.updates.slice(1)).toEqual([
      { status: "patch", patch: { key: "id", changed: [["a", { x: 1 }]] }, refreshing: false },
    ]);
  });

  it("`partial` needs `key`", () => {
    const list = () => [player("a")];
    // @ts-expect-error without `key`, there is no patch
    void liveStream(list, { partial: true });
  });
});
