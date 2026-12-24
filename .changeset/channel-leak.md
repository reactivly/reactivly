---
"@reactivly/core": patch
---

`listener.channel(name)` and `listener.table(name)` forget a channel after its last reader. Every name ever read stayed in memory, which adds up with a channel per user.
