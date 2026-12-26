---
"@reactivly/core": minor
---

**Breaking:** the action of `createLiveTask` gets one object, `{ value, signal }`, instead of `(value, { signal })`. No more
`_` to skip the value of a channel. `LiveTaskCall` is now `LiveTaskCall<T>`, with the `value`.

```ts
// before
createLiveTask(source, (value, { signal }) => save(value, signal));
createLiveTask(listener.channel("outbox"), (_, { signal }) => sendPending(signal));

// after
createLiveTask(source, ({ value, signal }) => save(value, signal));
createLiveTask(listener.channel("outbox"), ({ signal }) => sendPending(signal));
```
