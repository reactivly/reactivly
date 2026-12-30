# Server

[Getting started](getting-started.md) · **Server** · [Client](client.md) · [Sources](sources.md) · [Sessions](sessions.md) · [Patterns](patterns.md) · [In production](production.md) · [Testing](testing.md)

The reference of `@reactivly/core`: procedures, queries, tasks, and default options.

## `live(fn, options?)` — `@reactivly/core`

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
- `options.formatError`: turns a thrown error into what the client receives. By default, the client only gets `"Internal error"` ([errors](production.md#errors)).
- `options.patch`: sends `LiveUpdate<T>`s: a whole `LiveState<T>` first, then patches (below). `true` for a value without a list to follow; the name of the key (a string or a number, unique in the list) for a list; an object with the shape of the value for the lists it holds; `{ key, rows }` for lists inside the rows of a list. Without `patch`, whole states only.

A slow consumer only receives the latest state: intermediate states are dropped, never queued. This holds when the
transport waits for its client: tRPC over SSE does. **Over WebSocket, neither tRPC nor oRPC waits**: every state is
sent, and what a stuck client does not read piles up in the server's memory. Cut it with
[`dropSlowClients`](production.md#dropslowclientsclients-options--reactivlycore).

Identical consecutive states are not sent twice. An error keeps the stream open: it recovers on the next change of a
dependency.

### Around a subscription: `liveStream(fn, options?)`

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

### Patches (`patch`)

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

## `createLiveQuery(fn, options?)` — `@reactivly/core`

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
- `options.onError(error)`: called once for each failed run, whatever the number of readers, to log ([errors](production.md#errors)).
- `options.name`: shown by the [devtools](production.md#enabledevtoolsoptions--reactivlycoredevtools). Defaults to the name of the function, or its file and line.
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

## `createLiveTask(source, action, options?)` — `@reactivly/core`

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
- `name`: shown by the [devtools](production.md#enabledevtoolsoptions--reactivlycoredevtools). Defaults to the name of the action, or its file and line.
- `stop()` aborts `signal`, cancels the waiting retry or `again`, and resolves once the current run is over. Do not await it in the action itself. In a `createRoot`, the task also stops with the root. Closing the listener does not stop the task: a run planned with `again` would still take place.

### Work due at a known time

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

## `createReactivly(options?)` — `@reactivly/core`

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
