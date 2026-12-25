---
"@reactivly/core": minor
---

`error.lost` is `true` in the `error` state that `createLiveClient` and `useLive` give when the subscription itself failed
or was lost. It is absent when the error comes from what the procedure reads.
