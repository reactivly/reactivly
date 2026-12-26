---
"@reactivly/core": minor
---

**Breaking:** a subscription that fails gives the status `lost`, instead of `error` with `error.lost: true`. `error` is now only
for an error of what the procedure reads: `state.status === "error"` replaces `state.status === "error" && !state.error.lost`.
A `LiveClientState` is no longer accepted where a `LiveState` is asked for.
