---
"@reactivly/core": minor
---

`value` and `error` can be read on a live state whatever its status, without checking `loading` first:
`const { value, error } = useLive(…)`.
