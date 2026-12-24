// End-to-end check against a running server: two clients, global vs session state, Postgres, file.
// Usage: tsx test/e2e.ts [ws|sse]. A third client reuses the first cookie, over the other transport.
import { createORPCClient } from "@orpc/client";
import { RPCLink as FetchLink } from "@orpc/client/fetch";
import { RPCLink as WebSocketLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A client that keeps its session cookie, like a browser. */
const connect = async (via: Transport, cookie?: string) => {
  if (!cookie) {
    const res = await fetch("http://localhost:2023/"); // any request: the server answers with Set-Cookie
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  }
  const headers = { cookie };
  const link =
    via === "ws"
      ? new WebSocketLink({ websocket: new WS("ws://localhost:2023", { headers }) as unknown as WebSocket })
      : new FetchLink({ url: "http://localhost:2023/rpc", headers });
  return { cookie, client: createORPCClient<RouterClient<AppRouter>>(link) };
};
/** Records what a stream sends (`updates`) and the states rebuilt from it (patches applied). */
function watch<T>(start: () => Promise<AsyncIterable<LiveUpdate<T>> & { return?: () => unknown }>) {
  const states: LiveState<T>[] = [];
  const updates: LiveUpdate<T>[] = [];
  let it: { return?: () => unknown } | undefined;
  void (async () => {
    const iterator = await start();
    it = iterator;
    for await (const u of iterator) {
      updates.push(u);
      states.push(applyLiveUpdate(states.at(-1), u));
    }
  })().catch((e: Error) => {
    // Stopping a stream rejects its pending pull with an AbortError: expected.
    if (e.name !== "AbortError") console.error("stream error", e);
  });
  const last = () => states.at(-1);
  const value = () => { const l = last(); return l && l.status !== "loading" ? (l as { value?: T }).value : undefined; };
  return { states, updates, last, value, stop: () => it?.return?.() };
}
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const a = await connect(transport);
const b = await connect(transport);
check("each client gets its own session cookie", a.cookie !== b.cookie, [a.cookie, b.cookie]);
await sleep(300);

const counterA = watch<number>(() => a.client.counter());
const counterB = watch<number>(() => b.client.counter());
const userA = watch<string | null>(() => a.client.user());
const userB = watch<string | null>(() => b.client.user());
const postsA = watch<{ id: number; name: string }[]>(() => a.client.posts());
const postsB = watch<{ id: number; name: string }[]>(() => b.client.posts());
const countA = watch<number>(() => a.client.itemCount());
const fileA = watch<string>(() => a.client.file());
await sleep(800);

const c0 = counterB.value()!;
await a.client.increment({ by: 2 });
await sleep(200);
check("global counter is shared", counterB.value() === c0 + 2, counterB.last());

await a.client.login({ name: "alice" });
await sleep(200);
check("session user changes for A", userA.value() === "alice", userA.last());
check("session user does not leak to B", userB.value() === null, userB.last());

const login = await b.client.login({ name: "x" }).then(() => "ok", (e: Error) => e.message);
check("input validation rejects a 1-char name", login !== "ok", login);

// Two rows of our own, so that the list has rows to keep (a patch carrying every row is sent whole).
const seed = [`seed-${Date.now()}-1`, `seed-${Date.now()}-2`];
for (const name of seed) await a.client.addPost({ name });
await sleep(800);
const n0 = countA.value()!;
const marker = `post-${Date.now()}`;
await a.client.addPost({ name: marker });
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

await a.client.setMinLength({ value: 20 });
await sleep(800);
// A moves to a filter nobody reads yet: its previous posts, refreshing, until the new ones.
check("a new filter is refreshing first", postsA.states.some((s) => s.status === "ready" && s.refreshing));
check("min length filters A's posts", postsA.value()!.every((p) => p.name.length >= 20), postsA.last());
check("min length does not affect B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());

const id = postsB.value()!.find((p) => p.name === marker)!.id;
await b.client.deletePost({ id });
await sleep(800);
check("delete propagates", !postsB.value()!.some((p) => p.id === id), postsB.last());
check("a delete is sent as a patch", postsB.updates.some((u) => !!listPatch(u)?.removed?.includes(id)), postsB.updates.at(-1));
const postsB2 = watch<{ id: number; name: string }[]>(() => b.client.posts());
await sleep(500);
check("the patched list equals the list a new subscriber gets", JSON.stringify(postsB.value()) === JSON.stringify(postsB2.value()), [postsB.value(), postsB2.value()]);
await postsB2.stop();
check("count back", countA.value() === n0, countA.last());
for (const p of postsB.value()!.filter((p) => seed.includes(p.name))) await a.client.deletePost({ id: p.id });

const file = fileURLToPath(new URL("../../shared/data.txt", import.meta.url));
const original = await readFile(file, "utf8");
await appendFile(file, "!");
await sleep(500);
check("file change is pushed", fileA.value() === original + "!", fileA.last());
await writeFile(file, original);
await sleep(300);

// "Reload" over the other transport: drop every stream of A, come back with the same cookie.
for (const s of [counterA, userA, postsA, countA, fileA]) await s.stop();
await sleep(300);
const a2 = await connect(other, a.cookie);
const userA2 = watch<string | null>(() => a2.client.user());
await sleep(500);
check(`the session survives a reload over ${other} (same cookie)`, userA2.value() === "alice", userA2.last());

for (const s of [userA2, counterB, userB, postsB]) await s.stop();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
