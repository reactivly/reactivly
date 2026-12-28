// `createLiveInfiniteStore` against real servers: tRPC and oRPC, over WebSocket and SSE.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createORPCClient } from "@orpc/client";
import { RPCLink as FetchLink } from "@orpc/client/fetch";
import { RPCLink as SocketLink } from "@orpc/client/websocket";
import { os, type RouterClient, type Schema } from "@orpc/server";
import { RPCHandler as NodeHandler } from "@orpc/server/node";
import { RPCHandler as SocketHandler } from "@orpc/server/ws";
import { createSignal } from "@solidjs/signals";
import { createTRPCClient, createWSClient, httpSubscriptionLink, wsLink } from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { EventSource } from "eventsource";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createLiveClient, createLiveInfiniteStore, type LiveInfiniteState } from "../src/client/index.js";
import { createLiveQuery, live, liveStats } from "../src/index.js";
import { until } from "./helpers/time.js";

type Row = { id: number; name: string };
type Input = { after?: number; before?: number };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PAGE = 5;
const schema = { "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value: value as Input }) } } as Schema<Input, Input>;

function state() {
  const [rows, setRows] = createSignal<Row[]>(Array.from({ length: 30 }, (_, i) => ({ id: 30 - i, name: "x" })));
  const page = createLiveQuery(async (after?: number, before?: number) => {
    const range = rows().filter((row) => (after === undefined || row.id >= after) && (before === undefined || row.id < before));
    return after === undefined ? range.slice(0, PAGE) : range;
  });
  const feed = live(({ input }: { input: Input; signal?: AbortSignal }) => page(input.after, input.before), { patch: "id" });
  return { rows, setRows, feed };
}
type Feed = ReturnType<typeof state>["feed"];

async function listen(http: Server) {
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  cleanups.push(() => {
    http.closeAllConnections();
    return new Promise((r) => http.close(r));
  });
  return `127.0.0.1:${(http.address() as AddressInfo).port}`;
}
async function sockets() {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  const url = `ws://${await listen(http)}`;
  const cut = () => wss.clients.forEach((ws) => ws.terminate());
  cleanups.push(cut);
  return { wss, url, cut };
}
const retry = { minDelay: 10, maxDelay: 50 };
const options = { cursor: (row: Row) => row.id, pageSize: PAGE };
const trpc = (feed: Feed) => {
  const t = initTRPC.create();
  return t.router({ feed: t.procedure.input(schema).subscription(feed) });
};
const orpc = (feed: Feed) => ({ feed: os.input(schema).handler(feed) });

const transports = {
  async "tRPC, WebSocket"(feed: Feed) {
    const router = trpc(feed);
    const { wss, url, cut } = await sockets();
    applyWSSHandler({ wss, router });
    const client = createLiveClient({
      connect: () => {
        const socket = createWSClient({ url, retryDelayMs: () => 10 });
        return { socket, api: createTRPCClient<typeof router>({ links: [wsLink({ client: socket })] }) };
      },
      close: ({ socket }) => socket.close(),
      retry,
    });
    cleanups.push(() => client.close());
    return { cut, store: createLiveInfiniteStore(client.sources(({ api }) => api).feed.subscribe, options) };
  },
  async "tRPC, SSE"(feed: Feed) {
    const router = trpc(feed);
    const http = createServer(createHTTPHandler({ router }));
    const url = `http://${await listen(http)}`;
    const client = createLiveClient({
      connect: () => createTRPCClient<typeof router>({ links: [httpSubscriptionLink({ url, EventSource })] }),
      retry,
    });
    cleanups.push(() => client.close());
    return { cut: () => http.closeAllConnections(), store: createLiveInfiniteStore(client.sources((api) => api).feed.subscribe, options) };
  },
  async "oRPC, WebSocket"(feed: Feed) {
    const router = orpc(feed);
    const { wss, url, cut } = await sockets();
    const handler = new SocketHandler(router);
    wss.on("connection", (ws) => void handler.upgrade(ws, { context: {} }));
    const client = createLiveClient({
      connect: (lost) => {
        const socket = new WebSocket(url);
        socket.addEventListener("close", lost);
        return { socket, api: createORPCClient<RouterClient<typeof router>>(new SocketLink({ websocket: socket })) };
      },
      close: ({ socket }) => socket.close(),
      retry,
    });
    cleanups.push(() => client.close());
    return { cut, store: createLiveInfiniteStore(client.sources(({ api }) => api).feed, options) };
  },
  async "oRPC, SSE"(feed: Feed) {
    const router = orpc(feed);
    const handler = new NodeHandler(router);
    const http = createServer((req, res) => void handler.handle(req, res, { context: {} }));
    const url = `http://${await listen(http)}`;
    const client = createLiveClient({ connect: () => createORPCClient<RouterClient<typeof router>>(new FetchLink({ url })), retry });
    cleanups.push(() => client.close());
    return { cut: () => http.closeAllConnections(), store: createLiveInfiniteStore(client.sources((api) => api).feed, options) };
  },
};

describe.each(Object.keys(transports) as (keyof typeof transports)[])("an infinite list over %s", (name) => {
  it("grows both ways, survives a cut, and leaves nothing", { timeout: 20_000 }, async () => {
    const s = state();
    const { store, cut } = await transports[name](s.feed);
    const states: LiveInfiniteState<Row>[] = [];
    const stop = store.subscribe(() => states.push(store.get()));
    cleanups.push(stop);
    const shows = (length: number) => () =>
      store.get().items.length === length && JSON.stringify(store.get().items) === JSON.stringify(s.rows().slice(0, length));
    const add = (id: number) => s.setRows((rows) => [{ id, name: "new" }, ...rows]);

    await until(shows(5), "the first page");
    add(31);
    await until(shows(6), "a new row, none pushed out");
    store.loadMore();
    await until(shows(11), "the second page");
    store.loadMore();
    await until(shows(16), "the third page");
    s.setRows((rows) => rows.filter((row) => row.id !== 26)); // where the first page ends
    await until(shows(15), "one row fewer");

    cut();
    add(32);
    // EventSource waits a few seconds before it connects again.
    await until(() => shows(16)() && !store.get().stale && store.get().status === "ready", "the list after the cut", 15_000);
    add(33);
    await until(shows(17), "live again");
    expect(states.every(({ items }) => items.every((row, i) => i === 0 || row.id < items[i - 1]!.id))).toBe(true);

    stop();
    await until(() => liveStats().subscriptions === 0, "no subscription left");
  });
});
