---
"@reactivly/core": minor
---

Add `@reactivly/core/devtools`, for development: `enableDevtools()` prints why each live query and each task ran again
(which table, targeted value, file or query changed, a retry), `inspect()` lists them with what they listen to, and
`onChange()` tells when that changed, for a live display. `createLiveQuery` and `createLiveTask` take a `name` to show
there; without one, the file and line of the declaration are shown.
