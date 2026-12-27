# In production

[Getting started](getting-started.md) · [Server](server.md) · [Client](client.md) · [Sources](sources.md) · [Sessions](sessions.md) · [Patterns](patterns.md) · **In production** · [Testing](testing.md)

Errors, slow clients, figures to watch, and what holds under load.

## Errors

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

## `liveStats()` — `@reactivly/core`

What the process is doing, for a health route or a metrics timer. Reading it costs nothing.

```ts
liveStats();       // { subscriptions: 812, queries: 34, runs: 51230, errors: 3, retries: 3, tasks: 1, taskRuns: 87, … }
listener.stats();  // { channels: 12, reconnects: 1 }
```

- `subscriptions`: `live()` streams open now. `queries`: live queries read now, one per value of the arguments.
- `runs`, `errors`, `retries`: runs of live queries since the start, those that failed, and those made by `retry`.
- `tasks`, `taskRuns`, `taskErrors`, `taskRetries`: the same for the tasks of `createLiveTask`, counted apart.
- `listener.stats()` (Postgres, MySQL, SQLite): tables and channels observed now, and how many times the source came back after a failure.

## `dropSlowClients(clients, options?)` — `@reactivly/core`

Closes the WebSocket connections whose client does not read what it is sent. The client reconnects, and starts from a
fresh whole state. Returns a function that stops the checks.

```ts
const wss = new WebSocketServer({ server });
dropSlowClients(wss.clients); // any iterable of { bufferedAmount, terminate() }, read at each check
```

- `max`: bytes a client may leave waiting (default 512 KB).
- `grace`: how long it may stay above `max` without its queue going down, in ms (default 5000). On a slow network a first list larger than `max` takes time: raise `grace` if yours are several MB.
- `interval`: time between two checks, in ms (default 1000).

## Under load

[bench/](../bench/README.md) measures the database → server part with up to 10,000 subscriptions. In short:
with `createLiveQuery`, a write costs one query per distinct value of the arguments, whatever the number
of clients, and every client keeps getting values under load. Async memos do not hold that load: Solid 2
holds async memos invalidated together until all of them settle, at a cost that grows faster than their
number, and from about 1,000 per-client memos nothing is delivered while writes go on. Memory: about
7–25 KB of heap per subscription.
