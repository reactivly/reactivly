# Client

[Getting started](getting-started.md) · [Server](server.md) · **Client** · [Sources](sources.md) · [Sessions](sessions.md) · [Patterns](patterns.md) · [In production](production.md) · [Testing](testing.md)

Follow live procedures from React or anything else: one connection for the page, patches, and the reference of `@reactivly/core/client` and `@reactivly/core/react`. For a first use, see [Getting started](getting-started.md#3-consume-it).

## One connection for the page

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

## Large values: send patches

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
of 245 KB ([bench](../bench/README.md#patches)).

To turn on `patch` for a procedure that clients already use, ship the clients first, with the same version of
`@reactivly/core`: an older one ignores some changes without an error, or breaks on the first patch.

### A list in the rows of a list

`"id"` is short for `{ key: "id" }`. The long form has room for the lists inside each row, in `rows`:

```ts
board: t.procedure.subscription(
  live(({ ctx }) => ctx.session.board, { patch: { columns: { key: "id", rows: { cards: "id" } } } })
),
```

With `{ columns: "id" }`, a change in a card sends all the cards of its column. Worth it when the inner lists are long.

## `applyLiveUpdate(prev, update)`, `applyPatch(value, patch)`, `liveStates(updates)` — `@reactivly/core/client`

The client side of patches, for any runtime and transport, with no dependency (not even Solid).

- `applyLiveUpdate(prev, update)`: the next `LiveState`, a reducer for `LiveUpdate`s. Never mutates `prev`; what did not change keeps its reference, at any depth, so `memo` works. Throws on a patch without a value to apply it to (a protocol error).
- `liveStates(updates)`: turns an `AsyncIterable` of updates (an oRPC stream) into an async generator of `LiveState`s.
- `applyPatch(value, patch)`: applies one `LivePatch` to an object or a list.
- The protocol types (`LiveState`, `LiveUpdate`, `LivePatch`…) are exported too.

## `createLiveClient(options)` — `@reactivly/core/client`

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

## `createLiveStore(source, options?)` — `@reactivly/core/client`

One live subscription as a store, for a UI framework without a binding here: `get()` returns the `LiveState`,
`subscribe(listener)` calls `listener` after each change and returns the function that stops it. The server is only
subscribed to while there is a listener. `source`, `input` and `retry` are those of `useLive`. With the source of a client, the
subscription is shared with the other stores and components that follow the same one, and `restart()` also forgets the value kept while nobody listened.

## `useLive(source, options?)` — `@reactivly/core/react`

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

## `useLiveInfinite(procedure, options)` — `@reactivly/core/react`

A long list, page by page as the user scrolls, every page live: a feed, a history, a log. On the server, a live query
with two bounds:

```ts
const feed = createLiveQuery(async (after?: number, before?: number) => {
  const rows = db
    .select()
    .from(news$())
    .where(and(
      after === undefined ? undefined : gte(news.id, after),   // included
      before === undefined ? undefined : lt(news.id, before),  // excluded
    ))
    .orderBy(desc(news.id));
  return after === undefined ? rows.limit(20) : rows;          // with `after`: all of them
});

feed: t.procedure
  .input(z.object({ after: z.number().optional(), before: z.number().optional() }))
  .subscription(live(({ input }) => feed(input.after, input.before), { patch: "id" })),
```

```tsx
const { items, status, hasMore, loadingMore, loadMore } = useLiveInfinite(live.feed.subscribe, { // oRPC: live.feed
  cursor: (row) => row.id,
  pageSize: 20,
});
```

The hook fills in `after` and `before`. A page is first asked for with its limit. Once full, it is followed down to its last
row, without a limit: a new row at the top is added to the list and pushes none out. The pages touch and never overlap, so
a row inserted or deleted anywhere makes no gap and no duplicate.

- `procedure`: from `client.sources(…)` of a [`createLiveClient`](#createliveclientoptions--reactivlycoreclient), as for `useLive`. Its input takes `after` and `before`, both optional.
- `options.input`: the rest of the input, if any (`{ room }`). Another content is another list, from its first page.
- `options.cursor(row)`: what the list is sorted by. It must be unique, and never change for a row: for dates, which can be equal, sort by date then id, with a cursor that holds both. A ranking by score has no such cursor: follow it with `useLive` and a `limit`.
- `options.pageSize`: the limit of the query, the same number. A larger one never finds a full page, and `hasMore` stays `false`.
- `cursor` and `pageSize` are read when the list starts: changing them alone does nothing.
- **No limit with `after`**: it would drop the rows at the end of the page, and make a gap.
- `items`: the rows of all the pages. `hasMore`: there may be more below. `loadingMore`: the next page is on its way. `loadMore()` does nothing meanwhile, nor at the end: it can be called at each scroll.
- `status`: `loading` until the first page. Then `error` or `lost` as soon as one page is, with `error`, and `items` kept. `stale`: rows may be out of date or missing, while a page is interrupted, or catches up with many new rows at once.
- After `restart()` of the client, the list starts again from its first page.

**What it costs.** One subscription per page, all followed until the component is gone: a write runs the query of each page open, and only
the pages that changed send something. Each page is loaded twice, with its limit then without. Clients share the query of a page
when it ends at the same row, which depends on when they came. Over SSE, each page takes a connection, and browsers open
about 6 per host with HTTP/1.1: use HTTP/2, or WebSocket. For a history that need not be live, load it with the infinite query of your
client library instead.

### New rows while the user reads

New rows go to the top at once, which can move what the user reads. To hold them behind a button, remember the newest row shown:

```tsx
const [top, setTop] = useState<number>();
const newest = items[0]?.id;
if (top === undefined && newest !== undefined) setTop(newest);

const fresh = items.filter((row) => top !== undefined && row.id > top);
const shown = items.slice(fresh.length);

{fresh.length > 0 && <button onClick={() => setTop(newest)}>{fresh.length} new</button>}
```

With an `input` that changes, give the component a key, `<Feed key={room} room={room} />`: `top` belongs to one list, and would hide
rows of the next one.

### Without React

`createLiveInfiniteStore(procedure, options)`, from `@reactivly/core/client`, takes the same options and gives `get()`, `subscribe(listener)` and
`loadMore()`. As for `createLiveStore`, the server is only subscribed to while there is a listener. It keeps its pages meanwhile.

## `useLiveState()` — `@reactivly/core/react`

What `useLive` does with patches, for a subscription you start yourself.


`const [state, onData] = useLiveState<T>()`: `state` is the `LiveState<T>` (or `undefined` before the first update),
`onData` applies one update; pass it as the subscription's `onData`. Updates are applied in order with `useReducer`,
even when React renders several at once. Needs `react` 18 or 19.
