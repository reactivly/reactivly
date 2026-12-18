// End-to-end check against a running server: two clients, global vs session state, Postgres, file.
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { RouterClient } from "@orpc/server";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { LiveState } from "reactivly";
import type { AppRouter } from "../server/router.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connect = () => {
  const websocket = new WebSocket("ws://localhost:2023");
  return { websocket, client: createORPCClient<RouterClient<AppRouter>>(new RPCLink({ websocket })) };
};
function watch<T>(start: () => Promise<AsyncIterable<LiveState<T>> & { return?: () => unknown }>) {
  const states: LiveState<T>[] = [];
  let it: { return?: () => unknown } | undefined;
  void (async () => {
    const iterator = await start();
    it = iterator;
    for await (const s of iterator) states.push(s);
  })().catch((e: Error) => {
    // Stopping a stream rejects its pending pull with an AbortError: expected.
    if (e.name !== "AbortError") console.error("stream error", e);
  });
  const last = () => states.at(-1);
  const value = () => { const l = last(); return l && l.status !== "loading" ? (l as { value?: T }).value : undefined; };
  return { states, last, value, stop: () => it?.return?.() };
}
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const a = connect();
const b = connect();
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

const n0 = countA.value()!;
const marker = `post-${Date.now()}`;
await a.client.addPost({ name: marker });
await sleep(800);
check("NOTIFY refreshes posts for A", !!postsA.value()?.some((p) => p.name === marker), postsA.last());
check("NOTIFY refreshes posts for B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());
check("shared item count follows", countA.value() === n0 + 1, countA.last());
check("refreshing state was emitted", postsA.states.some((s) => s.status === "ready" && s.refreshing));

await a.client.setMinLength({ value: 20 });
await sleep(800);
check("min length filters A's posts", postsA.value()!.every((p) => p.name.length >= 20), postsA.last());
check("min length does not affect B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());

const id = postsB.value()!.find((p) => p.name === marker)!.id;
await b.client.deletePost({ id });
await sleep(800);
check("delete propagates", !postsB.value()!.some((p) => p.id === id), postsB.last());
check("count back", countA.value() === n0, countA.last());

const file = fileURLToPath(new URL("../../shared/data.txt", import.meta.url));
const original = await readFile(file, "utf8");
await appendFile(file, "!");
await sleep(500);
check("file change is pushed", fileA.value() === original + "!", fileA.last());
await writeFile(file, original);
await sleep(300);

for (const s of [counterA, counterB, userA, userB, postsA, postsB, countA, fileA]) await s.stop();
a.websocket.close();
b.websocket.close();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
