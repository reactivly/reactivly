---
"@reactivly/core": patch
---

`live()` sees the changes of store rows held by a plain array or object, such as `live(() => store.list.map((row) => row))` or `live(() => ({ rows: store.list }))`. Only changes of the list itself were sent, without an error.
