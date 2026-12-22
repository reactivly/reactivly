---
"@reactivly/core": patch
---

`live(fn, { key })` uses less CPU: it copies only the rows that changed instead of the whole list at each update. With 100 subscribers to a list of 100 rows, an update takes 2 to 5 times less server time. What is sent does not change.
