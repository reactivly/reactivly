---
"@reactivly/core": patch
---

Three cases where a live query missed changes:

- `listener.table()` or `listener.channel()` called inside a query, not at module level, stopped notifying after the first change.
- A write made between the first read of a table and the moment the listener observes it (`LISTEN` active, binlog open, first counters read) was not seen until the next one. Readers now run once more when the observation starts.
- A write made while a query was running closed the observation of its tables until the next run: a change in between could be missed. What a query reads now stays observed.
