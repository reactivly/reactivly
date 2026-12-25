---
"@reactivly/core": minor
---

`createLiveClient`, `createLiveStore` and `useLive` tell when a value may be out of date: during a cut, the last state
comes again with `stale: true`, until the first value received since, even the same one. The `error` state of a lost
subscription has it too. The new type `LiveClientState` is a `LiveState` with `stale` and `error.lost`; nothing changes in
what the server sends.

Code that reads `status` and `value` works as before, but `onState` is called up to twice more per cut: when it starts,
and when the value is back.
