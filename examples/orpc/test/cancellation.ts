// Open point: does oRPC over WebSocket stream generators, and abort `signal` when the client
// stops the stream or disconnects? Self-contained: server and client in one process.
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import { os, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/ws";
import { createMemo, createSignal, onCleanup } from "@solidjs/signals";
import { liveStream } from "@reactivly/core";
import { WebSocketServer } from "ws";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [tick, setTick] = createSignal(0);
let active = 0;
const tracked = createMemo(
  () => {
    active++;
    onCleanup(() => active--);
    return tick();
  },
  { lazy: true }
);
let aborted = 0;
const router = {
  stream: os.handler(async function* ({ signal }) {
    signal?.addEventListener("abort", () => aborted++);
    yield* liveStream(tracked, { signal });
  }),
};
const handler = new RPCHandler(router);
const wss = new WebSocketServer({ port: 2099 });
wss.on("connection", (ws) => void handler.upgrade(ws, { context: {} }));

const open = () => {
  const websocket = new WebSocket("ws://localhost:2099");
  return { websocket, client: createORPCClient<RouterClient<typeof router>>(new RPCLink({ websocket })) };
};
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

// 1. Streaming over WebSocket
const c1 = open();
const it = await c1.client.stream();
const seen: unknown[] = [];
// The pending pull rejects with an AbortError when the client calls return(): expected.
void (async () => { for await (const s of it) seen.push(s); })().catch(() => {});
await sleep(200);
setTick(1);
await sleep(200);
check("generator streams over WebSocket", seen.length === 2, seen);

// 2. Client stops the stream, connection stays open
await it.return?.();
await sleep(300);
check("iterator.return() aborts the server signal", aborted === 1, { aborted });
check("…and the live subscription is disposed", active === 0, { active });

// 3. Client disconnects mid-stream
const c2 = open();
const it2 = await c2.client.stream();
void (async () => { for await (const _ of it2) void _; })().catch(() => {});
await sleep(200);
check("new subscription active", active === 1, { active });
c2.websocket.close();
await sleep(500);
check("disconnect aborts the server signal", aborted === 2, { aborted });
check("…and the live subscription is disposed", active === 0, { active });

c1.websocket.close();
wss.close();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
