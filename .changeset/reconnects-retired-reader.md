---
"@reactivly/core": patch
---

`listener.stats().reconnects` no longer counts a reconnection after the late failure of a reader that had already left.
