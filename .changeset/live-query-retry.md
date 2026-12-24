---
"@reactivly/core": minor
---

`createLiveQuery(fn, { retry: true })` runs a failed query again while someone reads it, with a growing delay (250 ms to 10 s, jitter): readers keep the last value instead of getting the error. `retry.when(error)` tells a passing failure from a final refusal, `retry.attempts` gives readers the error when an outage lasts. Off by default.
