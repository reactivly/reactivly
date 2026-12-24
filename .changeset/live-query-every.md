---
"@reactivly/core": minor
---

`createLiveQuery(fn, { every: 30_000 })` runs the query again 30 s after its last run, for results that change without a notification. Shared by its readers, and only while there are some.
