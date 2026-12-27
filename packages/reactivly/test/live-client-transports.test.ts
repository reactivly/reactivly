// createLiveClient against real servers: tRPC and oRPC, over WebSocket.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import { os, type RouterClient, type Schema } from "@orpc/server";
import { RPCHandler } from "@orpc/server/ws";
import { createSignal } from "@solidjs/signals";
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import { initTRPC, TRPCError } from "@trpc/server";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createLiveClient, createLiveStore, type LiveClientState } from "../src/client/index.js";
import { liveStream } from "../src/index.js";
import { tick, until } from "./helpers/time.js";

type Row = { id: number; name: string };
const retry = { minDelay: 10, maxDelay: 50 };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(port = 0) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
  const close = async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await new Promise((r) => http.close(r));
  };
  cleanups.push(close);
  /** Refuses connections until `up`, on the same port. */
  const { port: bound } = http.address() as AddressInfo;
  const down = async () => {
    const closed = new Promise((r) => http.close(r));
    for (const ws of wss.clients) ws.terminate();
    await closed;
  };
  const up = () => new Promise<void>((r) => http.listen(bound, "127.0.0.1", r));
  return { wss, close, down, up, url: `ws://127.0.0.1:${bound}` };
}

const recorder = <T>() => {
  const states: LiveClientState<T>[] = [];
  return { states, on: (s: LiveClientState<T>) => void states.push(s), last: () => states.at(-1) as { status: string; value?: T } | undefined };
};

async function setupTrpc() {
  const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }]);
  const state = { refuse: 0, account: "ann" };
  const stops = new Set<AbortController>();
  const t = initTRPC.context<{ account: string }>().create();
  const router = t.router({
    rows: t.procedure.subscription(async function* ({ signal }) {
      if (state.refuse > 0) {
        state.refuse--;
        throw new TRPCError({ code: "UNAUTHORIZED", message: "expired" });
      }
      const stop = new AbortController();
      stops.add(stop);
      yield* liveStream(rows, { signal: AbortSignal.any([signal!, stop.signal]), patch: "id" });
    }),
    me: t.procedure.subscription(async function* ({ ctx, signal }) {
      yield* liveStream(() => ctx.account, { signal });
    }),
  });
  const { wss, url, down, up } = await listen();
  applyWSSHandler({ wss, router, createContext: ({ info }) => ({ account: info.connectionParams?.account ?? "" }) });
  let connected = 0;
  let attempts = 0;
  wss.on("connection", () => connected++);
  const client = createLiveClient({
    connect: () => {
      const socket = createWSClient({
        url,
        connectionParams: () => ({ account: state.account }),
        retryDelayMs: () => (attempts++, 10),
      });
      return { socket, api: createTRPCClient<typeof router>({ links: [wsLink({ client: socket })] }) };
    },
    close: ({ socket }) => socket.close(),
    retry,
  });
  cleanups.push(() => client.close());
  const follow = () => {
    const r = recorder<Row[]>();
    return { ...r, stop: client.follow<Row[]>(({ api }, on) => api.rows.subscribe(undefined, on), r.on) };
  };
  const followMe = () => {
    const r = recorder<string>();
    client.follow<string>(({ api }, on) => api.me.subscribe(undefined, on), r.on);
    return r;
  };
  return { client, state, stops, wss, follow, followMe, setRows, down, up, connected: () => connected, attempts: () => attempts };
}

describe("over tRPC", () => {
  it("shares a socket, applies patches, resumes after a cut", async () => {
    const s = await setupTrpc();
    const a = s.follow();
    const me = s.followMe();
    await until(() => a.last()?.status === "ready" && me.last()?.value === "ann", "first values");
    expect(s.connected()).toBe(1);
    s.setRows((r) => [...r, { id: 2, name: "b" }]);
    await until(() => a.last()?.value?.length === 2, "the patch");

    for (const ws of s.wss.clients) ws.terminate();
    s.setRows((r) => [...r, { id: 3, name: "c" }]);
    await until(() => a.last()?.value?.length === 3, "the value after the cut");
    s.setRows((r) => r.slice(1));
    await until(() => a.last()?.value?.length === 2, "a patch after the cut");
    expect(a.last()?.value?.map((r) => r.id)).toEqual([2, 3]);
  });

  it("starts again a subscription the server refused, or ended", async () => {
    const s = await setupTrpc();
    s.state.refuse = 2;
    const a = s.follow();
    await until(() => a.last()?.status === "ready", "the third attempt");
    expect(a.states[0]).toEqual({ status: "lost", error: { message: "expired" } });
    for (const stop of s.stops) stop.abort();
    s.stops.clear();
    await until(() => s.stops.size === 1, "a new subscription");
    s.setRows([{ id: 9, name: "z" }]);
    await until(() => a.last()?.value?.[0]?.id === 9, "a value after the end");
  });

  it("restart() follows the new account, close() leaves no socket", async () => {
    const s = await setupTrpc();
    const me = s.followMe();
    await until(() => me.last()?.value === "ann", "the first account");
    s.state.account = "bob";
    s.client.restart();
    expect(me.last()).toEqual({ status: "loading" });
    await until(() => me.last()?.value === "bob", "the second account");
    expect(me.states.map((x) => (x.status === "ready" ? x.value : x.status))).toEqual(["ann", "loading", "bob"]);
    s.client.close();
    await until(() => s.wss.clients.size === 0, "no socket");
    await tick(50);
    expect(s.wss.clients.size).toBe(0);
  });
});

/** The state of a store, listened to. */
const listened = <T>(store: { get(): LiveClientState<T>; subscribe(listener: () => void): () => void }) => {
  const stop = store.subscribe(() => {});
  return { stop, last: () => store.get() as { status: string; value?: T } };
};

describe("a cut, over tRPC", () => {
  const rows = [{ id: 1, name: "a" }];
  const ready = (value: Row[]) => ({ status: "ready", value, refreshing: false });
  const stale = (value: Row[]) => ({ ...ready(value), stale: true });
  /** Follows the rows until the first value, then cuts. */
  async function cut() {
    const s = await setupTrpc();
    const a = s.follow();
    await until(() => a.last()?.status === "ready", "the first value");
    await s.down();
    await until(() => (a.last() as { stale?: true }).stale === true, "the cut");
    return { ...s, a };
  }

  it("the same value after several attempts: told once, then no longer stale", async () => {
    const s = await cut();
    const before = s.attempts();
    await until(() => s.attempts() >= before + 3, "several attempts");
    expect(s.a.states).toEqual([ready(rows), stale(rows)]);
    await s.up();
    await until(() => s.a.states.length === 3, "the return");
    expect(s.a.states[2]).toEqual(ready(rows));
    const values = s.a.states.map((x) => (x as { value: Row[] }).value);
    expect(values.every((v) => v === values[0])).toBe(true);
    s.setRows((r) => [...r, { id: 2, name: "b" }]);
    await until(() => s.a.last()?.value?.length === 2, "a patch after the return");
    expect(s.a.states).toHaveLength(4);
  });

  it("another value: whole, and the next patch applies to it", async () => {
    const s = await cut();
    s.setRows([{ id: 5, name: "e" }, { id: 6, name: "f" }]);
    await s.up();
    await until(() => s.a.states.length === 3, "the return");
    s.setRows((r) => r.slice(1));
    await until(() => s.a.states.length === 4, "the patch");
    expect(s.a.states.slice(1)).toEqual([stale(rows), ready([{ id: 5, name: "e" }, { id: 6, name: "f" }]), ready([{ id: 6, name: "f" }])]);
  });

  it("stopped meanwhile: nothing more", async () => {
    const s = await cut();
    s.a.stop();
    await s.up();
    const b = s.follow();
    await until(() => b.last()?.status === "ready", "another subscription");
    expect(s.a.states).toEqual([ready(rows), stale(rows)]);
    expect(b.states).toEqual([ready(rows)]);
  });

  it("restart() meanwhile: loading, not stale", async () => {
    const s = await cut();
    s.client.restart();
    await tick(50); // attempts of the new connection
    expect(s.a.states).toEqual([ready(rows), stale(rows), { status: "loading" }]);
    await s.up();
    await until(() => s.a.last()?.status === "ready", "the return");
    expect(s.a.states.slice(3)).toEqual([ready(rows)]);
  });

  it("a subscription that does not pass the whole of `on` works, and says nothing", async () => {
    const s = await setupTrpc();
    const a = recorder<Row[]>();
    s.client.follow<Row[]>(({ api }, { onData, onError, onComplete }) => api.rows.subscribe(undefined, { onData, onError, onComplete }), a.on);
    await until(() => a.last()?.status === "ready", "the first value");
    await s.down();
    await s.up();
    s.setRows([]);
    await until(() => a.last()?.value?.length === 0, "the value after the return");
    expect(a.states).toEqual([ready(rows), ready([])]);
  });

  it("the store of a source", async () => {
    const s = await setupTrpc();
    const store = createLiveStore(s.client.source("rows", ({ api }) => api.rows.subscribe));
    const states: unknown[] = [];
    store.subscribe(() => states.push(store.get()));
    await until(() => states.length === 1, "the first value");
    await s.down();
    await until(() => states.length === 2, "the cut");
    await s.up();
    await until(() => states.length === 3, "the return");
    expect(states).toEqual([ready(rows), stale(rows), ready(rows)]);
  });
});

describe("source()", () => {
  it("over tRPC: patches, and another account after restart()", async () => {
    const s = await setupTrpc();
    const rows = listened(createLiveStore(s.client.source("rows", ({ api }) => api.rows.subscribe)));
    const me = listened(createLiveStore(s.client.source("me", ({ api }) => api.me.subscribe)));
    await until(() => rows.last().status === "ready" && me.last().value === "ann", "first values");
    s.setRows((r) => [...r, { id: 2, name: "b" }]);
    await until(() => rows.last().value?.length === 2, "the patch");
    s.state.account = "bob";
    s.client.restart();
    expect([rows.last(), me.last()]).toEqual([{ status: "loading" }, { status: "loading" }]);
    await until(() => rows.last().value?.length === 2 && me.last().value === "bob", "the second account");
    rows.stop();
    me.stop();
  });

  it("over tRPC, with sources(): the same", async () => {
    const s = await setupTrpc();
    const live = s.client.sources(({ api }) => api);
    const rows = listened(createLiveStore(live.rows.subscribe));
    const me = listened(createLiveStore(live.me.subscribe));
    await until(() => rows.last().status === "ready" && me.last().value === "ann", "first values");
    s.setRows((r) => [...r, { id: 2, name: "b" }]);
    await until(() => rows.last().value?.length === 2, "the patch");
    s.state.account = "bob";
    s.client.restart();
    await until(() => me.last().value === "bob", "the second account");
    rows.stop();
    me.stop();
  });

  it("over oRPC: patches, with an input", async () => {
    const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }]);
    let open = 0;
    const router = {
      from: os.input({ "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: value as number }) } } as Schema<number, number>).handler(async function* ({ input, signal }) {
        open++;
        try {
          yield* liveStream(() => rows().filter((r) => r.id >= input), { signal, patch: "id" });
        } finally {
          open--;
        }
      }),
    };
    const { wss, url } = await listen();
    const handler = new RPCHandler(router);
    wss.on("connection", (ws) => void handler.upgrade(ws, { context: {} }));
    const client = createLiveClient({
      connect: () => {
        const socket = new WebSocket(url);
        return { socket, api: createORPCClient<RouterClient<typeof router>>(new RPCLink({ websocket: socket })) };
      },
      close: ({ socket }) => socket.close(),
      retry,
    });
    cleanups.push(() => client.close());
    const store = listened(createLiveStore(client.source("from", ({ api }) => api.from, 2)));
    await until(() => store.last().status === "ready", "the first value");
    expect(store.last().value).toEqual([]);
    setRows((x) => [...x, { id: 2, name: "b" }, { id: 3, name: "c" }]);
    await until(() => store.last().value?.length === 2, "the rows");
    const all = listened(createLiveStore(client.sources(({ api }) => api).from, { input: 1 }));
    await until(() => all.last().value?.length === 3, "the rows of sources()");
    all.stop();
    store.stop();
    await until(() => open === 0, "the end of the subscription");
  });
});

describe("over oRPC", () => {
  it("follows a stream, and replaces a lost socket", async () => {
    const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }]);
    const router = {
      rows: os.handler(async function* ({ signal }) {
        yield* liveStream(rows, { signal, patch: "id" });
      }),
    };
    const { wss, url } = await listen();
    const handler = new RPCHandler(router);
    wss.on("connection", (ws) => void handler.upgrade(ws, { context: {} }));
    const client = createLiveClient({
      connect: (lost) => {
        const socket = new WebSocket(url);
        socket.addEventListener("close", lost);
        return { socket, api: createORPCClient<RouterClient<typeof router>>(new RPCLink({ websocket: socket })) };
      },
      close: ({ socket }) => socket.close(),
      retry,
    });
    cleanups.push(() => client.close());
    const r = recorder<Row[]>();
    const stop = client.follow(({ api }, on) => api.rows(undefined, { signal: on.signal }), r.on);
    await until(() => r.last()?.status === "ready", "the first value");
    setRows((x) => [...x, { id: 2, name: "b" }]);
    await until(() => r.last()?.value?.length === 2, "the patch");
    for (const ws of wss.clients) ws.terminate();
    await until(() => r.states.at(-2)?.status === "lost", "the loss, and the return");
    const value = [{ id: 1, name: "a" }, { id: 2, name: "b" }];
    expect(r.states.slice(2)).toEqual([
      { status: "lost", error: { message: "The connection was lost" }, value, stale: true },
      { status: "ready", value, refreshing: false },
    ]);
    setRows((x) => [...x, { id: 3, name: "c" }]);
    await until(() => r.last()?.value?.length === 3, "the value after the loss");
    stop();
    client.close();
    await until(() => wss.clients.size === 0, "no socket");
  });
});
