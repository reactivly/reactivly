---
"@reactivly/core": minor
---

**Breaking:** `live(fn, options)` is now a whole procedure, to pass to tRPC's `subscription` or oRPC's `handler`. `fn` gets the call (`ctx`, `input`…) and returns a value or an accessor; the client's `signal` is used by itself.

```ts
// before
posts: t.procedure.subscription(async function* ({ ctx, signal }) {
  yield* live(ctx.session.posts, { signal, key: "id" });
}),
// after
posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts, { key: "id" })),
```

The generator is now `liveStream(fn, { signal })`, for a procedure that does something around the subscription: renaming `live` to `liveStream` is enough to keep the old code. What clients receive does not change.
