// @vitest-environment happy-dom
import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createLiveClient, createLiveStore, type LiveClientSource, type LiveClientState, type LiveSource } from "../src/client/index.js";
import { useLive, type LiveState, type LiveUpdate, type UseLiveOptions } from "../src/react/index.js";

type Row = { id: number; name: string };
type On<U extends LiveUpdate<unknown> | { status: "patch" }> = Parameters<LiveSource<U>["subscribe"]>[0];
const ready = <T>(value: T, refreshing = false) => ({ status: "ready" as const, value, refreshing });
const patch = (p: object) => ({ status: "patch", patch: { key: "id", ...p }, refreshing: false }) as LiveUpdate<Row[]>;
const dom = (globalThis as unknown as { document: { createElement(tag: string): Element & { innerHTML: string; textContent: string | null } } }).document;

/** A procedure driven by hand, called as tRPC does (`{ unsubscribe }`). */
function procedure<T>() {
  const subs: { input: unknown; on: On<LiveUpdate<T>>; open: boolean }[] = [];
  const source = (input?: unknown, enabled = true) => ({
    queryKey: [["posts"], { input }],
    enabled,
    subscribe: (on: On<LiveUpdate<T>>) => {
      const sub = { input, on, open: true };
      subs.push(sub);
      return { unsubscribe: () => void (sub.open = false) };
    },
  });
  return { subs, source, last: () => subs.at(-1)!, open: () => subs.filter((s) => s.open).map((s) => s.input) };
}

const roots: Root[] = [];
/** Renders the hook; `states` has the state of every render. */
function mount<T>(first: LiveSource<LiveUpdate<T>>, options?: UseLiveOptions, wrap = (node: ReactNode) => node) {
  const states: LiveClientState<unknown>[] = [];
  function Component(props: { source: LiveSource<LiveUpdate<T>> }) {
    states.push(useLive(props.source, options));
    return null;
  }
  const root = createRoot(dom.createElement("div"));
  roots.push(root);
  const render = (source: LiveSource<LiveUpdate<T>>) => act(() => root.render(wrap(createElement(Component, { source }))));
  render(first);
  return { states, render, last: () => states.at(-1), unmount: () => act(() => root.unmount()) };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useLive", () => {
  it("gives whole states, from whole values and from patches", () => {
    const p = procedure<Row[]>();
    const hook = mount(p.source());
    expect(hook.last()).toEqual({ status: "loading" });
    act(() => p.last().on.onData(ready([{ id: 1, name: "a" }, { id: 2, name: "b" }])));
    const [first] = (hook.last() as { value: Row[] }).value;
    // Several at once, in one render: none is lost.
    act(() => {
      p.last().on.onData(patch({ updated: [{ id: 2, name: "B" }] }));
      p.last().on.onData(patch({ added: [[2, { id: 3, name: "c" }]] }));
    });
    expect(hook.last()).toEqual(ready([{ id: 1, name: "a" }, { id: 2, name: "B" }, { id: 3, name: "c" }]));
    expect((hook.last() as { value: Row[] }).value[0]).toBe(first);
    act(() => p.last().on.onData(ready([{ id: 9, name: "z" }]))); // a whole value again
    expect(hook.last()).toEqual(ready([{ id: 9, name: "z" }]));
  });

  it("does not subscribe again when the component renders with the same key", () => {
    const p = procedure<number>();
    const hook = mount(p.source({ a: 1, b: 2 }));
    act(() => p.last().on.onData(ready(1)));
    hook.render(p.source({ b: 2, a: 1 }));
    expect(p.subs).toHaveLength(1);
    expect(hook.last()).toEqual(ready(1));
    hook.unmount();
    expect(p.open()).toEqual([]);
    expect(p.last().on.signal.aborted).toBe(true);
  });

  it("another key: loading at once, never the value of the previous key", () => {
    const p = procedure<string>();
    const hook = mount(p.source(1));
    act(() => p.last().on.onData(ready("one")));
    const before = hook.states.length;
    hook.render(p.source(2));
    expect(p.open()).toEqual([2]);
    act(() => p.subs[0]!.on.onData(ready("late")));
    act(() => p.last().on.onData(ready("two")));
    const after = hook.states.slice(before);
    expect(after.every((s) => s.status === "loading" || (s as { value: string }).value === "two")).toBe(true);
    expect(hook.last()).toEqual(ready("two"));
  });

  it("keepPrevious: the previous value, refreshing, until the new one", () => {
    const p = procedure<string>();
    const hook = mount(p.source(1), { keepPrevious: true });
    act(() => p.last().on.onData(ready("one")));
    hook.render(p.source(2));
    expect(hook.last()).toEqual(ready("one", true));
    act(() => p.last().on.onData({ status: "loading" }));
    expect(hook.last()).toEqual(ready("one", true));
    hook.render(p.source(3)); // before the value of 2
    expect(hook.last()).toEqual(ready("one", true));
    act(() => p.last().on.onData(ready("three")));
    expect(hook.last()).toEqual(ready("three"));
    // An error of the new one does not come with a value that is not its own.
    hook.render(p.source(4));
    act(() => p.last().on.onData({ status: "error", error: { message: "no" } }));
    expect(hook.last()).toEqual({ status: "error", error: { message: "no" } });
  });

  it("enabled: false subscribes to nothing, until it is true", () => {
    const p = procedure<number>();
    const hook = mount(p.source(1, false));
    expect(p.subs).toHaveLength(0);
    expect(hook.last()).toEqual({ status: "loading" });
    hook.render(p.source(1));
    act(() => p.last().on.onData(ready(1)));
    expect(hook.last()).toEqual(ready(1));
    hook.render(p.source(1, false));
    expect(p.open()).toEqual([]);
    expect(hook.last()).toEqual({ status: "loading" });
  });

  it("starts an ended subscription again, with the last value meanwhile", () => {
    const p = procedure<number>();
    const hook = mount(p.source(), { retry: { minDelay: 100, when: (e) => (e as Error).message !== "refused" } });
    act(() => p.last().on.onData(ready(1)));
    act(() => p.last().on.onError(new Error("lost")));
    expect(hook.last()).toEqual({ status: "lost", error: { message: "lost" }, value: 1, stale: true });
    act(() => vi.advanceTimersByTime(101));
    expect(p.subs).toHaveLength(2);
    act(() => p.last().on.onData(ready(2)));
    expect(hook.last()).toEqual(ready(2));
    act(() => p.last().on.onError(new Error("refused")));
    act(() => vi.advanceTimersByTime(60_000));
    expect(p.subs).toHaveLength(2);
  });

  it("shows a cut and the return, even with the same value", () => {
    const p = procedure<string>();
    const container = dom.createElement("div");
    const App = () => {
      const state = useLive(p.source());
      if (state.status === "loading") return "…";
      return createElement("p", null, "value" in state ? state.value : "", state.stale ? " (reconnecting)" : "");
    };
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(createElement(App)));
    act(() => p.last().on.onData(ready("one")));
    expect(container.textContent).toBe("one");
    act(() => p.last().on.onConnectionStateChange({ state: "connecting", error: new Error("closed") }));
    expect(container.textContent).toBe("one (reconnecting)");
    act(() => p.last().on.onConnectionStateChange({ state: "pending", error: null }));
    expect(container.textContent).toBe("one (reconnecting)");
    act(() => p.last().on.onData(ready("one")));
    expect(container.textContent).toBe("one");
  });

  it("follows a stream (oRPC), and aborts it", async () => {
    let signal: AbortSignal | undefined;
    let send!: (update: LiveUpdate<Row[]>) => void;
    const source: LiveSource<LiveUpdate<Row[]>> = {
      queryKey: ["rows"],
      subscribe: async (on) => {
        signal = on.signal;
        return (async function* () {
          for (;;) yield await new Promise<LiveUpdate<Row[]>>((r) => (send = r));
        })();
      },
    };
    const hook = mount(source);
    await act(async () => {});
    await act(async () => send(ready([{ id: 1, name: "a" }])));
    await act(async () => send(patch({ removed: [1] })));
    expect(hook.last()).toEqual(ready([]));
    hook.unmount();
    expect(signal!.aborted).toBe(true);
  });

  it("StrictMode: one subscription stays open, and works", () => {
    const p = procedure<number>();
    const hook = mount(p.source(), {}, (node) => createElement(StrictMode, null, node));
    expect(p.open()).toHaveLength(1);
    act(() => p.last().on.onData(ready(1)));
    expect(hook.last()).toEqual(ready(1));
    hook.unmount();
    expect(p.open()).toEqual([]);
  });

  it("server rendering: loading, no subscription, then hydrates", () => {
    const p = procedure<number>();
    const App = () => createElement("p", null, JSON.stringify(useLive(p.source())));
    const container = dom.createElement("div");
    container.innerHTML = renderToString(createElement(App));
    expect(container.textContent).toBe('{"status":"loading"}');
    expect(p.subs).toHaveLength(0);
    const errors: unknown[] = [];
    act(() => void roots.push(hydrateRoot(container, createElement(App), { onRecoverableError: (e) => errors.push(e) })));
    act(() => p.last().on.onData(ready(1)));
    expect(container.textContent).toBe(JSON.stringify(ready(1)));
    expect(errors).toEqual([]);
  });

  it("infers the value, and refuses what live() does not send", () => {
    // Checked by the compiler, never called.
    const Types = (text: LiveSource<LiveState<string | null>>) => {
      const whole = useLive(text);
      expectTypeOf(whole).toEqualTypeOf<LiveClientState<string | null>>();
      const list = useLive(procedure<Row[]>().source());
      expectTypeOf(list).toEqualTypeOf<LiveClientState<Row[]>>();
      const stream = useLive({ queryKey: [], subscribe: async () => (async function* (): AsyncGenerator<LiveUpdate<Row[]>> {})() });
      expectTypeOf(stream).toEqualTypeOf<LiveClientState<Row[]>>();
      // @ts-expect-error a subscription that is not a live one
      useLive({ queryKey: [], subscribe: async () => (async function* (): AsyncGenerator<number> {})() });
    };
    expect(Types).toBeTypeOf("function");
  });
});

describe("with the source of a client", () => {
  /** A client whose connections, and the subscriptions on them, are driven by hand. */
  function setup() {
    type Sub = { connection: number; input: string | undefined; on: On<LiveUpdate<string>>; open: boolean };
    const subs: Sub[] = [];
    let connections = 0;
    const client = createLiveClient({
      connect: () => {
        const connection = ++connections;
        return {
          subscribe: (input: string | undefined, on: On<LiveUpdate<string>>) => {
            const sub: Sub = { connection, input, on, open: true };
            subs.push(sub);
            return { unsubscribe: () => void (sub.open = false) };
          },
        };
      },
      retry: { minDelay: 100 },
    });
    const source = (input?: string) => client.source("text", (api) => api.subscribe, input);
    return { client, subs, source, last: () => subs.at(-1)!, open: () => subs.filter((s) => s.open).map((s) => s.input) };
  }
  function mountSource(first: LiveClientSource<string>, options?: { keepPrevious?: boolean }, wrap = (node: ReactNode) => node) {
    const states: LiveClientState<string>[] = [];
    function Component(props: { source: LiveClientSource<string> }) {
      states.push(useLive(props.source, options));
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    const render = (source: LiveClientSource<string>) => act(() => root.render(wrap(createElement(Component, { source }))));
    render(first);
    return { states, render, last: () => states.at(-1), unmount: () => act(() => root.unmount()) };
  }

  it("shares the connection, and subscribes once per name and input", () => {
    const s = setup();
    const a = mountSource(s.source("a"));
    const b = mountSource(s.source("b"));
    expect(s.subs.map((sub) => sub.connection)).toEqual([1, 1]);
    act(() => s.subs[0]!.on.onData(ready("A")));
    a.render(s.source("a")); // a new object, the same subscription
    expect(s.subs).toHaveLength(2);
    expect(a.last()).toEqual(ready("A"));
    expect(b.last()).toEqual({ status: "loading" });
    a.render(s.source("c"));
    expect(a.last()).toEqual({ status: "loading" });
    expect(s.open()).toEqual(["b", "c"]);
    a.unmount();
    b.unmount();
    expect(s.open()).toEqual([]);
  });

  it("takes a bigint as its input, which is not the number nor the string", () => {
    const inputs: unknown[] = [];
    const client = createLiveClient({
      connect: () => (input: unknown) => (inputs.push(input), { unsubscribe: () => {} }),
    });
    const source = (input: unknown) => client.source("byId", (call) => call, input) as LiveClientSource<string>;
    const others = [1, "1", { "reactivly:bigint": "1" }, { n: "1", bigint: true }, { bigint: true, n: "1" }];
    const all = [...others.flatMap((other) => [1n, other]), { id: 1n }, { id: others[3] }];
    const { render } = mountSource(source(1n));
    for (const input of all) render(source(input));
    expect(inputs).toEqual(all);
  });

  it("the same name in another client is another subscription", () => {
    const s = setup();
    const other = setup();
    const hook = mountSource(s.source());
    act(() => s.last().on.onData(ready("one")));
    hook.render(other.source());
    expect(hook.last()).toEqual({ status: "loading" });
    expect([s.open(), other.open()]).toEqual([[], [undefined]]);
  });

  it("starts again with the delays of the client, and tells a lost subscription from an error it reads", () => {
    const s = setup();
    const hook = mountSource(s.source());
    act(() => s.last().on.onData(ready("one")));
    act(() => s.last().on.onData({ status: "error", error: { message: "no" } }));
    expect(hook.last()).toEqual({ status: "error", error: { message: "no" }, value: "one" });
    act(() => s.last().on.onError(new Error("cut")));
    expect(hook.last()).toEqual({ status: "lost", error: { message: "cut" }, value: "one", stale: true });
    act(() => vi.advanceTimersByTime(101));
    act(() => s.last().on.onData(ready("one")));
    expect(hook.last()).toEqual(ready("one"));
  });

  it.each([false, true])("restart(): loading at once, never the value of the previous account (keepPrevious: %s)", (keepPrevious) => {
    const s = setup();
    const hook = mountSource(s.source("x"), { keepPrevious });
    act(() => s.last().on.onData(ready("ann")));
    if (keepPrevious) {
      hook.render(s.source("y"));
      expect(hook.last()).toEqual(ready("ann", true));
    }
    const before = hook.states.length;
    const old = s.last();
    act(() => s.client.restart());
    expect(hook.last()).toEqual({ status: "loading" });
    act(() => old.on.onData(ready("late")));
    act(() => s.last().on.onData({ status: "loading" }));
    act(() => s.last().on.onError(new Error("cut")));
    expect(hook.last()).toEqual({ status: "lost", error: { message: "cut" } });
    act(() => vi.advanceTimersByTime(101));
    act(() => s.last().on.onData(ready("bob")));
    expect(hook.last()).toEqual(ready("bob"));
    expect(s.last().connection).toBe(2);
    expect(JSON.stringify(hook.states.slice(before))).not.toMatch(/ann|late/);
  });

  it("restart() while a component is hidden: the previous value is not shown again", () => {
    const s = setup();
    const store = createLiveStore(s.source());
    store.subscribe(() => {})(); // comes and goes
    const stop = store.subscribe(() => {});
    s.last().on.onData(ready("ann"));
    stop();
    expect(store.get()).toEqual(ready("ann"));
    s.client.restart();
    expect(store.get()).toEqual({ status: "loading" });
    expect(store.get()).toBe(store.get());
    const calls: LiveClientState<string>[] = [];
    store.subscribe(() => calls.push(store.get()));
    s.last().on.onError(new Error("cut"));
    expect(calls).toEqual([{ status: "lost", error: { message: "cut" } }]);
  });

  it("restart() just after listening again, before any answer, tells the listener", () => {
    const s = setup();
    const store = createLiveStore(s.source());
    const stop = store.subscribe(() => {});
    s.last().on.onData(ready("ann"));
    stop();
    const calls: LiveClientState<string>[] = [];
    store.subscribe(() => calls.push(store.get()));
    s.last().on.onData({ status: "loading" });
    s.client.restart();
    expect(calls).toEqual([{ status: "loading" }]);
  });

  it("enabled, in the options: follows only while neither says false", () => {
    const s = setup();
    const states: LiveClientState<string>[] = [];
    function Component(props: { options: boolean; source: boolean }) {
      states.push(useLive({ ...s.source(), enabled: props.source }, { enabled: props.options }));
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    const render = (options: boolean, source: boolean) => act(() => root.render(createElement(Component, { options, source })));
    render(false, true);
    render(true, false);
    expect(s.subs).toHaveLength(0);
    render(true, true);
    act(() => s.last().on.onData(ready("one")));
    expect(states.at(-1)).toEqual(ready("one"));
    render(false, true);
    expect(states.at(-1)).toEqual({ status: "loading" });
    expect(s.open()).toEqual([]);
  });

  it("a source can be an instance of a class, enabled or not", () => {
    const p = procedure<string>();
    class Source {
      queryKey = ["class"];
      subscribe(on: On<LiveUpdate<string>>) {
        return p.source().subscribe(on);
      }
    }
    const source = new Source();
    const states: LiveClientState<string>[] = [];
    function Component({ enabled }: { enabled: boolean }) {
      states.push(useLive(source, { enabled }));
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    act(() => root.render(createElement(Component, { enabled: false })));
    expect(p.subs).toHaveLength(0);
    act(() => root.render(createElement(Component, { enabled: true })));
    act(() => p.last().on.onData(ready("one")));
    expect(states.at(-1)).toEqual(ready("one"));
  });

  it("enabled: false subscribes to nothing", () => {
    const s = setup();
    const hook = mountSource({ ...s.source(), enabled: false });
    expect(s.subs).toHaveLength(0);
    hook.render(s.source());
    expect(s.subs).toHaveLength(1);
  });

  it("StrictMode: one subscription stays open, and restarts", () => {
    const s = setup();
    const hook = mountSource(s.source(), {}, (node) => createElement(StrictMode, null, node));
    expect(s.open()).toHaveLength(1);
    act(() => s.last().on.onData(ready("ann")));
    act(() => s.client.restart());
    expect(s.open()).toHaveLength(1);
    act(() => s.last().on.onData(ready("bob")));
    expect(hook.last()).toEqual(ready("bob"));
  });
});

describe("one subscription for the same source", () => {
  function setup() {
    const subs: { input: unknown; on: On<LiveUpdate<string>>; open: boolean }[] = [];
    const client = createLiveClient({
      connect: () => (input: unknown, on: On<LiveUpdate<string>>) => {
        const sub = { input, on, open: true };
        subs.push(sub);
        return { unsubscribe: () => void (sub.open = false) };
      },
      retry: { minDelay: 100 },
    });
    const source = (input?: unknown) => client.source("text", (call) => call, input) as LiveClientSource<string>;
    return { client, subs, source, last: () => subs.at(-1)!, open: () => subs.filter((s) => s.open).length };
  }
  function mountSource(first: LiveClientSource<string>, options?: { keepPrevious?: boolean }) {
    const states: LiveClientState<string>[] = [];
    function Component(props: { source: LiveClientSource<string> }) {
      states.push(useLive(props.source, options));
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    const render = (source: LiveClientSource<string>) => act(() => root.render(createElement(Component, { source })));
    render(first);
    return { states, render, last: () => states.at(-1), unmount: () => act(() => root.unmount()) };
  }

  it("two components: the second has the value at its first render, the last one stops it", () => {
    const s = setup();
    const a = mountSource(s.source({ x: 1, y: 2 }));
    act(() => s.last().on.onData(ready("one")));
    const b = mountSource(s.source({ y: 2, x: 1 }));
    expect(b.states).toEqual([ready("one")]); // and no second render
    expect(s.subs).toHaveLength(1);
    act(() => s.last().on.onData(ready("two")));
    expect([a.last(), b.last()]).toEqual([ready("two"), ready("two")]);
    a.unmount();
    expect(s.open()).toBe(1);
    b.unmount();
    expect(s.open()).toBe(0);
    mountSource(s.source({ x: 1, y: 2 }));
    expect(s.subs).toHaveLength(2);
  });

  it("restart(): all are loading, one subscription starts again, and a new component never sees the old value", () => {
    const s = setup();
    const a = mountSource(s.source());
    const b = mountSource(s.source());
    act(() => s.last().on.onData(ready("ann")));
    // Another store restarted first, from which the same source is read before its turn.
    const early: unknown[] = [];
    const other = createLiveStore(s.source("other"));
    const late = createLiveStore(s.source("late"));
    const stops = [late.subscribe(() => {})];
    s.last().on.onData(ready("ann's"));
    stops.push(other.subscribe(() => {}));
    s.last().on.onData(ready("x"));
    stops.push(createLiveStore(s.source()).subscribe(() => early.push(createLiveStore(s.source("late")).get())));
    early.length = 0;
    act(() => s.client.restart());
    expect(early.length).toBeGreaterThan(0);
    expect(JSON.stringify(early)).not.toMatch(/ann/);
    expect([a.last(), b.last()]).toEqual([{ status: "loading" }, { status: "loading" }]);
    expect(s.open()).toBe(3);
    stops.forEach((stop) => stop());
  });

  it("a component that comes during a cut has the stale value, then the new one", () => {
    const s = setup();
    const a = mountSource(s.source());
    act(() => s.last().on.onData(ready("one")));
    act(() => s.last().on.onError(new Error("cut")));
    const b = mountSource(s.source());
    expect(b.states).toEqual([{ status: "lost", error: { message: "cut" }, value: "one", stale: true }]);
    act(() => vi.advanceTimersByTime(101));
    expect(s.subs).toHaveLength(2);
    act(() => s.last().on.onData(ready("two")));
    expect([a.last(), b.last()]).toEqual([ready("two"), ready("two")]);
  });

  it("keepPrevious stays in its component", () => {
    const s = setup();
    const a = mountSource(s.source(1), { keepPrevious: true });
    act(() => s.last().on.onData(ready("one")));
    a.render(s.source(2));
    const b = mountSource(s.source(2));
    expect(a.last()).toEqual(ready("one", true));
    expect(b.last()).toEqual({ status: "loading" });
    act(() => s.last().on.onData(ready("two")));
    expect([a.last(), b.last()]).toEqual([ready("two"), ready("two")]);
    a.render(s.source(1));
    a.states.length = 0;
    a.render(s.source(2)); // followed by the other one: no previous value needed
    expect(new Set(a.states.map((state) => state.value))).toEqual(new Set(["two"]));
  });

  it("inputs that JSON writes alike are not shared", () => {
    const s = setup();
    const stops = [new Map([[1, 1]]), new Map([[2, 2]]), new Date(0), new Date(0).toISOString()].map((input) =>
      createLiveStore(s.source(input)).subscribe(() => {})
    );
    expect(s.open()).toBe(4);
    stops.forEach((stop) => stop());
  });

  it("listeners that throw, leave or cause the next state: the others get every state, in order", () => {
    const s = setup();
    const seen: string[][] = [[], []];
    const follow = (at: number, then: (state: LiveClientState<string>) => void = () => {}) => {
      const store = createLiveStore(s.source());
      return store.subscribe(() => {
        const state = store.get();
        seen[at]!.push(state.value ?? state.status);
        then(state);
      });
    };
    const stops = [
      follow(0, (state) => {
        if (state.value === "one") s.last().on.onData(ready("two"));
        if (state.value === "two") stops[0]!();
        if (state.value === "one") throw new Error("a bug of the page");
      }),
      follow(1),
    ];
    s.last().on.onData(ready("one"));
    expect(() => vi.runAllTimers()).toThrow("a bug of the page");
    s.last().on.onData(ready("three"));
    expect(seen).toEqual([["one", "two"], ["one", "two", "three"]]);
    expect(s.open()).toBe(1);
    stops[1]!();
    expect(s.open()).toBe(0);
  });

  it.each(["restart", "close"] as const)("%s() from a listener: the others get nothing from before", (action) => {
    const s = setup();
    const got: unknown[] = [];
    const first = createLiveStore(s.source());
    const comes = createLiveStore(s.source());
    first.subscribe(() => {
      if (first.get().value !== "ann") return;
      s.last().on.onData(ready("ann again")); // waits for its turn
      s.client[action]();
      const stop = comes.subscribe(() => stop()); // would leave at the late value, and keep it
    });
    s.source().follow((state) => got.push(state.value ?? state.status), () => got.push("restart"), () => {});
    const other = createLiveStore(s.source());
    other.subscribe(() => {});
    s.last().on.onData(ready("ann"));
    expect(got).toEqual(action === "restart" ? ["restart"] : []);
    expect([other.get(), comes.get()]).toEqual([{ status: "loading" }, { status: "loading" }]);
    if (action === "close") return;
    s.last().on.onData(ready("bob"));
    expect([got.at(-1), first.get(), other.get()]).toEqual(["bob", ready("bob"), ready("bob")]);
  });

  it("after close(), following again opens a new subscription", () => {
    const s = setup();
    const old = createLiveStore(s.source()).subscribe(() => {});
    s.last().on.onData(ready("one"));
    s.client.close();
    const store = createLiveStore(s.source());
    expect(store.get()).toEqual({ status: "loading" });
    const stop = store.subscribe(() => {});
    old(); // of the closed one: stops nothing else
    expect([s.subs.length, s.open()]).toEqual([2, 1]);
    stop();
    expect(s.open()).toBe(0);
  });
});

describe("select", () => {
  type Player = { id: number; name: string; x: number };
  const players = (x: number, name = "ann"): Player[] => [{ id: 1, name, x }];
  function mountSelect<S>(select: (value: Player[], factor: number) => S) {
    const p = procedure<Player[]>();
    const states: LiveClientState<S>[] = [];
    function Component({ factor }: { factor: number }) {
      states.push(useLive(p.source(), { select: (value) => select(value, factor) })); // a new function each time
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    const render = (factor: number) => act(() => root.render(createElement(Component, { factor })));
    render(1);
    return { ...p, states, render };
  }

  it("renders again only when the selected content changes, and keeps its reference", () => {
    const hook = mountSelect((list) => list.map(({ id, name }) => ({ id, name })));
    act(() => hook.last().on.onData(ready(players(0))));
    const renders = hook.states.length;
    const { value } = hook.states.at(-1)!;
    expect(value).toEqual([{ id: 1, name: "ann" }]);
    for (let x = 1; x < 10; x++) act(() => hook.last().on.onData(ready(players(x))));
    expect(hook.states).toHaveLength(renders);
    act(() => hook.last().on.onData(ready(players(9), true)));
    expect(hook.states).toHaveLength(renders + 1);
    expect(hook.states.at(-1)).toEqual(ready([{ id: 1, name: "ann" }], true));
    expect(hook.states.at(-1)!.value).toBe(value);
    act(() => hook.last().on.onData(ready(players(9, "bob"))));
    expect(hook.states.at(-1)!.value).toEqual([{ id: 1, name: "bob" }]);
  });

  it("uses what the component gives it now", () => {
    const hook = mountSelect((list, factor) => list[0]!.x * factor);
    act(() => hook.last().on.onData(ready(players(2))));
    expect(hook.states.at(-1)).toEqual(ready(2));
    hook.render(10);
    expect(hook.states.at(-1)).toEqual(ready(20));
    expect(hook.subs).toHaveLength(1);
  });

  it("is not called without a value, and is with the last one of an error", () => {
    const select = vi.fn((list: Player[]) => list.length);
    const hook = mountSelect(select);
    act(() => hook.last().on.onError(new Error("cut")));
    expect(select).not.toHaveBeenCalled();
    expect(hook.states.at(-1)).toEqual({ status: "lost", error: { message: "cut" } });
    act(() => hook.last().on.onData(ready(players(1))));
    act(() => vi.advanceTimersByTime(1001));
    act(() => hook.last().on.onData({ status: "error", error: { message: "down" }, value: players(1) }));
    expect(hook.states.at(-1)).toEqual({ status: "error", error: { message: "down" }, value: 1 });
  });
});

describe("sources()", () => {
  const connection = () => {
    const calls: unknown[][] = [];
    const api = {
      calls,
      chat: {
        prefix: "chat",
        room(input: string, on: On<LiveUpdate<string>>) {
          calls.push([this.prefix, input, typeof on.onData]); // called on its parent
          on.onData(ready(input));
          return { unsubscribe() {} };
        },
      },
    };
    return api;
  };

  it("calls the procedure at its path, with its input, only once followed", async () => {
    const api = connection();
    const live = createLiveClient({ connect: () => ({ api }) }).sources((c) => c.api);
    const store = createLiveStore(live.chat.room, { input: "a" });
    expect(api.calls).toEqual([]);
    const stop = store.subscribe(() => {});
    expect(api.calls).toEqual([["chat", "a", "function"]]);
    expect(store.get()).toEqual(ready("a"));
    stop();
    expect(await Promise.resolve(live)).toBe(live); // not taken for a promise
  });

  it("the same path and input are the same subscription; another client, tree or input is not", () => {
    const calls: string[] = [];
    const connect = () => ({ chat: { room: (input: string, on: On<LiveUpdate<string>>) => (calls.push(input), on.onData(ready(input)), { unsubscribe() {} }) } });
    const client = createLiveClient({ connect });
    const live = client.sources((c) => c);
    const follow = (topic: typeof live.chat.room, input: string) => createLiveStore(topic, { input }).subscribe(() => {});
    follow(live.chat.room, "a");
    follow(live.chat.room, "a");
    expect(calls).toEqual(["a"]);
    follow(live.chat.room, "b");
    follow(client.sources((c) => c).chat.room, "a");
    follow(createLiveClient({ connect }).sources((c) => c).chat.room, "a");
    createLiveStore(client.source("chat.room", (c) => c.chat.room, "a")).subscribe(() => {});
    expect(calls).toEqual(["a", "b", "a", "a", "a"]);
  });

  it("useLive: the input is in the options, and another one is another subscription", () => {
    const live = createLiveClient({ connect: connection }).sources((c) => c);
    const states: LiveClientState<string>[] = [];
    function Component({ input }: { input: string }) {
      states.push(useLive(live.chat.room, { input }));
      return null;
    }
    const root = createRoot(dom.createElement("div"));
    roots.push(root);
    act(() => root.render(createElement(Component, { input: "a" })));
    expect(states.at(-1)).toEqual(ready("a"));
    act(() => root.render(createElement(Component, { input: "b" })));
    expect(states.at(-1)).toEqual(ready("b"));
  });

  it("a path that is not there: the state is lost, and says so", () => {
    const live = createLiveClient({ connect: () => ({}) as ReturnType<typeof connection> }).sources((c) => c);
    const store = createLiveStore(live.chat.room, { input: "a" });
    const stop = store.subscribe(() => {});
    expect(store.get()).toMatchObject({ status: "lost", error: { message: expect.stringMatching(/undefined/) } });
    stop();
  });
});

describe("createLiveStore", () => {
  it("shares one subscription, and keeps its value for the next listener", () => {
    const p = procedure<number>();
    const store = createLiveStore(p.source());
    const calls: string[] = [];
    const a = store.subscribe(() => calls.push("a"));
    const b = store.subscribe(() => calls.push("b"));
    p.last().on.onData(ready(1));
    expect(calls).toEqual(["a", "b"]);
    expect(store.get()).toBe(store.get());
    a();
    a(); // twice: no effect
    expect(p.open()).toHaveLength(1);
    b();
    expect(p.open()).toHaveLength(0);
    store.subscribe(() => {});
    p.last().on.onData({ status: "loading" });
    expect(store.get()).toEqual(ready(1));
    p.last().on.onError(new Error("lost"));
    expect(store.get()).toEqual({ status: "lost", error: { message: "lost" }, value: 1, stale: true });
  });

  it("a value kept while nobody listened is stale when the connection is cut", () => {
    const p = procedure<number>();
    const store = createLiveStore(p.source());
    const stop = store.subscribe(() => {});
    p.last().on.onData(ready(1));
    stop();
    const calls: LiveClientState<number>[] = [];
    store.subscribe(() => calls.push(store.get()));
    p.last().on.onConnectionStateChange({ state: "connecting", error: null }); // it opens
    expect(calls).toEqual([]);
    for (let i = 0; i < 2; i++) p.last().on.onConnectionStateChange({ state: "connecting", error: new Error("closed") });
    p.last().on.onData({ status: "loading" });
    expect(calls).toEqual([{ ...ready(1), stale: true }]);
    p.last().on.onData(ready(1));
    expect(calls.slice(1)).toEqual([ready(1)]);
  });

  it("so is the value that came with an error", () => {
    const p = procedure<number>();
    const store = createLiveStore(p.source(), { initial: ready(0) });
    const stop = store.subscribe(() => {});
    const failed: LiveState<number> = { status: "error", error: { message: "down" }, value: 1 };
    p.last().on.onData(failed);
    stop();
    store.subscribe(() => {});
    p.last().on.onConnectionStateChange({ state: "connecting", error: new Error("closed") });
    expect(store.get()).toEqual({ ...failed, stale: true });
  });

  it("an initial value is never stale", () => {
    const p = procedure<number>();
    const store = createLiveStore(p.source(), { initial: ready(0) });
    store.subscribe(() => {});
    p.last().on.onConnectionStateChange({ state: "connecting", error: new Error("closed") });
    expect(store.get()).toEqual(ready(0));
  });

  describe("a source that gives its first state at once", () => {
    function immediate() {
      const p = procedure<number>();
      const source = p.source();
      const subscribe: typeof source.subscribe = (on) => {
        const subscription = source.subscribe(on);
        on.onData(ready(1));
        return subscription;
      };
      return { ...p, store: createLiveStore({ ...source, subscribe }) };
    }

    it("a listener added meanwhile shares the subscription", () => {
      const p = immediate();
      let inner: (() => void) | undefined;
      let added = false;
      const outer = p.store.subscribe(() => {
        if (added) return;
        added = true;
        inner = p.store.subscribe(() => {});
      });
      expect(p.subs).toHaveLength(1);
      outer();
      expect(p.open()).toHaveLength(1);
      inner!();
      expect(p.open()).toHaveLength(0);
    });

    it("a listener that comes and goes meanwhile stops nothing", () => {
      const p = immediate();
      let added = false;
      const outer = p.store.subscribe(() => {
        if (added) return;
        added = true;
        p.store.subscribe(() => {})(); // comes and goes
      });
      expect(p.open()).toHaveLength(1);
      outer();
      expect(p.open()).toHaveLength(0);
      const again = p.store.subscribe(() => {});
      expect(p.open()).toHaveLength(1);
      again();
      expect(p.open()).toHaveLength(0);
    });
  });
});
