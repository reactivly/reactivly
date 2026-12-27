# Testing your live queries

[Getting started](getting-started.md) · [Server](server.md) · [Client](client.md) · [Sources](sources.md) · [Sessions](sessions.md) · [Patterns](patterns.md) · [In production](production.md) · **Testing**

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
