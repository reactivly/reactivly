---
"@reactivly/core": patch
---

`retry.when` and `formatError` get the error that was thrown when a live query reads another one, or a source that is down. They got an internal error of Solid around it, so `error instanceof Refused` was false.
