---
"@reactivly/core": minor
---

Add `createLiveQuery`: a query declared at module level and shared by every reader, one query per value of its arguments. A run is never dropped for a newer one: it publishes, then the changes that arrived meanwhile make one more run, so clients keep getting values under load, with at most one run in flight per query. `live` sends one message per update of a live query; `refreshing` is only set while a client waits for a query it just moved to. Add `@reactivly/core/eslint`, with the rule `reactivly/live-query-at-module-level`.
