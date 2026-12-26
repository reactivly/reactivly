import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLiveClient,
  type LiveClientOptions,
  type LiveClientState,
  type LiveState,
  type LiveSubscriber,
  type LiveUpdate,
} from "../src/client/index.js";

type Row = { id: number; name: string };
const ready = <T>(value: T, refreshing = false): LiveState<T> => ({ status: "ready", value, refreshing });
const failed = (message: string, value?: unknown) =>
  value === undefined
    ? { status: "lost", error: { message } }
    : { status: "lost", error: { message }, value, stale: true };

/** A transport driven by hand: every subscription started, on which connection. */
function setup<T = number>(options: Partial<LiveClientOptions<number>> = {}) {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
  const subs: { connection: number; on: LiveSubscriber<T>; open: boolean }[] = [];
  const connections = { opened: 0, closed: [] as number[], lost: [] as (() => void)[] };
  const client = createLiveClient<number>({
    connect: (lost) => (connections.lost.push(lost), ++connections.opened),
    close: (c) => void connections.closed.push(c),
    ...options,
  });
  const start = (connection: number, on: LiveSubscriber<T>) => {
    const sub = { connection, on, open: true };
    subs.push(sub);
    return { unsubscribe: () => void (sub.open = false) };
  };
  const follow = () => {
    const states: LiveClientState<T>[] = [];
    return { states, stop: client.follow(start, (s) => void states.push(s)) };
  };
  return { client, subs, connections, start, follow, last: () => subs.at(-1)! };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createLiveClient", () => {
  it("shares one connection, opened by the first subscription and closed after the last", () => {
    const { subs, connections, follow } = setup();
    expect(connections.opened).toBe(0);
    const a = follow();
    const b = follow();
    expect(subs.map((s) => s.connection)).toEqual([1, 1]);
    a.stop();
    vi.advanceTimersByTime(60_000);
    expect(connections.closed).toEqual([]);
    b.stop();
    b.stop(); // twice: no effect
    expect(subs.every((s) => !s.open && s.on.signal.aborted)).toBe(true);
    vi.advanceTimersByTime(4000);
    const c = follow(); // back before the idle delay: the same connection
    vi.advanceTimersByTime(60_000);
    expect([connections.opened, connections.closed]).toEqual([1, []]);
    c.stop();
    vi.advanceTimersByTime(5001);
    expect(connections.closed).toEqual([1]);
    follow();
    expect(connections.opened).toBe(2);
  });

  it("applies patches in order and keeps the reference of unchanged rows", () => {
    const { last, follow } = setup<Row[]>();
    const { states } = follow();
    last().on.onData(ready([{ id: 1, name: "a" }, { id: 2, name: "b" }]));
    last().on.onData({ status: "patch", patch: { key: "id", updated: [{ id: 2, name: "B" }] }, refreshing: false } as LiveUpdate<Row[]>);
    last().on.onData({ status: "patch", patch: { key: "id", removed: [1], added: [[1, { id: 3, name: "c" }]] }, refreshing: false } as LiveUpdate<Row[]>);
    expect(states.at(-1)).toEqual(ready([{ id: 2, name: "B" }, { id: 3, name: "c" }]));
    const value = (i: number) => (states[i] as { value: Row[] }).value;
    expect(value(1)[0]).toBe(value(0)[0]);
  });

  it("starts again from a whole value when a patch does not apply", () => {
    const { subs, last, follow } = setup<Row[]>();
    const { states } = follow();
    last().on.onData({ status: "patch", patch: { key: "id" }, refreshing: false } as LiveUpdate<Row[]>);
    expect(states.at(-1)).toMatchObject({ status: "lost" });
    vi.advanceTimersByTime(1000);
    expect(subs).toHaveLength(2);
    expect(subs[0]!.open).toBe(false);
  });

  it("gives identical content once, and again after an error", () => {
    const { last, follow } = setup<Row[]>();
    const { states } = follow();
    last().on.onData({ status: "loading" });
    last().on.onData(ready([{ id: 1, name: "a" }]));
    last().on.onData(ready([{ id: 1, name: "a" }]));
    last().on.onData({ status: "error", error: { message: "down" } });
    last().on.onData(ready([{ id: 1, name: "a" }]));
    const rows = [{ id: 1, name: "a" }];
    expect(states).toEqual([{ status: "loading" }, ready(rows), { status: "error", error: { message: "down" }, value: rows }, ready(rows)]);
    expect((states[3] as { value: Row[] }).value).toBe((states[1] as { value: Row[] }).value);
  });

  it("starts a refused subscription again, later and later, with jitter", () => {
    const { subs, last, follow } = setup({ retry: { minDelay: 100, maxDelay: 350 } });
    const { states } = follow();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      last().on.onError(new Error("refused"));
      const n = subs.length;
      let waited = 0;
      for (; subs.length === n; waited += 10) vi.advanceTimersByTime(10);
      delays.push(waited);
    }
    expect(delays).toEqual([100, 200, 350, 350]);
    expect(states).toEqual([failed("refused")]); // the same error is not repeated
    last().on.onData(ready(1));
    expect(states.at(-1)).toEqual(ready(1));

    vi.mocked(Math.random).mockReturnValue(0);
    last().on.onError(new Error("refused"));
    const n = subs.length;
    vi.advanceTimersByTime(261); // 350 ms - 25 %
    expect(subs.length).toBe(n);
    vi.advanceTimersByTime(1);
    expect(subs.length).toBe(n + 1);
  });

  it("goes back to the first delay after a subscription that worked for a while", () => {
    const { subs, last, follow } = setup({ retry: { minDelay: 100 } });
    follow();
    for (let i = 0; i < 4; i++) {
      last().on.onError(new Error("down"));
      vi.advanceTimersByTime(100 * 2 ** i);
    }
    expect(subs).toHaveLength(5);
    last().on.onData(ready(1));
    vi.advanceTimersByTime(10_000);
    last().on.onError(new Error("down"));
    vi.advanceTimersByTime(100);
    expect(subs).toHaveLength(6);
  });

  it("starts again when the server completes, without an error if it had sent a value", () => {
    const { subs, last, follow } = setup();
    const { states } = follow();
    last().on.onData(ready(1));
    last().on.onComplete();
    vi.advanceTimersByTime(1000);
    expect(subs).toHaveLength(2);
    last().on.onData({ status: "loading" }); // what is shown stays while it loads again
    last().on.onData(ready(1));
    // Meanwhile, nothing says the value is still the right one.
    expect(states).toEqual([ready(1), { ...ready(1), stale: true }, ready(1)]);
    last().on.onComplete();
    vi.advanceTimersByTime(2000);
    last().on.onComplete(); // nothing received this time
    expect(states.at(-1)).toMatchObject({ status: "lost", value: 1 });
  });

  it("gives up on the errors `when` refuses, until restart()", () => {
    const { client, subs, last, follow } = setup({ retry: { when: (e) => (e as Error).message !== "forbidden" } });
    const { states } = follow();
    last().on.onError(new Error("forbidden"));
    vi.advanceTimersByTime(600_000);
    expect(subs).toHaveLength(1);
    client.restart();
    expect(subs).toHaveLength(2);
    last().on.onData(ready(1));
    expect(states).toEqual([failed("forbidden"), { status: "loading" }, ready(1)]);
  });

  it("restart(): new connection, values forgotten, late answers ignored", () => {
    const { client, subs, connections, follow } = setup();
    const a = follow();
    const b = follow();
    const old = subs[0]!.on;
    old.onData(ready(1));
    client.restart();
    vi.advanceTimersByTime(1);
    expect(connections).toMatchObject({ opened: 2, closed: [1] });
    expect(subs.map((s) => [s.connection, s.open])).toEqual([[1, false], [1, false], [2, true], [2, true]]);
    old.onData(ready(99));
    old.onError(new Error("late"));
    old.onComplete();
    expect(a.states).toEqual([ready(1), { status: "loading" }]);
    subs[2]!.on.onData(ready(1)); // the same value, but of the new account
    expect(a.states.at(-1)).toEqual(ready(1));
    expect(b.states).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(subs).toHaveLength(4);
  });

  it("restart() cancels a scheduled attempt", () => {
    const { client, subs, last, follow } = setup();
    follow();
    last().on.onError(new Error("down"));
    client.restart();
    vi.advanceTimersByTime(60_000);
    expect(subs).toHaveLength(2);
  });

  it("a lost connection is replaced once for every subscription", () => {
    const { subs, connections, follow } = setup();
    const a = follow();
    follow();
    subs[0]!.on.onData(ready(1));
    connections.lost[0]!();
    connections.lost[0]!(); // reported twice
    expect(a.states.at(-1)).toEqual(failed("The connection was lost", 1));
    vi.advanceTimersByTime(1000);
    expect(subs.map((s) => s.connection)).toEqual([1, 1, 2, 2]);
    expect(connections).toMatchObject({ opened: 2, closed: [1] });
  });

  it("a connection that cannot open, or a start that throws, is retried", () => {
    let refuse = true;
    const { subs, follow } = setup({
      connect: () => {
        if (refuse) throw new Error("no network");
        return 1;
      },
    });
    const { states } = follow();
    expect(states).toEqual([failed("no network")]);
    refuse = false;
    vi.advanceTimersByTime(1000);
    expect(subs).toHaveLength(1);
  });

  it("close() or restart() from onState, while a connection is lost", () => {
    for (const action of ["close", "restart"] as const) {
      const { client, subs, connections, start } = setup();
      let act = false;
      client.follow(start, (s) => {
        if (s.status !== "lost" || act) return;
        act = true;
        client[action]();
      });
      const states: LiveClientState<number>[] = [];
      client.follow(start, (s) => void states.push(s));
      for (const s of [...subs]) s.on.onData(ready(1));
      connections.lost[0]!();
      vi.advanceTimersByTime(60_000);
      expect(subs.slice(2).map((s) => s.open)).toEqual(action === "close" ? [] : [true, true]);
      expect(states.some((s) => s.status === "lost")).toBe(false);
      client.close();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("a subscription given up stays so when the connection is lost", () => {
    const { client, subs, connections, follow, last } = setup({ retry: { when: (e) => (e as Error).message !== "forbidden" } });
    const { states } = follow();
    last().on.onError(new Error("forbidden"));
    connections.lost[0]!();
    vi.advanceTimersByTime(60_000);
    expect(subs).toHaveLength(1);
    expect(states).toEqual([failed("forbidden")]);
    client.restart();
    expect(subs).toHaveLength(2);
  });

  it("aborts the streams that do not end with their connection", async () => {
    const lost: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    let ending = false;
    const client = createLiveClient({ connect: (l) => (lost.push(l), {}), retry: { minDelay: 5 } });
    const stop = client.follow<number>(
      (_, { signal }) => {
        signals.push(signal);
        return (async function* () {
          yield ready(1);
          await new Promise<void>((r) => {
            signal.addEventListener("abort", () => r());
            if (ending) lost.push(r);
          });
        })();
      },
      () => {}
    );
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await wait(5);
    lost[0]!();
    ending = true;
    await wait(40);
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    // This one ends by itself at the same time: there is nothing to abort.
    lost[2]!();
    lost[1]!();
    await wait(2);
    expect(signals[1]!.aborted).toBe(false);
    stop();
    client.close();
  });

  it("stops reading an iterator that has no return()", async () => {
    const client = createLiveClient({ connect: () => ({}) });
    let calls = 0;
    const next = async () => (calls++, await new Promise((r) => setTimeout(r, 2)), { done: false as const, value: ready(calls) });
    const stop = client.follow<number>(() => ({ [Symbol.asyncIterator]: () => ({ next }) }), () => {});
    await new Promise((r) => setTimeout(r, 40));
    stop();
    const before = calls;
    expect(before).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(before);
    client.close();
  });

  it("close(), stop or restart() from `when`", () => {
    for (const action of ["close", "stop", "restart"] as const) {
      const env = setup({ retry: { when: (): boolean => (act(), true) } });
      const followed: { stop(): void } = env.follow();
      const act = () => (action === "stop" ? followed.stop() : env.client[action]());
      env.last().on.onError(new Error("refused"));
      if (action === "restart") env.last().on.onData(ready(1));
      vi.advanceTimersByTime(3000);
      expect(env.subs.map((s) => s.open)).toEqual(action === "restart" ? [false, true] : [false]);
      env.client.close();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("close() or restart() from unsubscribe", () => {
    for (const action of ["close", "restart"] as const) {
      const { client, start, subs, last } = setup();
      let act = true;
      client.follow<number>(
        (c, on) => {
          const { unsubscribe } = start(c, on);
          return { unsubscribe: () => (unsubscribe(), act && ((act = false), client[action]())) };
        },
        () => {}
      );
      last().on.onError(new Error("refused"));
      if (action === "restart") last().on.onData(ready(1));
      vi.advanceTimersByTime(60_000);
      expect(subs.map((s) => s.open)).toEqual(action === "restart" ? [false, true] : [false]);
      client.close();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("sees a hole of a list being filled", () => {
    const { last, follow } = setup<unknown[]>();
    const { states } = follow();
    last().on.onData(ready(new Array(1)));
    last().on.onData(ready([1]));
    expect(states.at(-1)).toEqual(ready([1]));
  });

  it("close() stops everything, and nothing starts again", () => {
    const { client, subs, connections, follow } = setup();
    follow();
    const b = follow();
    subs[0]!.on.onError(new Error("down")); // an attempt is scheduled
    client.close();
    b.stop();
    vi.advanceTimersByTime(600_000);
    expect(subs).toHaveLength(2);
    expect(subs.every((s) => !s.open)).toBe(true);
    expect(connections.closed).toEqual([1]);
  });

  it("can be stopped from onState, even while the subscription starts", () => {
    const { client, connections } = setup();
    let unsubscribed = 0;
    const holder: { stop?: () => void } = {};
    const states: LiveClientState<number>[] = [];
    client.follow<number>(
      (_, on) => {
        on.onError(new Error("sync")); // before `start` returned
        return { unsubscribe: () => void unsubscribed++ };
      },
      (s) => void states.push(s)
    );
    expect(unsubscribed).toBe(1);
    holder.stop = client.follow<number>(
      (_, on) => (queueMicrotask(() => on.onData(ready(1))), { unsubscribe: () => void unsubscribed++ }),
      () => holder.stop!()
    );
    return Promise.resolve().then(() => {
      expect(unsubscribed).toBe(2);
      expect(connections.opened).toBe(1);
    });
  });

  describe("stale: a cut that the transport repairs by itself", () => {
    const cut = (error: unknown = new Error("closed")) => ({ state: "connecting", error });
    const stale = <T>(value: T) => ({ ...ready(value), stale: true });

    it("marks the last value once, until the next one, even identical", () => {
      const { subs, last, follow } = setup<Row[]>();
      const { states } = follow();
      const { on } = last();
      on.onConnectionStateChange(cut(null)); // the first connection
      on.onConnectionStateChange({ state: "pending", error: null });
      on.onData(ready([{ id: 1, name: "a" }]));
      for (let i = 0; i < 3; i++) on.onConnectionStateChange(cut());
      on.onConnectionStateChange({ state: "pending", error: null });
      on.onData({ status: "loading" });
      const rows = [{ id: 1, name: "a" }];
      expect(states).toEqual([ready(rows), stale(rows)]);
      on.onData(ready([{ id: 1, name: "a" }]));
      expect(states.slice(2)).toEqual([ready(rows)]);
      expect("stale" in states[2]!).toBe(false);
      const values = states.map((s) => (s as { value: Row[] }).value);
      expect(values.every((v) => v === values[0])).toBe(true);
      expect(subs).toHaveLength(1);
    });

    it("before the first value: still loading", () => {
      const { last, follow } = setup();
      const { states } = follow();
      last().on.onData({ status: "loading" });
      last().on.onConnectionStateChange(cut());
      expect(states).toEqual([{ status: "loading" }]);
    });

    it("an error read after the cut keeps the old value, stale; its own value is not", () => {
      const { last, follow } = setup();
      const { states } = follow();
      last().on.onData(ready(1));
      last().on.onConnectionStateChange(cut());
      const error = { status: "error" as const, error: { message: "down" } };
      last().on.onData(error);
      expect(states.at(-1)).toEqual({ ...error, value: 1, stale: true });
      last().on.onData({ ...error, value: 1 });
      expect(states.at(-1)).toEqual({ ...error, value: 1 });
      last().on.onConnectionStateChange(cut());
      expect(states.at(-1)).toEqual({ ...error, value: 1, stale: true });
    });

    it("never applies a patch to the value from before the cut", () => {
      const { subs, last, follow } = setup<Row[]>();
      const { states } = follow();
      last().on.onData(ready([{ id: 1, name: "a" }]));
      last().on.onConnectionStateChange(cut());
      last().on.onData({ status: "patch", patch: { key: "id", removed: [1] }, refreshing: false } as LiveUpdate<Row[]>);
      expect(states.at(-1)).toMatchObject({ status: "lost", value: [{ id: 1, name: "a" }], stale: true });
      vi.advanceTimersByTime(1000);
      expect(subs).toHaveLength(2); // for a whole value
    });

    it("a refusal after the cut starts again with the first delay", () => {
      const { subs, last, follow } = setup({ retry: { minDelay: 100 } });
      follow();
      for (let i = 0; i < 4; i++) {
        last().on.onError(new Error("down"));
        vi.advanceTimersByTime(100 * 2 ** i);
      }
      last().on.onData(ready(1));
      vi.advanceTimersByTime(10_000);
      last().on.onConnectionStateChange(cut());
      last().on.onError(new Error("expired"));
      vi.advanceTimersByTime(100);
      expect(subs).toHaveLength(6);
    });

    it("a stopped or restarted subscription says nothing more", () => {
      const { client, subs, last, follow } = setup();
      const { states, stop } = follow();
      last().on.onData(ready(1));
      client.restart();
      subs[0]!.on.onConnectionStateChange(cut());
      last().on.onConnectionStateChange(cut());
      expect(states).toEqual([ready(1), { status: "loading" }]);
      last().on.onData(ready(2));
      stop();
      last().on.onConnectionStateChange(cut());
      expect(states.at(-1)).toEqual(ready(2));
    });
  });

  it("reads a stream, and stops it", async () => {
    const { client } = setup();
    let returned = 0;
    const states: LiveClientState<number>[] = [];
    async function* stream() {
      try {
        yield ready(1);
        yield ready(2);
        await new Promise((r) => setTimeout(r, 10));
        yield ready(3);
      } finally {
        returned++;
      }
    }
    const stop = client.follow(async () => stream(), (s: LiveClientState<number>) => void states.push(s));
    await vi.advanceTimersByTimeAsync(5);
    expect(states).toEqual([ready(1), ready(2)]);
    stop();
    await vi.advanceTimersByTimeAsync(20);
    expect(states).toHaveLength(2);
    expect(returned).toBe(1);
  });
});
