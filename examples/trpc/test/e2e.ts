// End-to-end check against a running server (pnpm dev:server + the database).
// Usage: tsx test/e2e.ts [ws|sse]. Two clients with their own session cookie; a third one
// reuses the first cookie, over the other transport.
import { createTRPCClient, createWSClient, httpBatchLink, httpSubscriptionLink, splitLink, wsLink } from "@trpc/client";
import { EventSource } from "eventsource";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { LiveState, LiveUpdate } from "@reactivly/core";
import { applyLiveUpdate } from "@reactivly/core/client";
import WS from "ws";
import type { AppRouter } from "../server/router.ts";

type Transport = "ws" | "sse";
const transport: Transport = process.argv[2] === "sse" ? "sse" : "ws";
const other: Transport = transport === "ws" ? "sse" : "ws";
console.log(`transport: ${transport}`);
const URL_ = "http://localhost:2022";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A client that keeps its session cookie, like a browser. */
async function connect(via: Transport, cookie?: string) {
  if (!cookie) {
    const res = await fetch(`${URL_}/counter`); // any request: the server answers with Set-Cookie
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  }
  const headers = { cookie };
  const links =
    via === "ws"
      ? [
          wsLink({
            client: createWSClient({
              url: "ws://localhost:2022",
              // Browsers send the cookie on the upgrade; in Node, pass it explicitly.
              WebSocket: class extends WS {
                constructor(url: string, protocols?: string | string[]) {
                  super(url, protocols, { headers });
                }
              } as unknown as typeof WebSocket,
            }),
          }),
        ]
      : [
          splitLink({
            condition: (op) => op.type === "subscription",
            true: httpSubscriptionLink({
              url: URL_,
              EventSource,
              eventSourceOptions: {
                fetch: (input, init) => fetch(input, { ...init, headers: { ...init?.headers, ...headers } }),
              },
            }),
            false: httpBatchLink({ url: URL_, headers }),
          }),
        ];
  return { client: createTRPCClient<AppRouter>({ links }), cookie };
}

/** Records what a subscription sends (`updates`) and the states rebuilt from it (patches applied). */
function watch<T>(sub: (o: { onData: (d: LiveUpdate<T>) => void; onError: (e: unknown) => void }) => { unsubscribe(): void }) {
  const states: LiveState<T>[] = [];
  const updates: LiveUpdate<T>[] = [];
  const onData = (d: LiveUpdate<T>) => {
    updates.push(d);
    states.push(applyLiveUpdate(states.at(-1), d));
  };
  const s = sub({ onData, onError: (e) => console.error("sub error", e) });
  const last = () => states.at(-1);
  const value = () => { const l = last(); return l && l.status !== "loading" ? (l as { value?: T }).value : undefined; };
  return { states, updates, last, value, unsubscribe: s.unsubscribe };
}
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const a = await connect(transport);
const b = await connect(transport);
check("each client gets its own session cookie", a.cookie !== b.cookie, [a.cookie, b.cookie]);

const counterA = watch<number>((o) => a.client.counter.subscribe(undefined, o));
const counterB = watch<number>((o) => b.client.counter.subscribe(undefined, o));
const userA = watch<string | null>((o) => a.client.user.subscribe(undefined, o));
const userB = watch<string | null>((o) => b.client.user.subscribe(undefined, o));
const postsA = watch<{ id: number; name: string }[]>((o) => a.client.posts.subscribe(undefined, o));
const postsB = watch<{ id: number; name: string }[]>((o) => b.client.posts.subscribe(undefined, o));
const countA = watch<number>((o) => a.client.itemCount.subscribe(undefined, o));
const fileA = watch<string>((o) => a.client.file.subscribe(undefined, o));
await sleep(1000);

const c0 = counterB.value()!;
await a.client.increment.mutate({ by: 2 });
await sleep(300);
check("global counter is shared", counterB.value() === c0 + 2, counterB.last());

await a.client.login.mutate({ name: "alice" });
await sleep(300);
check("session user changes for A", userA.value() === "alice", userA.last());
check("session user does not leak to B", userB.value() === null, userB.last());

const login = await b.client.login.mutate({ name: "x" }).then(() => "ok", (e: Error) => e.message);
check("input validation rejects a 1-char name", login !== "ok", login);

// Two rows of our own, so that the list has rows to keep (a patch carrying every row is sent whole).
const seed = [`seed-${Date.now()}-1`, `seed-${Date.now()}-2`];
for (const name of seed) await a.client.addPost.mutate({ name });
await sleep(800);
const n0 = countA.value()!;
const marker = `post-${Date.now()}`;
await a.client.addPost.mutate({ name: marker });
await sleep(800);
check("NOTIFY refreshes posts for A", !!postsA.value()?.some((p) => p.name === marker), postsA.last());
check("NOTIFY refreshes posts for B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());
// Posts are sent with `patch: "id"`: the whole list first, then patches.
const listPatch = (u: LiveUpdate<unknown>) => (u.status === "patch" && u.patch.key !== undefined ? u.patch : undefined);
check("posts start with the whole list", postsA.updates.find((u) => u.status !== "loading")?.status === "ready", postsA.updates[0]);
check("an insert is sent as a patch", postsA.updates.some((u) => !!listPatch(u)?.added?.some(([, p]) => (p as { name: string }).name === marker)), postsA.updates.at(-1));
check("shared item count follows", countA.value() === n0 + 1, countA.last());
// A write re-runs the shared query: the clients get the new value only, no refreshing state.
check("a write sends no refreshing state", !postsA.states.some((s) => s.status === "ready" && s.refreshing));

await a.client.setMinLength.mutate({ value: 20 });
await sleep(800);
// A moves to a filter nobody reads yet: its previous posts, refreshing, until the new ones.
check("a new filter is refreshing first", postsA.states.some((s) => s.status === "ready" && s.refreshing));
check("min length filters A's posts", postsA.value()!.every((p) => p.name.length >= 20), postsA.last());
check("min length does not affect B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());

const id = postsB.value()!.find((p) => p.name === marker)!.id;
await b.client.deletePost.mutate({ id });
await sleep(800);
check("delete propagates", !postsB.value()!.some((p) => p.id === id), postsB.last());
check("a delete is sent as a patch", postsB.updates.some((u) => !!listPatch(u)?.removed?.includes(id)), postsB.updates.at(-1));
const postsB2 = watch<{ id: number; name: string }[]>((o) => b.client.posts.subscribe(undefined, o));
await sleep(500);
check("the patched list equals the list a new subscriber gets", JSON.stringify(postsB.value()) === JSON.stringify(postsB2.value()), [postsB.value(), postsB2.value()]);
postsB2.unsubscribe();
check("count back", countA.value() === n0, countA.last());
for (const p of postsB.value()!.filter((p) => seed.includes(p.name))) await a.client.deletePost.mutate({ id: p.id });

const file = fileURLToPath(new URL("../../shared/data.txt", import.meta.url));
const original = await readFile(file, "utf8");
await appendFile(file, "!");
await sleep(500);
check("file change is pushed", fileA.value() === original + "!", fileA.last());
await writeFile(file, original);
await sleep(300);

// "Reload" over the other transport: drop every stream of A, come back with the same cookie.
for (const s of [counterA, userA, postsA, countA, fileA]) s.unsubscribe();
await sleep(300);
const a2 = await connect(other, a.cookie);
const userA2 = watch<string | null>((o) => a2.client.user.subscribe(undefined, o));
await sleep(500);
check(`the session survives a reload over ${other} (same cookie)`, userA2.value() === "alice", userA2.last());

for (const s of [userA2, counterB, userB, postsB]) s.unsubscribe();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
