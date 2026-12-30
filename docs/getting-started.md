# Getting started

**Getting started** · [Server](server.md) · [Client](client.md) · [Sources](sources.md) · [Sessions](sessions.md) · [Patterns](patterns.md) · [In production](production.md) · [Testing](testing.md)

Declare the state, serve it, consume it: the whole path, with tRPC and with oRPC. To install, see the [README](../README.md#install).

## 1. Declare the state with Solid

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

## 2. Serve it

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

## 3. Consume it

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
client knows, the status `lost` (the subscription itself failed) and [`stale`](client.md#one-connection-for-the-page) (the value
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

Over a bare `WebSocket`, which does not reconnect by itself, [create the socket in `connect`](client.md#createliveclientoptions--reactivlycoreclient).

The first argument says what to follow, the second how: `input`, `enabled`, `keepPrevious`, `select`. `live` also exists
for tRPC, with [one connection for the page](client.md#one-connection-for-the-page).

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

The component does not change when the server starts sending [patches](client.md#large-values-send-patches), and a
subscription that ends starts again. Anywhere else, use your transport's client as usual. See the [examples](../examples).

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
| `@reactivly/core/devtools` | — (for development) |

`pg`, `@vlasky/zongji` and `react` are optional peer dependencies; zongji is only loaded when a binlog listener starts. The entry `@reactivly/core` never imports a sub-path, and sub-paths never import each other, except `react` and `testing`, which build on `client`. The client sub-paths only import types from the core: nothing of Node or Solid reaches the browser.
