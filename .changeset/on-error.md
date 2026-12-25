---
"@reactivly/core": minor
---

Add `onError` to `createLiveQuery`: called once for each failed run, whatever the number of readers and also when it is retried, to log errors.
