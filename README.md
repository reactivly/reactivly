# Reactivly

> ⚡ Live queries for **tRPC** and **oRPC**, written with **Solid 2 signals**.

Declare your server state with the primitives of [`@solidjs/signals`](https://www.npmjs.com/package/@solidjs/signals)
(the reactive core of Solid 2): signals, memos, async memos, projections. Reactivly turns any reactive read into a
stream your transport already knows how to send. When a signal, a database table or a file changes, every client
watching a value that depends on it receives the new value. You never write invalidation code.

![instant updates](https://raw.githubusercontent.com/reactivly/reactivly/main/reactivly.gif "Reactivly")

- **No new transport.** You keep your tRPC or oRPC setup, over WebSocket or SSE; a live procedure is `subscription(live(fn))`.
- **No new reactive model.** Solid's primitives, used as they are: async, cancellation, pending state and keyed reconciliation come from Solid.
- **Global or per connection, by where you declare it.** Module level is shared by every client; inside a connection's `createRoot` it belongs to that client.
- **External sources.** Postgres tables (LISTEN/NOTIFY), SQLite tables and files, only watched while someone reads them.
- **Type-safe end to end**, through your transport's own inference.

## How it works

![How Reactivly works: databases and files notify adapters, live queries re-run once per change and are shared by every client, live() streams their states over tRPC or oRPC to any UI framework](https://raw.githubusercontent.com/reactivly/reactivly/main/architecture.svg?sanitize=true)

## Install

```bash
npm install @reactivly/core @solidjs/signals
npm install pg              # only for @reactivly/core/pg
npm install @vlasky/zongji  # only for @reactivly/core/mysql, binlog mode
```

ESM only, Node 22 or later.

**No backward compatibility for now.** Until further notice, a minor version can break the API, the protocol or the
database triggers. The library ships no compatibility layer, upgrade script or rollback path: consumers who need one
provide it themselves. The [changelog](https://github.com/reactivly/reactivly/blob/main/packages/reactivly/CHANGELOG.md)
marks these changes as **Breaking**.

## Quick start

### 1. Declare the state with Solid

```ts
// state.ts
import { createSignal } from "@solidjs/signals";
import { createLiveQuery } from "@reactivly/core";
import { createPgListener } from "@reactivly/core/pg";
import { db, items } from "./db"; // your Drizzle setup

// Module level: global, shared by every client
export const [counter, setCounter] = createSignal(0);

const listener = createPgListener({ connectionString: process.env.DATABASE_URL! });
const items$ = listener.table(items); // the Drizzle table; reading it re-runs the reader on every change

// Live queries, declared at module level and shared: run while someone reads them
export const itemCount = createLiveQuery(async () => {
  const table = items$();                     // tracked reads first, before any await
  const [row] = await db.select({ n: count() }).from(table);
  return row.n;
});

// One query per value of `min`, shared by the clients that ask for it
export const postsByLength = createLiveQuery(async (min: number) => {
  const table = items$();
  return db.select().from(table).where(sql`length(${table.name}) >= ${min}`);
});
```

### 2. Serve it

With **tRPC v11**:

```ts
import { initTRPC } from "@trpc/server";
import { live } from "@reactivly/core";
import { z } from "zod";

const t = initTRPC.create();

export const router = t.router({
  counter: t.procedure.subscription(live(counter)),
  count: t.procedure.subscription(live(itemCount)),
  byLength: t.procedure.input(z.number()).subscription(live(({ input }) => postsByLength(input))),
  increment: t.procedure.mutation(() => void setCounter((n) => n + 1)),
});
```

With **oRPC**, the procedures are the same:

```ts
import { os } from "@orpc/server";
import { live } from "@reactivly/core";
import { z } from "zod";

export const router = {
  counter: os.handler(live(counter)),
  count: os.handler(live(itemCount)),
  byLength: os.input(z.number()).handler(live(({ input }) => postsByLength(input))),
  increment: os.handler(() => void setCounter((n) => n + 1)),
};
```

Serve the router as usual, over WebSocket or SSE: Reactivly adds nothing there.

#### State the server keeps for one client

What the client chooses goes in the input, as above. Some state belongs to the connection instead: a choice that several
procedures follow, a place in a room, presence. Create it in a root, one per connection:

```ts
import { createRoot, createSignal } from "@solidjs/signals";

export const createSession = () =>
  createRoot((dispose) => {
    const [minLength, setMinLength] = createSignal(0);

    // Reads the shared query: a live query is never created in a session
    const posts = () => postsByLength(minLength());
    const matches = () => posts().length;

    return { setMinLength, posts, matches, dispose };
  });
export type Session = ReturnType<typeof createSession>;
```

The procedures below are added to those of the router above. With tRPC over WebSocket, `createContext` runs once per
connection:

```ts
import type { CreateWSSContextFnOptions } from "@trpc/server/adapters/ws";

export function createContext({ res }: CreateWSSContextFnOptions) {
  const session = createSession();
  res.once("close", session.dispose);
  return { session };
}
const t = initTRPC.context<typeof createContext>().create();

export const router = t.router({
  posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
  matches: t.procedure.subscription(live(({ ctx }) => ctx.session.matches)),
  // both follow
  setMinLength: t.procedure.input(z.number()).mutation(({ ctx, input }) => void ctx.session.setMinLength(input)),
});
```

With oRPC over WebSocket, create it as the connection opens, and give it in the context:

```ts
import { RPCHandler } from "@orpc/server/ws";

const base = os.$context<{ session: Session }>();
const router = {
  posts: base.handler(live(({ context }) => context.session.posts)),
  matches: base.handler(live(({ context }) => context.session.matches)),
  setMinLength: base.input(z.number()).handler(({ context, input }) => void context.session.setMinLength(input)),
};

const handler = new RPCHandler(router);
wss.on("connection", (ws) => {
  const session = createSession();
  ws.once("close", session.dispose);
  void handler.upgrade(ws, { context: { session } });
});
```

##### Over SSE, or across reconnections

Over SSE (tRPC `httpSubscriptionLink`, oRPC `@orpc/client/fetch`), every subscription and every mutation is its own
HTTP request: the session cannot live in a connection. Identify the client (a cookie, a token) and
let `createSessions` keep its root:

```ts
import { createSessions } from "@reactivly/core";

const sessions = createSessions(() => createSession(), { ttl: 30_000 });

// tRPC (standalone HTTP adapter; the same function also works for the WebSocket adapter)
export function createContext({ req, res }: CreateHTTPContextOptions) {
  const id = readSessionCookie(req, res);   // your cookie or token logic
  const signal = new AbortController();
  res.once("close", () => signal.abort());
  return { session: sessions.hold(id, signal.signal) };
}
```

A session lives while a request holds it (a subscription, for the whole stream), then `ttl` more. Over WebSocket,
the same registry gives back the session after a reconnection. The [examples](examples) serve both transports with
one cookie session.

### 3. Consume it

Each live procedure emits a `LiveState`:

```ts
type LiveState<T> =
  // nothing ready yet
  | { status: "loading"; value?: undefined; error?: undefined }
  // refreshing: waiting for what the client asked
  | { status: "ready"; value: T; refreshing: boolean; error?: undefined }
  // value: the last good one
  | { status: "error"; error: { message: string }; value?: T };
```

`value` and `error` can be read whatever the status: they are `undefined` when there is none.

In React, `useLive` follows any `live()` procedure. It returns a `LiveClientState`: the `LiveState`, with what only the
client knows, the status `lost` (the subscription itself failed) and [`stale`](#one-connection-for-the-page) (the value
may be out of date):

```tsx
import { useLive } from "@reactivly/core/react";

const posts = useLive(trpc.byLength.subscriptionOptions(min)); // tRPC: LiveClientState<Post[]>, inferred
const posts = useLive(live.byLength, { input: min });          // oRPC: the same
```

With tRPC, `trpc` is its TanStack Query utils (`createTRPCOptionsProxy`). With oRPC, `live` comes from its client, once
for the application:

```ts
import { RPCLink } from "@orpc/client/fetch";
import { createLiveClient } from "@reactivly/core/client";

const client: RouterClient<typeof router> = createORPCClient(new RPCLink({ url }));
export const live = createLiveClient({ connect: () => client }).sources((api) => api);
```

Over a bare `WebSocket`, which does not reconnect by itself, [create the socket in `connect`](#createliveclientoptions--reactivlycoreclient).

The first argument says what to follow, the second how: `input`, `enabled`, `keepPrevious`, `select`. `live` also exists
for tRPC, with [one connection for the page](#one-connection-for-the-page).

When `min` changes, a new subscription replaces the previous one. `keepPrevious` shows the previous value, with
`refreshing: true`, until the new one arrives. An error that comes first replaces it:

```tsx
const posts = useLive(trpc.byLength.subscriptionOptions(min), { keepPrevious: true });
```

Most components only need the value and the error:

```tsx
const { value: posts, error } = useLive(trpc.byLength.subscriptionOptions(min));
if (posts) return <List posts={posts} />; // the last value stays during an error or a cut
return error ? <p>{error.message}</p> : <Spinner />;
```

The status tells the errors apart. `error`: the procedure answered with an error, from what it reads. `lost`: the
subscription itself failed (connection, refusal by a middleware), maybe before any value, and starts again by itself.

`select` takes the part of the value that the component uses. It renders again only when that part changes:

```tsx
const { value: count } = useLive(trpc.byLength.subscriptionOptions(min), { select: (posts) => posts.length });
```

The component does not change when the server starts sending [patches](#large-values-send-patches), and a
subscription that ends starts again. Anywhere else, use your transport's client as usual. See the [examples](examples).

#### One connection for the page

`createLiveClient` follows live procedures over one connection shared by the whole page, with any
transport: it applies the updates, and starts a subscription again when it ends.

```ts
import { createLiveClient, type LiveClientState } from "@reactivly/core/client";

export const feed = createLiveClient({
  connect: () => {
    const socket = createWSClient({ url, connectionParams: async () => ({ token: await token() }) });
    return { socket, api: createTRPCClient<AppRouter>({ links: [wsLink({ client: socket })] }) };
  },
  close: ({ socket }) => socket.close(),
});

const stop = feed.follow(
  ({ api }, on) => api.posts.subscribe(undefined, on),
  (state: LiveClientState<Post[]>) => render(state),
);
feed.restart(); // the account changed
```

tRPC resumes what a network cut interrupted, but not a subscription the server refused or ended:
this does, on the same connection. When the server reads the token as the connection opens, as here,
an expired one is only replaced by a new connection: call `feed.restart()`.

In React, `useLive` follows a procedure on that connection. `feed.sources` gives them all, named as on the
client. They are not called: the input goes in the options.

```tsx
export const live = feed.sources(({ api }) => api); // once, next to `feed`

// tRPC: the input and the value are inferred
const posts = useLive(live.posts.subscribe);
const messages = useLive(live.messages.subscribe, { input: roomId, enabled: open });

// oRPC
const posts = useLive(live.posts);
const messages = useLive(live.messages, { input: roomId, enabled: open });
```

Components that follow the same procedure with the same input share one subscription, without a provider: one that comes
later has the value at once. The value and the input are common to them: do not modify them in place.

After `feed.restart()`, every component is `loading` until its new value: nothing of the previous account stays.

During a cut, the last value stays, with `stale: true`: it may be out of date. The mark goes away with the first value
received since, even the same one, and not as soon as the connection is open again:

```tsx
const posts = useLive(live.posts.subscribe);
if (!posts.value) return posts.error ? <p>{posts.error.message}</p> : <Spinner />;
return (
  <>
    {posts.stale && <p>Reconnecting…</p>}
    <List posts={posts.value} />
  </>
);
```

#### Large values: send patches

With `patch`, a value is sent whole once, then only what changed in it:

```ts
// objects only
settings: t.procedure.subscription(live(({ ctx }) => ctx.session.settings, { patch: true })),
// a list, whose rows have an `id`
posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts, { patch: "id" })),
// lists in an object
room: t.procedure.subscription(live(({ ctx }) => ctx.session.room, { patch: { messages: "id", members: "userId" } })),
```

- **Objects need nothing**: they are compared property by property, at any depth. When `room.owner.online` changes,
  only that is sent.
- **A list needs the property that identifies its rows**, at its place in the value. Rows added, removed, moved, or
  changed inside are then sent one by one. TypeScript only accepts the lists and the properties that exist.
- A list you do not name is sent whole when it changes. That costs bytes, never a wrong value.

In React, `useLive` applies them: nothing to change. Without it, apply each update with `@reactivly/core/client` (any runtime):

```ts
// oRPC + TanStack Query: a streamed query reduces every update
import { applyLiveUpdate } from "@reactivly/core/client";
import { experimental_streamedQuery } from "@tanstack/react-query";

useQuery({
  queryKey: orpc.posts.experimental_liveKey(),
  queryFn: experimental_streamedQuery({
    streamFn: ({ signal }) => client.posts(undefined, { signal }),
    reducer: applyLiveUpdate,
    initialValue: { status: "loading" } as LiveState<Post[]>,
  }),
  staleTime: Infinity,
});
```

Each update must be applied, in order: take them from the subscription's `onData` or the stream,
never from a "latest value" (`useSubscription().data`, `experimental_liveOptions`), which can skip
one between two renders. On 1,000 rows, a change of one row sends about 130 bytes instead
of 245 KB ([bench](bench/README.md#patches)).

To turn on `patch` for a procedure that clients already use, ship the clients first, with the same version of
`@reactivly/core`: an older one ignores some changes without an error, or breaks on the first patch.

##### A list in the rows of a list

`"id"` is short for `{ key: "id" }`. The long form has room for the lists inside each row, in `rows`:

```ts
board: t.procedure.subscription(
  live(({ ctx }) => ctx.session.board, { patch: { columns: { key: "id", rows: { cards: "id" } } } })
),
```

With `{ columns: "id" }`, a change in a card sends all the cards of its column. Worth it when the inner lists are long.

#### A view per subscriber

Each connection can watch its own view of a shared list: filter it in the connection's root, and
serve the view with `patch`.

```ts
// state shared by every client
export const [players, setPlayers] = createSignal<Player[]>([]);

// per connection
export const createSession = (me: string) =>
  createRoot((dispose) => {
    const [hidden, setHidden] = createSignal(new Set<string>());
    const others = createMemo(() => players().filter((p) => p.id !== me && !hidden().has(p.id)));
    return { others, setHidden, dispose };
  });

// procedure
others: t.procedure.subscription(live(({ ctx }) => ctx.session.others, { patch: "id" })),
```

A change of a shared row sends each client a patch of its own view. A change that leaves a view
as it was (a row it filters out) sends that client nothing: with `patch`, a value with the same
content as what the client already has is not sent again, even as a new array.

## API

### `live(fn, options?)` — `@reactivly/core`

A live procedure: pass it to tRPC's `subscription` or oRPC's `handler`. It sends the `LiveState<T>` of a reactive read,
then again each time the read changes.

```ts
counter: t.procedure.subscription(live(counter)),
posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
byLength: t.procedure.input(z.number()).subscription(live(({ input }) => postsByLength(input))),
```

- `fn` gets what the transport calls the procedure with (`{ ctx, input }` in tRPC, `{ context, input }` in oRPC), and returns a value or an accessor: `ctx.session.posts` and `ctx.session.posts()` are the same. It runs again at each change, so it only reads: no side effect.
- It can read anything reactive: an accessor (`counter`), a memo, a live query (`postsByLength(minLength())`), a store or a projection. Stores are read deeply and sent as snapshots, also when a plain array or object holds their rows (`() => store.list.filter((row) => row.open)`).
- The subscription ends with the client's: everything created for it is disposed and in-flight async work is cancelled.
- `options.formatError`: turns a thrown error into what the client receives. By default, the client only gets `"Internal error"` ([errors](#errors)).
- `options.patch`: sends `LiveUpdate<T>`s: a whole `LiveState<T>` first, then patches (below). `true` for a value without a list to follow; the name of the key (a string or a number, unique in the list) for a list; an object with the shape of the value for the lists it holds; `{ key, rows }` for lists inside the rows of a list. Without `patch`, whole states only.

A slow consumer only receives the latest state: intermediate states are dropped, never queued. This holds when the
transport waits for its client: tRPC over SSE does. **Over WebSocket, neither tRPC nor oRPC waits**: every state is
sent, and what a stuck client does not read piles up in the server's memory. Cut it with
[`dropSlowClients`](#dropslowclientsclients-options--reactivlycore).

Identical consecutive states are not sent twice. An error keeps the stream open: it recovers on the next change of a
dependency.

#### Around a subscription: `liveStream(fn, options?)`

`live(fn)` serves `liveStream`, an `AsyncGenerator` of the same states. Use it to do something before or after the
subscription, or outside of a procedure. It takes the options of `live`, and `signal`: do not forget it, or the
subscription may outlive its client.

```ts
messages: t.procedure.subscription(async function* ({ ctx, signal }) {
  const room = await join(ctx.user);
  try {
    yield* liveStream(() => room.messages(), { signal });
  } finally {
    room.leave();
  }
}),
```

#### Patches (`patch`)

What goes on the wire. `useLive`, `createLiveClient` and `applyLiveUpdate` read it for you.

```ts
type LiveUpdate<T> =
  | LiveState<T>
  | { status: "patch"; patch: LivePatch; refreshing: boolean };

type LivePatch = LiveObjectPatch | LiveListPatch;       // a tree, in the shape of the value

interface LiveObjectPatch {
  set?: Record<string, unknown>;                        // properties to set, each with its whole new value
  unset?: string[];                                     // properties to delete
  in?: Record<string, LivePatch>;                       // properties that changed inside
}

interface LiveListPatch {
  key: string;                                          // the property holding each row's key
  removed?: (string | number)[];                        // keys of the rows that are gone
  updated?: unknown[];                                  // rows to replace (found by key)
  in?: [key: string | number, patch: LivePatch][];      // rows that changed inside
  added?: [index: number, row: unknown][];              // new rows, with their index in the new list, ascending
  order?: (string | number)[];                          // only when kept rows moved: the keys of the whole list
}
```

- A patch applies to the last value the client received (from a `ready` state, or the value kept by an `error`). It is computed against what was actually sent to this subscriber, so states skipped for a slow consumer do not matter.
- Sent whole instead: the first value of every subscription (so a reconnection, or a new subscriber, starts from a full value), and any object or list, at its place in the patch, whose patch would carry as many values as itself. Loading and error states are sent as they are.
- A list whose rows do not all have a unique string or number under the key you gave is sent whole when it changes, with a warning in the console (once, not in production).
- Values are compared by content (plain objects, arrays, dates), against a copy of what was sent: an object mutated in place is still seen as changed. It works the same for a `createProjection` and for rows read again from a database (a live query). Cost: about 1 to 2 ms per update of 1,000 rows (copy and comparison).
- A value with the same content as what the client has is not sent again (a new array from a filter, a query re-run with the same rows). An empty patch, `{}`, is sent only when `refreshing` changes, or to leave an error state.
- A property set to `undefined` counts as deleted, as in JSON. A text that changed is sent whole.
- Plain JSON: works over tRPC and oRPC, WebSocket and SSE.

### `applyLiveUpdate(prev, update)`, `applyPatch(value, patch)`, `liveStates(updates)` — `@reactivly/core/client`

The client side of patches, for any runtime and transport, with no dependency (not even Solid).

- `applyLiveUpdate(prev, update)`: the next `LiveState`, a reducer for `LiveUpdate`s. Never mutates `prev`; what did not change keeps its reference, at any depth, so `memo` works. Throws on a patch without a value to apply it to (a protocol error).
- `liveStates(updates)`: turns an `AsyncIterable` of updates (an oRPC stream) into an async generator of `LiveState`s.
- `applyPatch(value, patch)`: applies one `LivePatch` to an object or a list.
- The protocol types (`LiveState`, `LiveUpdate`, `LivePatch`…) are exported too.

### `createLiveClient(options)` — `@reactivly/core/client`

- `connect(lost)`: opens the connection shared by every subscription, when the first one starts. What it returns is given to each of them. Call `lost()` when the connection is gone, for a transport that does not reconnect by itself (a bare `WebSocket` with oRPC); tRPC's WebSocket client reconnects.
- `close(connection)`: called `idle` ms (default 5000) after the last subscription stops, and by `restart()` and `close()`.
- `retry: { minDelay, maxDelay, when }`: a subscription that ends starts again after 1 s, then twice longer each time up to 30 s, with jitter. `when(error)` returning `false` gives up, until `restart()`.

The client:

- `follow(start, onState)` returns the function that stops it. `start(connection, on)` starts one subscription: `api.posts.subscribe(input, on)` with tRPC, or a stream with oRPC, `api.posts(input, { signal: on.signal })`. Annotate the state (`(state: LiveClientState<Post[]>) => …`): the compiler checks it against the procedure. A `LiveClientState` is a `LiveState` with `stale` and the status `lost`.
- `onState` gets whole states, patches applied. A state with the same content as the previous one is not given again, and an unchanged value keeps its reference. A subscription that fails gives a `lost` state with the last value and the `error`, then `ready` once it is back, even if the value is the same. It starts again, unless `when` gave up. The status `error` is only for an error of what the procedure reads.
- `sources(api)`: every live procedure, for `useLive` or `createLiveStore`, on this connection. `api(connection)` returns the client. A procedure has the same name as on the client, routers included, and is not called: `useLive(live.posts.subscribe, { input })` with tRPC, `useLive(live.posts, { input })` with oRPC. The input and the value are inferred, and what is not `live()` is left out. Call `sources` once, outside of components: each call makes other subscriptions.
- `source(name, procedure, input?)`: the same for one procedure: a source for `useLive` or `createLiveStore`, on this connection. `procedure(connection)` returns the function to call, `api.posts.subscribe` with tRPC, `api.posts` with oRPC: the input and the value are inferred. `name` identifies the procedure in this client: give each its own.
- `restart()`: a new connection for everything, e.g. for another account. Values are forgotten (`loading`), late answers to the previous subscriptions are ignored.
- `close()`: stops everything.

`stale: true` is on a state, `ready`, `error` or `lost`, whose value was received before the subscription was interrupted. Only the client sets it:

- A cut that tRPC repairs by itself (WebSocket or SSE): the last state again, with `stale`. Told once, however many attempts it takes.
- `lost()`, or a subscription that fails: the `lost` state, with `stale` if it keeps a value. A subscription the server completes: the last state, with `stale`, until it has started again.
- It goes away with the first value received since. An error read by the procedure that comes without a value keeps the old one, still `stale`.
- Never before the first value (`loading`), nor after `restart()` (`loading` too).

tRPC tells a cut through `on.onConnectionStateChange`: pass `on` whole, or `{ ...on, onData }`. Without it, everything else works, but such a cut is not shown. A network that goes silent without closing the socket is only seen with the `keepAlive` option of `createWSClient`.

```ts
// oRPC, with a bare WebSocket
createLiveClient({
  connect: (lost) => {
    const socket = new WebSocket(url);
    socket.addEventListener("close", lost);
    return { socket, api: createORPCClient<RouterClient<typeof router>>(new RPCLink({ websocket: socket })) };
  },
  close: ({ socket }) => socket.close(),
});
```

### `createLiveStore(source, options?)` — `@reactivly/core/client`

One live subscription as a store, for a UI framework without a binding here: `get()` returns the `LiveState`,
`subscribe(listener)` calls `listener` after each change and returns the function that stops it. The server is only
subscribed to while there is a listener. `source`, `input` and `retry` are those of `useLive`. With the source of a client, the
subscription is shared with the other stores and components that follow the same one, and `restart()` also forgets the value kept while nobody listened.

### `useLive(source, options?)` — `@reactivly/core/react`

The state of a `live()` procedure, patches applied, with [`stale: true`](#createliveclientoptions--reactivlycoreclient) while it is interrupted. Needs `react` 18 or 19.

- `source`: a procedure of `client.sources(…)`, with a [`createLiveClient`](#createliveclientoptions--reactivlycoreclient): `live.posts.subscribe` with tRPC, `live.posts` with oRPC, not called. Or `trpc.posts.subscriptionOptions(input)` as it is, or `{ queryKey, subscribe }` for anything else. `subscribe({ signal, onData, onError, onComplete })` returns `{ unsubscribe }` or a stream; write the type of its parameter, or the value is `unknown`. The callbacks given to `subscriptionOptions` are not called.
- `options.input`: the input of a procedure of `client.sources(…)`. Another content is another subscription. The others hold theirs.
- `queryKey` must hold the input: another key is another subscription, and `loading` again at once.
- `options.enabled`: `false` subscribes to nothing: `loading`. So do tRPC's `skipToken`, and a source with `enabled: false`.
- `options.keepPrevious`: when the key changes, keeps the previous value with `refreshing: true` until the first new one, or an error.
- `options.retry: { minDelay, maxDelay, when }`: as for `createLiveClient`, whose sources use its own. Meanwhile, the state is `lost`, with the last value.
- `options.select(value)`: the part of the value to return as `value`. The component renders again when its content changes (compared as plain objects, lists and dates), or the rest of the state (`status`, `refreshing`, `stale`, `error`). It can be written in the component. It must be pure, and is not called without a value.
- With a `createLiveClient`, components that follow the same procedure with the same input share one subscription, stopped with the last of them. Otherwise each component has its own, even with the same key: the key does not tell which client it comes from.
- It uses the connection of your client, and only takes `live()` procedures: keep `useSubscription` for the others.

### `useLiveState()` — `@reactivly/core/react`

What `useLive` does with patches, for a subscription you start yourself.


`const [state, onData] = useLiveState<T>()`: `state` is the `LiveState<T>` (or `undefined` before the first update),
`onData` applies one update; pass it as the subscription's `onData`. Updates are applied in order with `useReducer`,
even when React renders several at once. Needs `react` 18 or 19.

### `createLiveQuery(fn, options?)` — `@reactivly/core`

A query shared by every reader, declared **at module level** and read like a signal:
`postsByLength(5)` returns the latest value of the query for `5`.

- `fn(...args)`: an async function. Reads before its first `await` are tracked (tables, signals), as in an async memo.
- **One query per value of the arguments**, shared by all its readers: 10,000 clients over 20 filter values make 20 queries per write. Arguments are compared by content: numbers, strings, booleans, `null`, arrays, plain objects.
- **A run is never dropped for a newer one.** It publishes its result, then the changes that arrived meanwhile make one more run. Readers always get values, at the pace the database allows, with at most one run in flight per query: no debounce to tune.
- A query runs while someone reads it, and is released after its last reader leaves.
- It can read a file (`watchFile`), an async memo or another live query: it waits for their first value. An `async` function is then called twice, the first time up to that read.
- A run with the same content as the previous one changes nothing for the readers: they keep the previous objects.
- **Do not change a result in place**: all its readers share it, and the next run is compared with it. If you change a row in the result, then return new objects with that same change, the run looks like it changed nothing and clients keep the old row. Change the source, or a copy.
- When a source is down, readers get the error with their last value, then a fresh one once it is back. With `retry`, they keep the last value meanwhile.
- `live` sends one message per update. `refreshing` is only `true` while a client waits for a query it just moved to (new arguments not loaded yet), with its previous value.
- `options.retry`: runs a failed query again while someone reads it (below). Without it, readers get the error, and the query waits for the next change.
- `options.onError(error)`: called once for each failed run, whatever the number of readers, to log ([errors](#errors)).
- Calling it inside a root (a session) throws: a query declared per session would not be shared. Pass what depends on the client as arguments.

```ts
const ranking = createLiveQuery(readRanking, {
  retry: { when: (error) => !(error instanceof Refused) }, // or `true`
});
```

With `retry`, readers keep the last value (or stay `loading`) while the query is tried again: after `minDelay` (250 ms),
then twice longer each time up to `maxDelay` (10 s), with jitter. A change of what the query read runs it at once.
`when(error)` tells a passing failure from a final refusal: `false` gives the error to the readers, without retrying.
To log errors, use `onError`, which also sees the retried ones. `attempts: 5` also gives readers the error after 5 failures in a row, for an
outage that lasts; the attempts go on.

For a result that changes without a notification (time passing, another service), read a signal that a timer sets:

```ts
const [tick, setTick] = createSignal(0);
setInterval(() => setTick((n) => n + 1), 30_000).unref();

const online = createLiveQuery(async () => {
  tick(); // before the first await: the query runs again every 30 s, while someone reads it
  return readOnlineUsers();
});
```

The ESLint plugin catches a query declared in a session when you write it:

```js
// eslint.config.js
import reactivly from "@reactivly/core/eslint";
export default [reactivly.configs.recommended];
```

| Rule | In `recommended` | Reports |
|---|---|---|
| `reactivly/live-query-at-module-level` | error | `createLiveQuery` called inside a function |
| `reactivly/no-read-after-await` | warning | a signal read after an `await` in a live query, an async memo or a projection: its changes do not re-run it |

`no-read-after-await` knows the accessors declared in the file (`createSignal`, `createMemo`, `createLiveQuery`,
`watchFile`, `listener.table()`, `listener.channel()`) and any name ending with `$`. Name the others, imported from
another file, with `["warn", { accessors: ["counter"] }]`. Both rules also know the `createLiveQuery` of
[`createReactivly`](#createreactivlyoptions--reactivlycore), by its name, whatever file exports it. For memos, the `solid/reactivity` rule of
`eslint-plugin-solid` makes the same check; it does not know live queries.

### `createLiveTask(source, action, options?)` — `@reactivly/core`

Runs an async action on the server at each change, without a client: empty an outbox, update an index, clear a cache.

```ts
const outbox = createLiveTask(
  listener.table(emails),                     // the source: changes at each NOTIFY
  async ({ signal }) => {                     // the action: gets `{ value, signal }`
    while (await sendNext(signal));
  },
  { retry: true, onError: (error) => logger.error(error) },
);

/** Sends one email. The row is locked meanwhile: another server takes the next one. */
const sendNext = (signal: AbortSignal) =>
  db.transaction(async (tx) => {
    const [email] = await tx.select().from(emails).where(isNull(emails.sentAt)).limit(1).for("update", { skipLocked: true });
    if (!email || signal.aborted) return false;
    await send(email);
    await tx.update(emails).set({ sentAt: new Date() }).where(eq(emails.id, email.id));
    return true;
  });

// when the server stops: the tasks first, then what they listen to
await outbox.stop();
await listener.close();
```

- **Each server runs its own task.** With several, the database shares the work: `FOR UPDATE SKIP LOCKED`, as above. Without it, each email is sent once per server.
- **An email can be sent twice**: when the server stops between `send` and the commit, or the commit fails. If your provider takes an idempotency key, give it the id of the row.
- A server that dies while it sends leaves its row to the others, but nothing tells them. If the next write may be long to come, also run the task on a timer: `createLiveTask(() => (tick(), listener.table(emails)()), …)`, with the [`tick` signal](#createlivequeryfn-options--reactivlycore) set every minute.
- `source` is a reactive read: a signal, `listener.table()`, `listener.channel()`, `() => due()` for a live query. It is followed, and may be read more than once. What the action reads is not followed.
- The action gets one object: `value`, the latest value of the source, and `signal`, aborted by `stop()`.
- The action can return `{ again: ms }`, to [run again at a known time](#work-due-at-a-known-time).
- The action runs as soon as the source has a value, then at each change of what it reads, even if the value is the same. It can also run when nothing changed (the listener is ready, or has reconnected: something may have been missed). So it must look for the work in the data, and bear having none. For fewer runs, give a live query, which does not change when its result is the same, or a `createMemo`.
- **One run at a time**, never dropped for a newer one. The changes that arrive during a run make one more, with the latest value.
- While the source is down or has no value yet, no run starts, retries included. It runs again when the source is back.
- `retry: { minDelay, maxDelay, when }`: as for `createLiveQuery`, with the latest value of the source. `when(error)` returning `false` is a final refusal: the task waits for the next change, as without `retry`. There is no `attempts`, since no reader waits for the error. A row that always fails is retried forever: count its failures in the database, and leave it out.
- `onError(error)`: called for each failed run, retried or not, and when the source fails. Without it, they go to the console.
- `stop()` aborts `signal`, cancels the waiting retry or `again`, and resolves once the current run is over. Do not await it in the action itself. In a `createRoot`, the task also stops with the root. Closing the listener does not stop the task: a run planned with `again` would still take place.

#### Work due at a known time

A notification tells what is written, not what becomes due: an email to send again in 2 minutes, a reminder for tomorrow.
The action returns when to run next:

```ts
createLiveTask(listener.table(emails), async ({ signal }) => {
  while (await sendNextDue(signal));
  const next = await nextDueAt();             // the earliest date to come, or null
  return { again: next && next.getTime() - Date.now() };
});
```

- One more run, `again` ms after the end of this one. If the source changes first, the task runs at once instead, and that run decides anew.
- `null`, `undefined` or `Infinity`: nothing is planned, the task waits for the source. So does a number returned alone: it may be a count of rows.
- **At least 1 s**: less is 1 s, even 0 or a date in the past, so that an action that is wrong about what is due does not run in a loop. No maximum. Anything else than a number goes to `onError`, and plans nothing.
- A run that fails returns nothing: with `retry` it is tried again, without it the task waits for the source. So does a source that is down: the task runs as soon as it is back.
- The delay is kept in memory: the date belongs in the database. The first run, when the server starts, finds it again.
- **Not for polling.** Return the time of something known, and nothing when nothing is due: the task then costs nothing. To notice what is written, use the source.

### `createReactivly(options?)` — `@reactivly/core`

Default settings of an application: `live`, `liveStream`, `createLiveQuery` and `createLiveTask`, with options given
once. Useful from several queries on, when they repeat the same options; not needed to start.

```ts
// reactivly.ts
import { createReactivly } from "@reactivly/core";

export const { live, liveStream, createLiveQuery, createLiveTask } = createReactivly({
  query: {
    retry: { minDelay: 1000, maxDelay: 15_000, attempts: 10, when: (error) => !isRefusal(error) },
    onError: (error) => logger.error(error),
  },
  task: { onError: (error) => logger.error(error) },
  live: { formatError: (error) => ({ message: isRefusal(error) ? error.message : "Server error" }) },
});

// elsewhere: the same signatures, options included
import { createLiveQuery, live } from "./reactivly";

const posts = createLiveQuery((min: number) => readPosts(min));
const slow = createLiveQuery(readRanking, { retry: { attempts: 3 } }); // the rest of `retry` is kept
```

- `query` is for `createLiveQuery`, `task` for `createLiveTask`, `live` for `live` and `liveStream`. The `retry` of queries does not turn on that of tasks.
- An option given to a function wins over its default. `onError` and `formatError` replace it: only one is called. `undefined` keeps the default.
- `retry`: an object completes the default field by field, `true` turns it on (or that of the library, without one), `false` turns it off.
- Not a global setting: two calls are independent, and the functions imported from `@reactivly/core` keep their own behaviour. Import them from your file instead.

### `liveStats()` — `@reactivly/core`

What the process is doing, for a health route or a metrics timer. Reading it costs nothing.

```ts
liveStats();       // { subscriptions: 812, queries: 34, runs: 51230, errors: 3, retries: 3, tasks: 1, taskRuns: 87, … }
listener.stats();  // { channels: 12, reconnects: 1 }
```

- `subscriptions`: `live()` streams open now. `queries`: live queries read now, one per value of the arguments.
- `runs`, `errors`, `retries`: runs of live queries since the start, those that failed, and those made by `retry`.
- `tasks`, `taskRuns`, `taskErrors`, `taskRetries`: the same for the tasks of `createLiveTask`, counted apart.
- `listener.stats()` (Postgres, MySQL, SQLite): tables and channels observed now, and how many times the source came back after a failure.

### `dropSlowClients(clients, options?)` — `@reactivly/core`

Closes the WebSocket connections whose client does not read what it is sent. The client reconnects, and starts from a
fresh whole state. Returns a function that stops the checks.

```ts
const wss = new WebSocketServer({ server });
dropSlowClients(wss.clients); // any iterable of { bufferedAmount, terminate() }, read at each check
```

- `max`: bytes a client may leave waiting (default 512 KB).
- `grace`: how long it may stay above `max` without its queue going down, in ms (default 5000). On a slow network a first list larger than `max` takes time: raise `grace` if yours are several MB.
- `interval`: time between two checks, in ms (default 1000).

### `createSessions(create, options?)` — `@reactivly/core`

A registry of sessions keyed by an id, for clients that make several requests or reconnect.
`create(id)` returns anything with a `dispose()`, typically a `createRoot` result.

- `hold(id, signal)`: the session for `id`, created on first use, kept alive until `signal` aborts.
- `get(id)`: the session, without holding it (starts or resets its idle delay).
- `delete(id)`: disposes it now (e.g. on logout); `clear()`: disposes all; `size`.
- `options.ttl`: how long a session nobody holds stays alive, in ms (default 60 000).

### `createPgListener(config)` — `@reactivly/core/pg`

One dedicated connection, shared by every channel. A channel is `LISTEN`ed only while something reads it.

```ts
const listener = createPgListener({ connectionString });  // or { client: () => new pg.Client(…) } (not a pooled one)
const items$ = listener.table(items);   // Accessor<typeof items>: a Drizzle table, or a name
const raw$ = listener.channel("jobs");  // Accessor<number>: goes up at each notification on any channel
await listener.close();
```

The number of `channel()` also goes up once the channel is observed, at first and after a reconnection, for what was sent
before. A change means "read your data again", not that a notification arrived.

The table needs a trigger to tell what is written. `notifyTriggerSql(table)` returns its SQL: run it once per table, in a
migration. It serves every query, whatever columns they follow, and stays the same when columns are added or renamed.
`channelFor(table)` gives the channel name, `<table>_changes`. A table of a schema is `"chat.messages"`, or a
Drizzle table of `pgSchema("chat")`: its channel is `chat.<table>_changes`. Give the schema both in the migration and in
`listener.table()`, or in neither: `"chat.messages"` and `"messages"` are two channels, and the writes would be missed
without an error.

#### Only the rows of one user, or one room

With `listener.table(messages)`, a message sent to one user re-runs the query of every user. Name a column, and only
the readers of the values touched re-run. The trigger is the same, so this needs no migration:

```ts
const inbox = createLiveQuery(async (user: string) => {
  const table = listener.table(messages, { by: messages.ownerId, value: user })(); // or by: "owner_id"
  return db.select().from(table).where(eq(table.ownerId, user));
});
```

- **You choose the column**, and it must cover what the query reads: a query joining another table also reads that table (`listener.table(users)()`). Nothing is deduced from the query. With a column name that does not exist, the query is not re-run.
- An update that changes the column re-runs the readers of the old value and of the new one. `TRUNCATE` re-runs those of every value. A row whose column is `NULL` re-runs nobody.
- A statement that writes more than 100 rows, or too many values for a notification (8,000 bytes), re-runs every reader of the table. So does a reader of a value longer than 200 characters, or of an array, a composite or JSON (a value starting with `{`, `[`, `(` or `"`), at each write. When in doubt, a query runs once too often, never too rarely.
- `value` is compared as text with what PostgreSQL writes: a `uuid` in lower case, `"1.50"` for a `numeric(10, 2)`, `"10.0.0.1"` without `/32` for an `inet`. Do not follow a `timestamptz`: its text depends on the time zone of the connection that writes.
- Every server receives a notification for each write to the tables it reads, and sorts them in memory.
- The trigger costs about 0.1 ms per statement writing one row, 1 ms for 50 rows, and next to nothing beyond 100 rows (measured on a table of 8 columns).
- The notification holds a short hash of each value, not the value. PostgreSQL has no permission on channels: any role connected to the database can listen, and check whether a value it guesses was written.

Whether a user may read these rows is yours to check, in the procedure: take `user` from the session, not from the input.

Notifications are grouped: the first one opens a `batch` window (default 10 ms) and each channel notified during it
re-runs its readers once, at the end. A statement touching many rows, or a burst of writes, re-runs readers once.
The window does not move, so a steady stream still refreshes every `batch` ms. `batch: 0` re-runs on every notification.

When the connection is lost (database restart, network, idle timeout), readers get the error with their last value,
and the listener reconnects while something is read: it `LISTEN`s again, then re-runs every reader, since the
notifications sent meanwhile are lost. Attempts wait 250 ms, then twice longer each time up to 10 s, with jitter;
`reconnect: { minDelay, maxDelay }` changes the delays, `reconnect: false` gives up at the first loss. A `client`
given as an instance cannot reconnect (a `pg.Client` connects once): give a function that creates one.

A connection can also die without a word (network cut, firewall dropping idle connections), which looks like a
database without writes. While something is read, the listener sends a `SELECT 1` every 30 s: without an answer in
10 s, the connection is lost and replaced as above, so a dead one is noticed within about 40 s.
`heartbeat: { interval, timeout }` changes these, `heartbeat: false` turns the check off.

#### With Kysely

Give the name of the table: the accessor returns it, typed, for `selectFrom`. SQLite and MySQL listeners take a name too.

```ts
await pool.query(notifyTriggerSql("messages")); // once, in a migration

const inbox = createLiveQuery(async (user: string) => {
  const table = listener.table("messages", { by: "owner_id", value: user })();
  return db.selectFrom(table).selectAll().where("owner_id", "=", user).execute();
});
```

- A table of a PostgreSQL schema has the same name on both sides: `"chat.messages"`.
- With the `CamelCasePlugin`, Reactivly takes the names of the database: `listener.table("user_notes", { by: "owner_id", … })`, then `db.selectFrom("userNotes")`.
- The name given to `by` is not checked: with a wrong one, the query is not re-run.

### `watchFile(path, options?)` — `@reactivly/core/fs`

The content of a file, as a lazy accessor. The file is watched while something reads it; editors that save by
replacing the file are followed. Options: `encoding` (default `"utf8"`), `debounce` (default 20 ms). A file that
cannot be read (deleted, replaced, permissions) gives readers the error with the last content; it is read and
watched again until it comes back (`reconnect`, as for `createPgListener`).

### `createSqliteListener(config)` — `@reactivly/core/sqlite`

SQLite tables as lazy accessors, like `createPgListener`. No driver is imposed: give it a query function on a
connection **dedicated to the listener** (SQLite only reports to a connection the commits of other connections).

```ts
import { DatabaseSync } from "node:sqlite"; // or better-sqlite3, libsql…
import { createSqliteListener, changesTriggerSql } from "@reactivly/core/sqlite";

db.exec(changesTriggerSql(items));            // once, in a migration ("triggers" mode only)

const watcher = new DatabaseSync("app.db");   // the listener's own connection
const listener = createSqliteListener({ path: "app.db", query: (sql) => watcher.prepare(sql).all() });
const items$ = listener.table(items);         // re-runs its readers after each commit that changed items
```

A commit is noticed through `PRAGMA data_version` (a few µs), checked when the database files change and every
`interval` ms (default 1000) in case a file event is missed. Bursts of commits are grouped (`debounce`, default 10 ms).
Nothing is watched while no table is read. Two modes:

| `mode` | Detection | Cost |
|---|---|---|
| `"triggers"` (default) | Per table: only the changed tables re-run their readers. Needs `changesTriggerSql(table)` once per table. | SQLite triggers run per row: invisible for application writes, but bulk writes on the table cost about 2–3×, and `DELETE` without `WHERE` loses its fast path. |
| `"data_version"` | Any commit re-runs the readers of every watched table. No trigger, no schema change. | None on writes; more re-reads. |

Writes from any connection or process are seen, in both modes. A failed check (database locked, file replaced)
gives readers the error with their last value; the checks go on, and the first one that succeeds re-runs every reader.

### `createMysqlListener(config)` — `@reactivly/core/mysql`

MySQL tables as lazy accessors, like `createPgListener`. Two modes:

```ts
import { createMysqlListener, changesTriggerSql } from "@reactivly/core/mysql";

// "binlog" (default): reads the binary log like a replica. Needs @vlasky/zongji.
const listener = createMysqlListener({
  connection: { host, port, user, password },   // REPLICATION SLAVE, REPLICATION CLIENT, SELECT
  database: "app",
});

// "triggers": triggers count the changes, the listener polls the counters. No binlog access needed.
for (const sql of changesTriggerSql(items)) await pool.query(sql); // once per table, in a migration
const listener = createMysqlListener({
  mode: "triggers",
  query: async (sql) => (await pool.query(sql))[0] as unknown[],   // mysql2/promise, autocommit
});

const items$ = listener.table(items); // re-runs its readers after each commit that changed items
```

| `mode` | Detection | Cost |
|---|---|---|
| `"binlog"` (default) | Each commit, within milliseconds, per table; also `TRUNCATE` and other DDL. Rolled-back transactions are never seen. | None on writes. One replication connection while something is read; the server sends it every row change, and only the tables being read are decoded. Needs `binlog_format=ROW` (the default since MySQL 5.7) and a `serverId` unique among the server's replicas (random by default). |
| `"triggers"` | Per table, every `interval` ms (default 500). Commits only. | Triggers run per row and bump one of 16 counter rows per table, picked by connection: concurrent writers do not queue behind a single counter. `TRUNCATE` fires no trigger. |

Changes are grouped: the readers of a table re-run at most once per `batch` window (default 10 ms). Nothing is
watched while no table is read. Tested against MySQL 8.4; zongji also supports 5.7, 8.0 and MariaDB.

Failures give readers the error with their last value, then recover by themselves. In `"binlog"` mode, a lost stream
is reopened while something is read (`reconnect`, as for `createPgListener`), then every reader re-runs. In
`"triggers"` mode the polling goes on, and the first read that succeeds re-runs every reader.

A connection that died without a word is noticed too (`heartbeat`, as for `createPgListener`). In `"binlog"` mode, the
server sends a sign of life every 30 s when it has nothing else to send, and a stream silent for about 40 s is replaced.
In `"triggers"` mode, a `query` without an answer in 10 s is an error, and the next ones go on, spaced out: it cannot be
cancelled from here, and may still hold a connection of your pool. To free it, give up in your `query` and destroy the
connection (the `timeout` of mysql2 alone does not give it back to the pool). `getConnection()` also waits, without a
limit, when every connection is taken: give the listener a small pool of its own, or set `queueLimit`.

```ts
query: async (sql) => {
  const conn = await pool.getConnection();
  try {
    const [rows] = await conn.query({ sql, timeout: 5_000 });
    conn.release();
    return rows as unknown[];
  } catch (err) {
    conn.destroy();
    throw err;
  }
},
```

## Patterns

Everything else is plain Solid:

| Need | Pattern |
|---|---|
| Global state | `createSignal` / `createStore` at module level |
| Clients that stop reading, over WebSocket | `dropSlowClients(wss.clients)` |
| Query a database | `createLiveQuery(async (...args) => …)` at module level, read with the client's arguments |
| A result that changes with time | A signal set by a timer ([`createLiveQuery`](#createlivequeryfn-options--reactivlycore)) |
| A database that fails now and then | `createLiveQuery(fn, { retry: true })` |
| The same options for every query or procedure | [`createReactivly({ query, task, live })`](#createreactivlyoptions--reactivlycore) |
| Do something at each change, without a client | [`createLiveTask(source, action)`](#createlivetasksource-action-options--reactivlycore) |
| Global derived value shared by all clients | `createMemo(fn, { lazy: true })` — computed on first reader, disposed after the last |
| Per-connection state | `createRoot((dispose) => ({ …, dispose }))`, `dispose()` when the connection closes |
| Per-client state over SSE, or across reconnections | `createSessions(create)`, then `sessions.hold(id, signal)` per request |
| Async derived value, not from a database | `createMemo(async () => …)` |
| Chain async steps | One async step per memo; read upstream memos synchronously (a pending value suspends the reader) |
| Cancel superseded work | `const ctrl = new AbortController(); onCleanup(() => ctrl.abort());` |
| Debounce | Not needed with `createLiveQuery`. To slow a query on purpose, `await setTimeout(ms)` at its start: changes meanwhile are merged into the next run |
| Large list, few rows change at a time | `live(fn, { patch: "id" })`, applied by `useLive` or `@reactivly/core/client` |
| Large object, or lists in an object | `live(fn, { patch: true })`, `live(fn, { patch: { messages: "id" } })` |
| Each client sees its own part of a shared list | Filter it in the connection's root (`createMemo`), serve it with `patch`: only the views that change are sent |
| Read a value right after writing it | What the setter returns, or `flush(() => setX(…))` ([below](#reading-a-value-right-after-writing-it)) |
| Manual invalidation | `refresh(posts)` in a mutation |
| Read an async value once | `await resolve(() => itemCount())` |

### Errors

The message of an error can hold what a client must not see: SQL, a host name, a path. So by default, clients get
`{ status: "error", error: { message: "Internal error" } }`, and the error goes to the console of the server, once,
however many clients follow the query.

Log with `onError`, and show the errors meant for users with `formatError`:

```ts
class Refused extends Error {} // its message is for the user

const inbox = createLiveQuery(readInbox, {
  retry: { when: (error) => !(error instanceof Refused) },
  onError: (error) => error instanceof Refused || logger.error(error), // once per failed run, retried or not
});

const formatError = (error: unknown) => ({ message: error instanceof Refused ? error.message : "Try again later" });
// in the router
inbox: t.procedure.subscription(live(({ ctx }) => inbox(ctx.user), { formatError })),
```

An error given to `onError`, or a procedure with a `formatError`, writes nothing to the console. The `errorFormatter`
of tRPC does not see these errors: they are sent as data, and the subscription stays open.

### Reading a value right after writing it

Solid groups writes: they apply together, a microtask later. Until then, a read gives the previous value.

```ts
const [round, setRound] = createSignal(1);
setRound(2);
round();                              // 1: not applied yet
```

Three ways, all from Solid:

```ts
const next = setRound((n) => n + 1);  // the setter returns the new value, and the updater
                                      // starts from the last write: enough most of the time
import { flush } from "@solidjs/signals";
flush(() => setRound(5));             // applies now: signals, stores and memos are up to date after it
round();                              // 5
```

Use `flush(() => …)` in a mutation or a socket handler, around all its writes at once: subscribers get one update.
Inside an effect it does not help, since a flush is already going on: use the value the setter returned.

### Two rules from Solid

1. **Reads after an `await` are not tracked.** Read your signals at the top of an async compute, before the first `await`; it then re-runs when they change. This is how every synchronous-tracking signal library works. The ESLint rule `reactivly/no-read-after-await` reports them.
2. **Do not throw from the effect phase of your own `createEffect`.** Without an error boundary, Solid halts the whole reactive system, and on a server that means every client. `live` does not expose you to this; your own effects should catch their errors.

## Testing your live queries

`@reactivly/core/testing` replaces the database: a source triggered by hand, and a way to wait for the next value.
It works with any test runner.

```ts
import { createTestSource, watchLive } from "@reactivly/core/testing";

const source = createTestSource();             // in place of createPgListener(…), or of MySQL and SQLite
const posts = watchLive(() => postsByLength(5));
expect(await posts.next()).toEqual([]);

rows.push({ id: 1, name: "a long name" });     // your fake data
source.change(items);                          // what reads the table runs again
expect(await posts.next()).toHaveLength(1);    // rejects after 1 s without a new value
await posts.stop();
```

- `source`: `table()` and `channel()` as a listener has them, then `change(table)`, `change(table, { by, value })`, `notify(channel)`, `fail(error)` and `recover()`.
- `watchLive(read, { timeout })` takes a reactive read, or the stream of a procedure (`await caller.posts()` with a tRPC caller, patches applied). `next(match?)` gives each value once, in order; `nextState(match?)` does the same for loading and error states; `states` holds them all.
- A stream waiting for its next value stops with its own signal: give one to your caller (`createCaller(ctx, { signal })`).

To test the triggers themselves, use a real database: [`embedded-postgres`](https://www.npmjs.com/package/embedded-postgres) starts one without Docker.

## Under load

[bench/](bench/README.md) measures the database → server part with up to 10,000 subscriptions. In short:
with `createLiveQuery`, a write costs one query per distinct value of the arguments, whatever the number
of clients, and every client keeps getting values under load. Async memos do not hold that load: Solid 2
holds async memos invalidated together until all of them settle, at a cost that grows faster than their
number, and from about 1,000 per-client memos nothing is delivered while writes go on. Memory: about
7–25 KB of heap per subscription.

## Package layout

One package, split into sub-paths. You only load what you import:

| Import | Needs |
|---|---|
| `@reactivly/core` | `@solidjs/signals` |
| `@reactivly/core/pg` | `pg` |
| `@reactivly/core/fs` | — |
| `@reactivly/core/sqlite` | — (you pass a query function) |
| `@reactivly/core/mysql` | `@vlasky/zongji` in binlog mode; nothing in triggers mode (you pass a query function) |
| `@reactivly/core/eslint` | — (an ESLint plugin, imports nothing) |
| `@reactivly/core/client` | — (browser or any runtime: no Node, no Solid) |
| `@reactivly/core/react` | `react` |
| `@reactivly/core/testing` | `@solidjs/signals` (for your tests only) |

`pg`, `@vlasky/zongji` and `react` are optional peer dependencies; zongji is only loaded when a binlog listener starts. The entry `@reactivly/core` never imports a sub-path, and sub-paths never import each other, except `react` and `testing`, which build on `client`. The client sub-paths only import types from the core: nothing of Node or Solid reaches the browser.

## Examples

[`examples/`](examples) serves the same Solid state over tRPC and oRPC, each over WebSocket and SSE, with React clients and an embedded Postgres
(no Docker needed):

```bash
pnpm install
pnpm example:trpc   # http://localhost:3000
pnpm example:orpc   # http://localhost:3001
```

## Development

The repository uses pnpm 12 (pinned in `packageManager`; Corepack or any recent pnpm picks it up).

```bash
pnpm install
pnpm lint
pnpm typecheck       # builds reactivly, then typechecks every package
pnpm test            # every test: real sockets, SQLite files, embedded Postgres and MySQL (downloaded once)
pnpm --filter @reactivly/bench load   # load test, see bench/README.md
pnpm check:package   # published shape: import graph, publint, attw, install without optional peers
```

### Releasing

Releases are automated with [Changesets](https://github.com/changesets/changesets):

1. With a change worth releasing, run `pnpm changeset`: pick the bump (patch, minor, major) and describe the change. Commit the file it creates. A breaking change is a minor for now: start it with `**Breaking:**` and say what breaks, without code or a guide to stay compatible.
2. On `main`, the Release workflow keeps a **"chore: version packages"** pull request up to date: version bump and `CHANGELOG.md`.
3. Merging that pull request publishes to npm (trusted publishing, no token), then tags `vX.Y.Z` and creates the GitHub release with the changelog section and a link to every change since the previous version.

The design notes, milestones and open points are in [PLAN.md](PLAN.md).

## License

ISC
