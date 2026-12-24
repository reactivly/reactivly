// createLiveClient against real servers: tRPC and oRPC, over WebSocket.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import { os, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/ws";
import { createSignal } from "@solidjs/signals";
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import { initTRPC, TRPCError } from "@trpc/server";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createLiveClient, type LiveState } from "../src/client/index.js";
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
  return { wss, close, url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

const recorder = <T>() => {
  const states: LiveState<T>[] = [];
  return { states, on: (s: LiveState<T>) => void states.push(s), last: () => states.at(-1) as { status: string; value?: T } | undefined };
};

describe("over tRPC", () => {
  async function setup() {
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
    const { wss, url } = await listen();
    applyWSSHandler({ wss, router, createContext: ({ info }) => ({ account: info.connectionParams?.account ?? "" }) });
    let connected = 0;
    wss.on("connection", () => connected++);
    const client = createLiveClient({
      connect: () => {
        const socket = createWSClient({
          url,
          connectionParams: () => ({ account: state.account }),
          retryDelayMs: () => 10,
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
    return { client, state, stops, wss, follow, followMe, setRows, connected: () => connected };
  }

  it("shares a socket, applies patches, resumes after a cut", async () => {
    const s = await setup();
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
    const s = await setup();
    s.state.refuse = 2;
    const a = s.follow();
    await until(() => a.last()?.status === "ready", "the third attempt");
    expect(a.states[0]).toEqual({ status: "error", error: { message: "expired" } });
    for (const stop of s.stops) stop.abort();
    s.stops.clear();
    await until(() => s.stops.size === 1, "a new subscription");
    s.setRows([{ id: 9, name: "z" }]);
    await until(() => a.last()?.value?.[0]?.id === 9, "a value after the end");
  });

  it("restart() follows the new account, close() leaves no socket", async () => {
    const s = await setup();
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
    await until(() => r.last()?.status === "error", "the loss");
    expect(r.last()?.value).toHaveLength(2);
    setRows((x) => [...x, { id: 3, name: "c" }]);
    await until(() => r.last()?.value?.length === 3, "the value after the loss");
    stop();
    client.close();
    await until(() => wss.clients.size === 0, "no socket");
  });
});
