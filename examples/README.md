# Reactivly examples

The same server state, served by two RPC libraries, each over **WebSocket and SSE**:

| Folder | Content |
|---|---|
| [`shared`](shared) | The state, written with Solid primitives only: a global counter, a watched file, a Postgres table, and a per-client session (user, filtered posts) kept by `createSessions`. Also a throwaway Postgres for development, and the session-cookie helpers. |
| [`trpc`](trpc) | tRPC v11 + React (`@trpc/tanstack-react-query`). WebSocket (`wsLink`) or SSE (`httpSubscriptionLink`, mutations over `httpBatchLink`). |
| [`orpc`](orpc) | oRPC + React (`@orpc/tanstack-query`, `experimental_liveOptions`). WebSocket (`@orpc/client/websocket`) or SSE (`@orpc/client/fetch`). |

The routers only differ by their RPC library's API: every live procedure is `yield* live(…, { signal })`.
Each server listens on one port for both transports; the page picks one with `?transport=ws` (default) or
`?transport=sse`, and links to the other.

## Sessions

The session is found by a cookie (`reactivly_sid`), not by the connection: over SSE every subscription and every
mutation is a separate HTTP request, and over WebSocket a client may reconnect. `createSessions` keeps one Solid
root per cookie, holds it while a request (or a socket) uses it, and disposes it 30 s after the last one ends.
So the session user survives a reload, a reconnection and a change of transport; a private window gets another one.

The cookie is set by the first HTTP response, or by the WebSocket upgrade response (`sessionCookieOnUpgrade`).
The pages reach the servers through Vite's proxy (`/trpc`, `/rpc`), so the cookie is same-origin.

## Run

No Docker needed: `pnpm --filter @examples/shared db` starts an embedded Postgres on port 5433
(data in `examples/shared/.pgdata`) and creates the `items` table with its NOTIFY trigger.
Set `DATABASE_URL` to use your own database instead (run `notifyTriggerSql("items")` from `@reactivly/core/pg` on it).

From the repository root:

```bash
pnpm install
pnpm example:trpc   # http://localhost:3000 (server on 2022)
pnpm example:orpc   # http://localhost:3001 (server on 2023)
```

Each command builds `@reactivly/core`, then starts the database, the server and Vite. Run one at a time (they share the database port).

The counter, the file and the posts table are shared by every client; the user and the min-length filter
belong to the session. Edit `examples/shared/data.txt` to see it pushed.

The posts are served with `live(…, { key: "id" })`: the list is sent whole once, then as patches. The tRPC page
applies them with `useLiveState` (`@reactivly/core/react`) in `onData`; the oRPC page with TanStack Query's
`experimental_streamedQuery` and `applyLiveUpdate` (`@reactivly/core/client`) as reducer.

## End-to-end checks

With the database and the example's server running, over either transport (the last check reloads over the other one):

```bash
pnpm --filter @examples/trpc test:e2e ws
pnpm --filter @examples/trpc test:e2e sse
pnpm --filter @examples/orpc test:e2e ws
pnpm --filter @examples/orpc test:e2e sse
```

Self-contained, no database or server needed:

```bash
pnpm --filter @examples/trpc test:sse            # tRPC SSE: streaming, and `signal` aborts on unsubscribe
pnpm --filter @examples/orpc test:sse            # oRPC SSE: same
pnpm --filter @examples/orpc test:cancellation   # oRPC WebSocket: `signal` aborts on stop and on disconnect
```
