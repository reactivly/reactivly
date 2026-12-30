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

## In short

On the server, a table is a signal, and a live query reads it:

```ts
import { initTRPC } from "@trpc/server";
import { createLiveQuery, live } from "@reactivly/core";
import { createPgListener } from "@reactivly/core/pg";
import { db, items } from "./db"; // your Drizzle setup

const listener = createPgListener({ connectionString: process.env.DATABASE_URL! });
const items$ = listener.table(items);

// Shared by every client, runs again when the table changes
const allItems = createLiveQuery(async () => db.select().from(items$()));

const t = initTRPC.create();
export const router = t.router({
  items: t.procedure.subscription(live(allItems)),
});
export type AppRouter = typeof router;
```

In React, `trpc` being its TanStack Query utils:

```tsx
import { useLive } from "@reactivly/core/react";

export function Items() {
  const { value: items, error } = useLive(trpc.items.subscriptionOptions());
  if (items) return <ul>{items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>;
  return <p>{error ? error.message : "Loading…"}</p>;
}
```

With Postgres, each table needs [a trigger](https://github.com/reactivly/reactivly/blob/main/docs/sources.md#createpglistenerconfig--reactivlycorepg), created once in a
migration, or by the listener itself with `install: true`. [Getting started](https://github.com/reactivly/reactivly/blob/main/docs/getting-started.md) goes through it all, with tRPC and with oRPC.

## Documentation

| Page | What it covers |
|---|---|
| [Getting started](https://github.com/reactivly/reactivly/blob/main/docs/getting-started.md) | Declare the state, serve it, consume it; what each sub-path needs |
| [Server](https://github.com/reactivly/reactivly/blob/main/docs/server.md) | `live`, `createLiveQuery`, `createLiveTask`, `createReactivly`, the ESLint rules |
| [Client](https://github.com/reactivly/reactivly/blob/main/docs/client.md) | `useLive`, `useLiveInfinite`, `createLiveClient`, `createLiveStore`, patches for large values |
| [Sources](https://github.com/reactivly/reactivly/blob/main/docs/sources.md) | Postgres, files, SQLite, MySQL; with Drizzle or Kysely |
| [Sessions](https://github.com/reactivly/reactivly/blob/main/docs/sessions.md) | State the server keeps for one client, over WebSocket and SSE |
| [Patterns](https://github.com/reactivly/reactivly/blob/main/docs/patterns.md) | What to use for each need, and the rules that come from Solid |
| [In production](https://github.com/reactivly/reactivly/blob/main/docs/production.md) | Errors, slow clients, statistics, behaviour under load, devtools |
| [Testing](https://github.com/reactivly/reactivly/blob/main/docs/testing.md) | Test your live queries without a database |

## Examples

[`examples/`](https://github.com/reactivly/reactivly/tree/main/examples) serves the same Solid state over tRPC and oRPC, each over WebSocket and SSE, with React clients and an embedded Postgres
(no Docker needed):

```bash
pnpm install
pnpm example:trpc   # http://localhost:3000
pnpm example:orpc   # http://localhost:3001
```

To work on Reactivly itself, see [CONTRIBUTING.md](https://github.com/reactivly/reactivly/blob/main/CONTRIBUTING.md).

## License

ISC
