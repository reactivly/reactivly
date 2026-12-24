---
"@reactivly/core": patch
---

`createLiveQuery`: a query that reads something not loaded yet (`watchFile`, an async memo, another live query) waits for it, instead of staying `loading` forever or running on `undefined`. When the database connection is lost, its readers get the error with their last value, as with a direct read: they kept the last value without a sign. With `retry`, they still keep it.
