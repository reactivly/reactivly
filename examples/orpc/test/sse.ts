// Does `live` work over oRPC HTTP streaming (SSE, @orpc/server/node + @orpc/client/fetch)?
// Self-contained: server and client in one process. Checks streaming, and that the server
// `signal` aborts when the client stops the stream.
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { os, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/node";
import { createMemo, createSignal, onCleanup } from "@solidjs/signals";
import { createServer } from "node:http";
import { liveStream } from "@reactivly/core";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [tick, setTick] = createSignal(0);
let active = 0;
const tracked = createMemo(() => (active++, onCleanup(() => active--), tick()), { lazy: true });
let aborted = 0;

const router = {
  stream: os.handler(async function* ({ signal }) {
    signal?.addEventListener("abort", () => aborted++);
    yield* liveStream(tracked, { signal });
  }),
};
const handler = new RPCHandler(router);
const server = createServer(async (req, res) => {
  const { matched } = await handler.handle(req, res, { prefix: "/rpc", context: {} });
  if (!matched) res.writeHead(404).end();
});
server.listen(2097);

const client: RouterClient<typeof router> = createORPCClient(new RPCLink({ url: "http://localhost:2097/rpc" }));
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const it = await client.stream();
const seen: unknown[] = [];
// Stopping the stream rejects the pending pull with an AbortError: expected.
void (async () => { for await (const s of it) seen.push(s); })().catch(() => {});
await sleep(300);
setTick(1);
await sleep(300);
check("generator streams over HTTP (SSE)", seen.length === 2, seen);
check("subscription active", active === 1, { active });

await it.return?.();
await sleep(500);
check("iterator.return() aborts the server signal", aborted === 1, { aborted });
check("…and the live subscription is disposed", active === 0, { active });

server.close();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
