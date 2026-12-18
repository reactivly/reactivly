# Reactivly examples

The same server state, served by two transports:

| Folder | Content |
|---|---|
| [`shared`](shared) | The state, written with Solid primitives only: a global counter, a watched file, a Postgres table, and a per-connection session (user, filtered posts). Also a throwaway Postgres for development. |
| [`trpc`](trpc) | tRPC v11 subscriptions over WebSocket + React (`@trpc/tanstack-react-query`). |
| [`orpc`](orpc) | oRPC streaming handlers over WebSocket + React (`@orpc/tanstack-query`, `experimental_liveOptions`). |

The routers only differ by their transport API: every live procedure is `yield* live(…, { signal })`.

## Run

No Docker needed: `pnpm --filter @examples/shared db` starts an embedded Postgres on port 5433
(data in `examples/shared/.pgdata`) and creates the `items` table with its NOTIFY trigger.
Set `DATABASE_URL` to use your own database instead (run `notifyTriggerSql("items")` from `reactivly/pg` on it).

From the repository root:

```bash
pnpm install
pnpm example:trpc   # http://localhost:3000 (WebSocket on 2022)
pnpm example:orpc   # http://localhost:3001 (WebSocket on 2023)
```

Each command builds `reactivly`, then starts the database, the server and Vite. Run one at a time (they share the database port).

Open the page in two tabs: the counter, the file and the posts table are shared; the user and the
min-length filter belong to each tab's connection. Edit `examples/shared/data.txt` to see it pushed.

## End-to-end checks

With the database and the example's server running:

```bash
pnpm --filter @examples/trpc test:e2e
pnpm --filter @examples/orpc test:e2e
pnpm --filter @examples/orpc test:cancellation   # self-contained: oRPC aborts `signal` on stop and on disconnect
```
