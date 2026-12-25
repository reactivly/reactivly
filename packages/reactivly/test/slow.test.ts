// Slow clients: which transports wait for them, and dropSlowClients for those that do not.
import http, { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { os } from "@orpc/server";
import { RPCHandler } from "@orpc/server/ws";
import { createSignal } from "@solidjs/signals";
import { initTRPC } from "@trpc/server";
import { createHTTPServer } from "@trpc/server/adapters/standalone";
import { applyWSSHandler } from "@trpc/server/adapters/ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { dropSlowClients, liveStream } from "../src/index.js";
import { tick, until } from "./helpers/time.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A live value of `size` bytes (100 KB), and how many times the transport took one. */
function source(size = 100_000) {
  const [text, setText] = createSignal("");
  const state = { sent: 0 };
  async function* stream(signal?: AbortSignal) {
    for await (const s of liveStream(text, { signal })) {
      state.sent++;
      yield s;
    }
  }
  const write = async (n: number) => {
    for (let i = 0; i < n; i++) {
      setText(String(i % 10).repeat(size));
      await tick(1);
    }
  };
  return { state, stream, write };
}

async function wsServer() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => {
    for (const ws of wss.clients) ws.terminate();
    server.close();
  });
  return { wss, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Connects, subscribes, reads the first message, then nothing more. */
async function stuckClient(url: string, message: string) {
  const ws = new WebSocket(url);
  ws.on("error", () => {});
  cleanups.push(() => ws.terminate());
  await new Promise((r) => ws.once("open", r));
  ws.send(message);
  await new Promise((r) => ws.once("message", r));
  ws.pause();
  return ws;
}
const subscribe = JSON.stringify({ id: 1, method: "subscription", params: { path: "text" } });

async function overTRPC() {
  const s = source();
  const t = initTRPC.create();
  const router = t.router({ text: t.procedure.subscription(({ signal }) => s.stream(signal)) });
  const { wss, url } = await wsServer();
  applyWSSHandler({ wss, router });
  await stuckClient(url, subscribe);
  return { ...s, wss, router, server: [...wss.clients][0]! };
}

describe("a client that stops reading", () => {
  it("tRPC over WebSocket does not wait: everything piles up", async () => {
    const { state, write, server } = await overTRPC();
    await write(200);
    expect(state.sent).toBeGreaterThan(190); // no state skipped
    expect(server.bufferedAmount).toBeGreaterThan(5_000_000);
  });

  it("oRPC over WebSocket does not wait either", async () => {
    const s = source();
    const router = { text: os.handler(({ signal }) => s.stream(signal)) };
    const { wss, url } = await wsServer();
    const handler = new RPCHandler(router);
    wss.on("connection", (ws) => void handler.upgrade(ws, { context: {} }));
    await stuckClient(url, JSON.stringify({ i: "1", p: { u: "orpc://localhost/text", b: {} } }));
    await s.write(200);
    expect(s.state.sent).toBeGreaterThan(190);
    expect([...wss.clients][0]!.bufferedAmount).toBeGreaterThan(5_000_000);
  });

  it("tRPC over SSE waits: the states in between are skipped", async () => {
    // The system buffers up to about 10 MB before the server waits (Linux): 40 MB are far beyond.
    const s = source(1_000_000);
    const t = initTRPC.create();
    const server = createHTTPServer({
      router: t.router({ text: t.procedure.subscription(({ signal }) => s.stream(signal)) }),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const req = http.get({ port: (server.address() as AddressInfo).port, path: "/text", headers: { accept: "text/event-stream" } });
    cleanups.push(() => (req.destroy(), server.closeAllConnections(), server.close()));
    const res = await new Promise<http.IncomingMessage>((r) => req.once("response", r));
    res.pause();
    await until(() => s.state.sent > 0);
    await s.write(40);
    expect(s.state.sent).toBeLessThan(20);
  });
});

describe("dropSlowClients", () => {
  it("cuts a real client that does not read, and keeps the others", async () => {
    const { wss, write, server } = await overTRPC();
    const url = `ws://127.0.0.1:${(wss.options.server!.address() as AddressInfo).port}`;
    const good = new WebSocket(url);
    cleanups.push(() => good.terminate());
    await new Promise((r) => good.once("open", r));
    good.send(subscribe);
    let received = 0;
    good.on("message", () => received++);
    cleanups.push(dropSlowClients(wss.clients, { grace: 100, interval: 20 }));
    await write(100);
    await until(() => server.readyState === server.CLOSED, "the cut");
    expect(wss.clients.size).toBe(1);
    const before = received;
    await write(1);
    await until(() => received > before, "the other client");
  });

  const fake = (bufferedAmount: number) => ({ bufferedAmount, terminate: vi.fn() });

  it("leaves time to a queue that goes down, not to one that stays or grows", () => {
    vi.useFakeTimers();
    const stuck = fake(2000);
    const draining = fake(2000);
    const growing = fake(1500);
    const small = fake(1000);
    const clients = new Set([stuck, draining, growing, small]);
    const stop = dropSlowClients(clients, { max: 1000, grace: 3000, interval: 1000 });
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(1000);
      draining.bufferedAmount -= 100;
      growing.bufferedAmount += i % 2 ? -50 : 200; // it empties a little, but fills faster
    }
    expect(stuck.terminate).toHaveBeenCalledTimes(1);
    expect(growing.terminate).toHaveBeenCalledTimes(1);
    expect(draining.terminate).not.toHaveBeenCalled();
    expect(small.terminate).not.toHaveBeenCalled();
    clients.delete(stuck);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(stuck.terminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** The number of checks each queue lasted; its length if it was not cut. */
  const lasted = (amounts: number[]) => {
    vi.useFakeTimers();
    const client = fake(amounts[0]!);
    let checks = 0;
    const clients = { *[Symbol.iterator]() { if (!client.terminate.mock.calls.length) yield client; } };
    const stop = dropSlowClients(clients, { max: 1000, grace: 3000, interval: 1000 });
    for (const amount of amounts) {
      client.bufferedAmount = amount;
      vi.advanceTimersByTime(1000);
      if (client.terminate.mock.calls.length) break;
      checks++;
    }
    stop();
    return checks;
  };

  it("leaves time to a queue that goes down after a burst, not to bursts that pile up", () => {
    expect(lasted([2000, 5000, 4000, 3000, 2500, 2100, 1800])).toBe(7);
    const steady = Array.from({ length: 40 }, (_, i) => 5000 - 1000 * (i % 4));
    expect(lasted(steady)).toBe(40);
    const piling = Array.from({ length: 40 }, (_, i) => 5000 - 1000 * (i % 4) + 500 * i);
    expect(lasted(piling)).toBeLessThan(12);
    expect(lasted([2000, 5000, 5000, 5000, 5000])).toBe(3);
  });
});
