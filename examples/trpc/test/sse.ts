// Does `live` work over tRPC SSE (httpSubscriptionLink)? Self-contained: server and client in one process.
// Checks streaming, and that the server `signal` aborts when the client stops or goes away.
import { createTRPCClient, httpSubscriptionLink } from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { createHTTPServer } from "@trpc/server/adapters/standalone";
import { createMemo, createSignal, onCleanup } from "@solidjs/signals";
import { EventSource } from "eventsource";
import { liveStream } from "@reactivly/core";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [tick, setTick] = createSignal(0);
let active = 0;
const tracked = createMemo(() => (active++, onCleanup(() => active--), tick()), { lazy: true });
let aborted = 0;

const t = initTRPC.create();
const router = t.router({
  stream: t.procedure.subscription(async function* ({ signal }) {
    signal?.addEventListener("abort", () => aborted++);
    yield* liveStream(tracked, { signal });
  }),
});
const server = createHTTPServer({ router });
server.listen(2098);

const client = createTRPCClient<typeof router>({
  links: [httpSubscriptionLink({ url: "http://localhost:2098", EventSource })],
});
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const seen: unknown[] = [];
const sub = client.stream.subscribe(undefined, { onData: (d) => seen.push(d) });
await sleep(500);
setTick(1);
await sleep(300);
check("generator streams over SSE", seen.length === 2, seen);
check("subscription active", active === 1, { active });

sub.unsubscribe();
await sleep(500);
check("unsubscribe aborts the server signal", aborted === 1, { aborted });
check("…and the live subscription is disposed", active === 0, { active });

server.close();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
