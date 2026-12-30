# Patterns

[Getting started](getting-started.md) · [Server](server.md) · [Client](client.md) · [Sources](sources.md) · [Sessions](sessions.md) · **Patterns** · [In production](production.md) · [Testing](testing.md)

Everything else is plain Solid:

| Need | Pattern |
|---|---|
| Global state | `createSignal` / `createStore` at module level |
| Clients that stop reading, over WebSocket | `dropSlowClients(wss.clients)` |
| Query a database | `createLiveQuery(async (...args) => …)` at module level, read with the client's arguments |
| A result that changes with time | A signal set by a timer ([`createLiveQuery`](server.md#createlivequeryfn-options--reactivlycore)) |
| A database that fails now and then | `createLiveQuery(fn, { retry: true })` |
| The same options for every query or procedure | [`createReactivly({ query, task, live })`](server.md#createreactivlyoptions--reactivlycore) |
| Do something at each change, without a client | [`createLiveTask(source, action)`](server.md#createlivetasksource-action-options--reactivlycore) |
| Global derived value shared by all clients | `createMemo(fn, { lazy: true })` — computed on first reader, disposed after the last |
| Per-connection state | `createRoot((dispose) => ({ …, dispose }))`, `dispose()` when the connection closes |
| Per-client state over SSE, or across reconnections | `createSessions(create)`, then `sessions.hold(id, signal)` per request |
| Async derived value, not from a database | `createMemo(async () => …)` |
| Chain async steps | One async step per memo; read upstream memos synchronously (a pending value suspends the reader) |
| Cancel superseded work | `const ctrl = new AbortController(); onCleanup(() => ctrl.abort());` |
| Debounce | Not needed with `createLiveQuery`. To slow a query on purpose, `await setTimeout(ms)` at its start: changes meanwhile are merged into the next run |
| Infinite scroll, every page live | [`useLiveInfinite`](client.md#useliveinfiniteprocedure-options--reactivlycorereact), on a live query with `after` and `before` |
| Large list, few rows change at a time | `live(fn, { patch: "id" })`, applied by `useLive` or `@reactivly/core/client` |
| Large object, or lists in an object | `live(fn, { patch: true })`, `live(fn, { patch: { messages: "id" } })` |
| Each client sees its own part of a shared list | Filter it in the connection's root (`createMemo`), serve it with `patch`: only the views that change are sent |
| Read a value right after writing it | What the setter returns, or `flush(() => setX(…))` ([below](#reading-a-value-right-after-writing-it)) |
| Manual invalidation | `refresh(posts)` in a mutation |
| Know why a query runs again, or does not | [`enableDevtools()`](production.md#enabledevtoolsoptions--reactivlycoredevtools), in development |
| Read an async value once | `await resolve(() => itemCount())` |

## Reading a value right after writing it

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

## Two rules from Solid

1. **Reads after an `await` are not tracked.** Read your signals at the top of an async compute, before the first `await`; it then re-runs when they change. This is how every synchronous-tracking signal library works. The ESLint rule `reactivly/no-read-after-await` reports them.
2. **Do not throw from the effect phase of your own `createEffect`.** Without an error boundary, Solid halts the whole reactive system, and on a server that means every client. `live` does not expose you to this; your own effects should catch their errors.
