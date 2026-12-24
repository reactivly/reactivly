---
"@reactivly/core": patch
---

A live query (`createLiveQuery`) reports a source that is down: its readers get the error with the last value until a run succeeds with the source back, and they get it at once, even while a run is in flight. They kept the last value as if it were up to date.
