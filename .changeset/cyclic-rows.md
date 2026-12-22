---
"@reactivly/core": patch
---

`live(fn, { key })` no longer fails with a `RangeError` on rows that contain themselves (for transports that can send them, such as superjson).
