// End-to-end check against a running server: two clients, global vs session state, Postgres, file.
import { createTRPCClient, createWSClient, wsLink } from "@trpc/client";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { LiveState } from "reactivly";
import type { AppRouter } from "../server/router.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connect = () => {
  const ws = createWSClient({ url: "ws://localhost:2022" });
  return { ws, client: createTRPCClient<AppRouter>({ links: [wsLink({ client: ws })] }) };
};
function watch<T>(sub: (o: { onData: (d: LiveState<T>) => void; onError: (e: unknown) => void }) => { unsubscribe(): void }) {
  const states: LiveState<T>[] = [];
  const s = sub({ onData: (d) => states.push(d), onError: (e) => console.error("sub error", e) });
  const last = () => states.at(-1);
  const value = () => { const l = last(); return l && l.status !== "loading" ? (l as { value?: T }).value : undefined; };
  return { states, last, value, unsubscribe: s.unsubscribe };
}
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}`, ok ? "" : JSON.stringify(detail));
};

const a = connect();
const b = connect();

const counterA = watch<number>((o) => a.client.counter.subscribe(undefined, o));
const counterB = watch<number>((o) => b.client.counter.subscribe(undefined, o));
const userA = watch<string | null>((o) => a.client.user.subscribe(undefined, o));
const userB = watch<string | null>((o) => b.client.user.subscribe(undefined, o));
const postsA = watch<{ id: number; name: string }[]>((o) => a.client.posts.subscribe(undefined, o));
const postsB = watch<{ id: number; name: string }[]>((o) => b.client.posts.subscribe(undefined, o));
const countA = watch<number>((o) => a.client.itemCount.subscribe(undefined, o));
const fileA = watch<string>((o) => a.client.file.subscribe(undefined, o));
await sleep(800);

const c0 = counterB.value()!;
await a.client.increment.mutate({ by: 2 });
await sleep(200);
check("global counter is shared", counterB.value() === c0 + 2, counterB.last());

await a.client.login.mutate({ name: "alice" });
await sleep(200);
check("session user changes for A", userA.value() === "alice", userA.last());
check("session user does not leak to B", userB.value() === null, userB.last());

const login = await b.client.login.mutate({ name: "x" }).then(() => "ok", (e: Error) => e.message);
check("input validation rejects a 1-char name", login !== "ok", login);

const n0 = countA.value()!;
const marker = `post-${Date.now()}`;
await a.client.addPost.mutate({ name: marker });
await sleep(800);
check("NOTIFY refreshes posts for A", !!postsA.value()?.some((p) => p.name === marker), postsA.last());
check("NOTIFY refreshes posts for B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());
check("shared item count follows", countA.value() === n0 + 1, countA.last());
check("refreshing state was emitted", postsA.states.some((s) => s.status === "ready" && s.refreshing));

await a.client.setMinLength.mutate({ value: 20 });
await sleep(800);
check("min length filters A's posts", postsA.value()!.every((p) => p.name.length >= 20), postsA.last());
check("min length does not affect B", !!postsB.value()?.some((p) => p.name === marker), postsB.last());

const id = postsB.value()!.find((p) => p.name === marker)!.id;
await b.client.deletePost.mutate({ id });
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

for (const s of [counterA, counterB, userA, userB, postsA, postsB, countA, fileA]) s.unsubscribe();
a.ws.close();
b.ws.close();
console.log(failures ? `${failures} failure(s)` : "all good");
process.exit(failures ? 1 : 0);
