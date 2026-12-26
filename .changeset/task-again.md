---
"@reactivly/core": minor
---

The action of `createLiveTask` can return `{ again: ms }` to run once more after this delay, for work due at a known time
that no change of the source will tell: a retry in 2 minutes, a reminder. A change that comes first runs the task at once
instead, and `stop()` cancels it. At least 1 s, so that a wrong delay does not run in a loop.
