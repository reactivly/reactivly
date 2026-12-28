// @vitest-environment happy-dom
// A long list followed page by page: no gap, no duplicate, whatever is written meanwhile.
import { os, type RouterClient, type Schema } from "@orpc/server";
import { createSignal } from "@solidjs/signals";
import type { TRPCClient } from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { createLiveClient, createLiveInfiniteStore, type LiveSubscriber, type LiveTopic } from "../src/client/index.js";
import { createLiveQuery, live, type LiveUpdate } from "../src/index.js";
import { useLiveInfinite, type LiveInfiniteState } from "../src/react/index.js";
import { tick, until } from "./helpers/time.js";

type Row = { id: number; name: string };
type Input = { room: string; after?: number; before?: number };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Newest first: ids n × 10 down to 10, with room between them. */
const many = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: (n - i) * 10, name: "x" }));

/** A real `live()` procedure behind a client, without a transport. */
function setup(count = 30, pageSize = 5, delay: () => number = () => 2) {
  const [rows, setRows] = createSignal(many(count));
  const inputs: Input[] = [];
  const open = new Set<Input>();
  const query = createLiveQuery(async (input: Input) => {
    const all = rows();
    await tick(delay());
    if (input.room === "empty") return [];
    const { after, before } = input;
    const range = all.filter((row) => (after === undefined || row.id >= after) && (before === undefined || row.id < before));
    return structuredClone(after === undefined ? range.slice(0, pageSize) : range);
  });
  const serve = live(({ input }: { input: Input; signal?: AbortSignal }) => query(input), { patch: "id" });
  const fail = { next: false };
  async function* feed(input: Input, on: LiveSubscriber<Row[]>): AsyncGenerator<LiveUpdate<Row[]>> {
    if (fail.next) {
      fail.next = false;
      throw new Error("refused");
    }
    inputs.push(input);
    open.add(input);
    try {
      yield* serve({ input, signal: on.signal });
    } finally {
      open.delete(input);
    }
  }
  const client = createLiveClient({ connect: () => ({ feed }), retry: { minDelay: 10, maxDelay: 20 } });
  cleanups.push(() => client.close());
  const topic = client.sources((api) => api).feed as unknown as LiveTopic<Input, Row[]>;
  return { rows, setRows, inputs, open, client, topic, fail };
}

const ids = (list: readonly Row[]) => list.map((row) => row.id);
/** What the UI must always see: sorted, so without a duplicate. */
const sorted = (list: readonly Row[]) => ids(list).every((id, i, all) => i === 0 || id < all[i - 1]!);

describe("createLiveInfiniteStore", () => {
  function follow(s: ReturnType<typeof setup>, pageSize = 5) {
    const store = createLiveInfiniteStore(s.topic, { input: { room: "a" }, cursor: (row) => row.id, pageSize });
    const states: LiveInfiniteState<Row>[] = [];
    const stop = store.subscribe(() => states.push(store.get()));
    cleanups.push(stop);
    /** The list is exactly the top of the table: no gap. */
    const exact = () => JSON.stringify(store.get().items) === JSON.stringify(s.rows().slice(0, store.get().items.length));
    const more = async (length: number) => {
      store.loadMore();
      await until(() => store.get().items.length === length, `${length} rows`);
    };
    return { store, states, stop, exact, more, items: () => ids(store.get().items) };
  }

  it("page after page, to the end", async () => {
    const s = setup(12);
    const f = follow(s);
    expect(f.store.get()).toMatchObject({ status: "loading", items: [], hasMore: false });
    f.store.loadMore(); // nothing to continue from yet
    await until(() => f.items().length === 5, "the first page");
    expect(f.store.get()).toMatchObject({ status: "ready", hasMore: true, loadingMore: false });
    f.store.loadMore();
    f.store.loadMore(); // once
    expect(f.store.get()).toMatchObject({ status: "ready", hasMore: false, loadingMore: true });
    expect(f.items()).toHaveLength(5); // still shown
    await until(() => f.items().length === 10, "the second page");
    await f.more(12);
    expect(f.store.get()).toMatchObject({ status: "ready", hasMore: false, loadingMore: false });
    expect(f.exact()).toBe(true);
    await until(() => s.open.size === 3, "one subscription per page");
    expect([...s.open]).toEqual(
      expect.arrayContaining([
        { room: "a", after: 80 },
        { room: "a", after: 30, before: 80 },
        { room: "a", before: 30 },
      ])
    );
    const { length } = s.inputs;
    f.store.loadMore();
    expect(s.inputs).toHaveLength(length);
  });

  it("rows written anywhere: at the top, around a boundary, deleted at one", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    await f.more(10);
    await f.more(15);
    // More than a page at the top: none is pushed out.
    s.setRows((rows) => [...Array.from({ length: 7 }, (_, i) => ({ id: 1007 - i, name: "new" })), ...rows]);
    await until(() => f.items().length === 22 && f.exact(), "7 more at the top");
    // On both sides of the first boundary (260).
    s.setRows((rows) => [...rows, { id: 261, name: "in" }, { id: 259, name: "in" }].sort((a, b) => b.id - a.id));
    await until(() => f.items().length === 24 && f.exact(), "2 more around the boundary");
    // The rows the pages were cut at.
    s.setRows((rows) => rows.filter((row) => row.id !== 260 && row.id !== 210));
    await until(() => f.items().length === 22 && f.exact(), "2 fewer");
    expect(f.states.every((state) => sorted(state.items))).toBe(true);
  });

  it("new rows before any scroll: none is pushed out", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    f.states.length = 0;
    // At once, before the page is closed on the server, then later.
    s.setRows((rows) => [{ id: 1001, name: "new" }, ...rows]);
    await until(() => f.items().length === 6 && f.exact(), "6 rows");
    s.setRows((rows) => [{ id: 1003, name: "new" }, { id: 1002, name: "new" }, ...rows]);
    await until(() => f.items().length === 8 && f.exact(), "8 rows");
    expect(f.states.every((state) => state.items.some((row) => row.id === 260))).toBe(true);
    await until(() => s.open.size === 1, "one subscription");
    await f.more(13);
    expect(f.exact()).toBe(true);
  });

  it("a short list that fills up at once: none is lost", async () => {
    const s = setup(3);
    const f = follow(s);
    await until(() => f.items().length === 3, "3 rows");
    expect(f.store.get().hasMore).toBe(false);
    f.states.length = 0;
    s.setRows((rows) => [...[104, 103, 102, 101].map((id) => ({ id, name: "new" })), ...rows]);
    await until(() => f.items().length === 7 && f.exact(), "7 rows");
    await until(() => s.open.size === 1, "one subscription");
    expect(f.states.every((state) => state.items.some((row) => row.id === 10))).toBe(true);
    // Until the closed page answers, the new rows are known to be missing.
    expect(f.states.some((state) => state.stale)).toBe(true);
    expect(f.store.get().stale).toBe(false);
    f.store.loadMore();
    await until(() => !f.store.get().loadingMore && !f.store.get().hasMore, "the end");
    expect(f.items()).toHaveLength(7);
  });

  it("random writes while scrolling: always sorted, and exact at the end", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const s = setup(300, 5, () => random(6));
    const f = follow(s);
    let top = 3001;
    for (let i = 0; i < 150; i++) {
      s.setRows((rows) => {
        const next = rows.filter(() => random(40) !== 0);
        const id = 1 + random(3000);
        if (!next.some((row) => row.id === id)) next.push({ id, name: `in ${i}` });
        if (random(3) === 0) next.push({ id: top++, name: `top ${i}` });
        return next.sort((a, b) => b.id - a.id);
      });
      if (random(3) === 0) f.store.loadMore();
      await tick(random(12));
    }
    await until(() => f.exact() && !f.store.get().loadingMore, "the exact list");
    expect(f.items().length).toBeGreaterThan(30);
    expect(f.states.every((state) => sorted(state.items))).toBe(true);
  });

  it("a refused page: lost, with the rows kept, then back", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    f.states.length = 0;
    s.fail.next = true;
    f.store.loadMore();
    await until(() => f.states.some((state) => state.status === "lost"), "the refusal");
    expect(f.states.find((state) => state.status === "lost")).toMatchObject({ error: { message: "refused" } });
    await until(() => f.items().length === 10 && f.store.get().status === "ready", "both pages");
    expect(f.exact()).toBe(true);
    expect(f.states.every((state) => state.items.length >= 5)).toBe(true);
  });

  it("a full page refused when it is closed: its rows are stale until it is back", async () => {
    const s = setup(30, 5, () => 250);
    const f = follow(s);
    await until(() => s.inputs.length === 1, "the first page asked for");
    s.fail.next = true;
    await until(() => f.states.some((state) => state.status === "lost"), "the refusal");
    expect(f.states.find((state) => state.status === "lost")).toMatchObject({ stale: true, items: s.rows().slice(0, 5) });
    await until(() => f.store.get().status === "ready" && !f.store.get().stale, "the page");
    expect(f.exact()).toBe(true);
  });

  it("without a failure, loading pages never makes the list stale", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    await f.more(10);
    await f.more(15);
    expect(f.states.some((state) => state.stale)).toBe(false);
  });

  it("rows that are not objects, 0 included", async () => {
    const [rows, setRows] = createSignal([1, 0]);
    const serve = live(({ input: { after, before } }: { input: Omit<Input, "room">; signal?: AbortSignal }) => {
      const range = rows().filter((row) => (after === undefined || row - 100 >= after) && (before === undefined || row - 100 < before));
      return after === undefined ? range.slice(0, 3) : range;
    });
    const client = createLiveClient({ connect: () => (input: Omit<Input, "room">, on: LiveSubscriber<number[]>) => serve({ input, signal: on.signal }) });
    cleanups.push(() => client.close());
    const topic = client.sources((feed) => ({ feed })).feed as unknown as LiveTopic<Omit<Input, "room">, number[]>;
    const store = createLiveInfiniteStore(topic, { cursor: (row) => row - 100, pageSize: 3 });
    cleanups.push(store.subscribe(() => {}));
    await until(() => store.get().items.length === 2, "2 rows");
    setRows([5, 4, 3, 1, 0]);
    await until(() => store.get().items.length === 5, "5 rows");
    expect(store.get().items).toEqual([5, 4, 3, 1, 0]);
  });

  it("the last listener leaves while a page opens: the page is not followed", async () => {
    let calls = 0;
    const feed = (input: Input, on: LiveSubscriber<Row[]>) => {
      calls++;
      if (input.before !== undefined) throw new Error("refused at once");
      return live(() => many(5))({ signal: on.signal });
    };
    const client = createLiveClient({ connect: () => ({ feed }), retry: { minDelay: 5, maxDelay: 5 } });
    cleanups.push(() => client.close());
    const topic = client.sources((api) => api).feed as unknown as LiveTopic<Input, Row[]>;
    const store = createLiveInfiniteStore(topic, { input: { room: "a" }, cursor: (row) => row.id, pageSize: 5 });
    const stop = store.subscribe(() => store.get().status === "lost" && stop());
    await until(() => calls === 2 && store.get().hasMore, "a closed page");
    store.loadMore();
    expect(calls).toBe(3);
    await tick(60);
    expect(calls).toBe(3); // not tried again
  });

  it("restart(): forgets the rows and the cursors", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    await f.more(10);
    s.client.restart();
    expect(f.store.get()).toMatchObject({ status: "loading", items: [] });
    await until(() => f.items().length === 5, "the first page again");
    await until(() => s.open.size === 1, "one subscription");
    expect([...s.open]).toEqual([{ room: "a", after: 260 }]);
  });

  it("stopped: nothing left; followed again: the same pages", async () => {
    const s = setup();
    const f = follow(s);
    await until(() => f.items().length === 5, "5 rows");
    await f.more(10);
    f.stop();
    await until(() => s.open.size === 0, "no subscription");
    s.setRows((rows) => rows.slice(1));
    cleanups.push(f.store.subscribe(() => {}));
    // The first page is closed: one row fewer. The second still has its five.
    await until(() => f.items().length === 9 && f.exact(), "up to date");
  });
});

describe("createLiveInfiniteStore, on a procedure driven by hand", () => {
  type Sub = { input: Input; on: LiveSubscriber<Row[]>; open: boolean };
  function byHand(answer: (sub: Sub) => void = () => {}) {
    const subs: Sub[] = [];
    const feed = {
      subscribe: (input: Input, on: LiveSubscriber<Row[]>) => {
        const sub = { input, on, open: true };
        subs.push(sub);
        answer(sub);
        return { unsubscribe: () => void (sub.open = false) };
      },
    };
    const client = createLiveClient({ connect: () => ({ feed }) });
    cleanups.push(() => client.close());
    const topic = client.sources((api) => api).feed.subscribe as unknown as LiveTopic<Input, Row[]>;
    const store = createLiveInfiniteStore(topic, { input: { room: "a" }, cursor: (row) => row.id, pageSize: 3 });
    return { subs, store, client, open: () => subs.filter((sub) => sub.open) };
  }
  const ready = (value: Row[]) => ({ status: "ready" as const, value, refreshing: false });
  const at = (...list: number[]): Row[] => list.map((id) => ({ id, name: "x" }));

  it("a cut before a closed page answers: stale until it does", () => {
    const h = byHand();
    cleanups.push(h.store.subscribe(() => {}));
    h.subs[0]!.on.onData(ready(at(3, 2, 1)));
    expect(h.store.get()).toMatchObject({ status: "ready", stale: false });
    h.subs[1]!.on.onConnectionStateChange({ state: "connecting", error: new Error("cut") });
    expect(h.store.get()).toMatchObject({ status: "ready", stale: true, items: at(3, 2, 1) });
    h.subs[1]!.on.onData(ready(at(3, 2, 1)));
    expect(h.store.get()).toMatchObject({ status: "ready", stale: false });
  });

  it("a closed page that answers with the very same array has answered", () => {
    const h = byHand();
    cleanups.push(h.store.subscribe(() => {}));
    const rows = at(2, 1);
    h.subs[0]!.on.onData(ready(rows));
    h.subs[0]!.on.onData(ready(at(5, 4, 3)));
    expect(h.store.get()).toMatchObject({ stale: true, items: rows });
    h.subs[1]!.on.onData(ready(rows));
    expect(h.store.get()).toMatchObject({ stale: false, items: rows });
  });

  it("restart() before a closed page answers: its rows are forgotten too", () => {
    const h = byHand();
    cleanups.push(h.store.subscribe(() => {}));
    h.subs[0]!.on.onData(ready(at(3, 2, 1)));
    h.client.restart();
    expect(h.store.get()).toMatchObject({ status: "loading", items: [], hasMore: false });
    expect(h.open().map((sub) => sub.input)).toEqual([{ room: "a" }]);
  });

  it("a listener that leaves and comes back while a page opens: nothing left after it", () => {
    const h = byHand(({ input, on }) => on.onData(ready(input.before === undefined ? at(3, 2, 1) : at(0))));
    let stop = () => {};
    let back = false;
    const listener = () => {
      if (h.store.get().items.length < 4 || back) return;
      back = true;
      stop();
      stop = h.store.subscribe(listener);
    };
    stop = h.store.subscribe(listener);
    h.store.loadMore();
    expect(back).toBe(true);
    expect(ids(h.store.get().items)).toEqual([3, 2, 1, 0]);
    expect(h.open()).toHaveLength(2);
    stop();
    expect(h.open()).toEqual([]);
  });
});

describe("useLiveInfinite", () => {
  it("one list, live, that starts again for another input", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    const s = setup();
    const states: { room: string; state: ReturnType<typeof useLiveInfinite<Input, Row>> }[] = [];
    function Feed({ room }: { room: string }) {
      states.push({ room, state: useLiveInfinite(s.topic, { input: { room }, cursor: (row) => row.id, pageSize: 5 }) });
      return null;
    }
    const dom = (globalThis as unknown as { document: { createElement(tag: string): Element } }).document;
    const root = createRoot(dom.createElement("div"));
    cleanups.push(() => root.unmount());
    const render = (room: string) => root.render(createElement(StrictMode, null, createElement(Feed, { room })));
    const last = () => states.at(-1)?.state;
    render("a");
    await until(() => last()?.items.length === 5, "the first page");
    last()!.loadMore();
    await until(() => last()?.items.length === 10, "the second page");
    s.setRows((rows) => [{ id: 999, name: "new" }, ...rows]);
    await until(() => last()?.items.length === 11, "a new row");
    expect(ids(last()!.items)).toEqual(ids(s.rows().slice(0, 11)));
    await until(() => s.open.size === 2, "two subscriptions");

    render("empty");
    await until(() => states.at(-1)?.room === "empty" && last()?.status === "ready", "another list");
    expect(states.filter((one) => one.room === "empty").every((one) => one.state.items.length === 0)).toBe(true);
    await until(() => s.open.size === 1, "one subscription");
    root.unmount();
    await until(() => s.open.size === 0, "none");
  });
});

// Checked by the compiler, never called.
const t = initTRPC.create();
const rows = (): Row[] => [];
const tr = t.router({
  feed: t.procedure.input((x: unknown) => x as Input).subscription(live(rows, { patch: "id" })),
  all: t.procedure.input((x: unknown) => x as Omit<Input, "room">).subscription(live(rows)),
  other: t.procedure.input((x: unknown) => x as { limit: number }).subscription(live(rows)),
});
const or = { feed: os.input({ "~standard": null! } as Schema<Input, Input>).handler(live(rows, { patch: "id" })) };
declare const c: { a: TRPCClient<typeof tr>; o: RouterClient<typeof or> };
function Types() {
  const f = createLiveClient({ connect: () => c });
  const lt = f.sources(({ a }) => a);
  const lo = f.sources(({ o }) => o);
  const options = { cursor: (row: Row) => row.id, pageSize: 20 };
  expectTypeOf(useLiveInfinite(lt.feed.subscribe, { input: { room: "a" }, cursor: (row) => row.id, pageSize: 20 }).items).toEqualTypeOf<readonly Row[]>();
  expectTypeOf(useLiveInfinite(lo.feed, { input: { room: "a" }, cursor: (row) => row.id, pageSize: 20 }).items).toEqualTypeOf<readonly Row[]>();
  useLiveInfinite(lt.all.subscribe, options);
  // @ts-expect-error the room is missing
  useLiveInfinite(lt.feed.subscribe, options);
  // @ts-expect-error not the type of the cursor
  useLiveInfinite(lt.all.subscribe, { cursor: (row) => row.name, pageSize: 20 });
  // @ts-expect-error a procedure without `after` and `before`
  useLiveInfinite(lt.other.subscribe, { ...options, input: { limit: 1 } });
}
void [Types, tr, or];
