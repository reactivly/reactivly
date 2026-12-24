---
"@reactivly/core": patch
---

`createLiveQuery`: a run that gives the same content as the previous one no longer sends anything, nor re-runs the live queries that read it. A write that did not concern a client sent it the same value again.
