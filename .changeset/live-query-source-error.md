---
"@reactivly/core": patch
---

A live query (`createLiveQuery`) reports a source that is down: its readers get the error with the last value until the source is back, even while a run is in flight. They kept the last value as if it were up to date.
