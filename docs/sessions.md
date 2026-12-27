# Sessions

[Getting started](getting-started.md) · [Server](server.md) · [Client](client.md) · [Sources](sources.md) · **Sessions** · [Patterns](patterns.md) · [In production](production.md) · [Testing](testing.md)

State the server keeps for one client, over WebSocket and over SSE. The examples continue those of [Getting started](getting-started.md).

## State the server keeps for one client

What the client chooses goes in the input, as in [Getting started](getting-started.md#2-serve-it). Some state belongs to the connection instead: a choice that several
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

The procedures below are added to those of [that router](getting-started.md#2-serve-it). With tRPC over WebSocket, `createContext` runs once per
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

### Over SSE, or across reconnections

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
the same registry gives back the session after a reconnection. The [examples](../examples) serve both transports with
one cookie session.

## A view per subscriber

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

## `createSessions(create, options?)` — `@reactivly/core`

A registry of sessions keyed by an id, for clients that make several requests or reconnect.
`create(id)` returns anything with a `dispose()`, typically a `createRoot` result.

- `hold(id, signal)`: the session for `id`, created on first use, kept alive until `signal` aborts.
- `get(id)`: the session, without holding it (starts or resets its idle delay).
- `delete(id)`: disposes it now (e.g. on logout); `clear()`: disposes all; `size`.
- `options.ttl`: how long a session nobody holds stays alive, in ms (default 60 000).
