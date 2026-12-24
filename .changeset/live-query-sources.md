---
"@reactivly/core": patch
---

`createLiveQuery`: a query that reads something not loaded yet (`watchFile`, an async memo, another live query) waits for it, instead of staying `loading` forever or running on `undefined`.
