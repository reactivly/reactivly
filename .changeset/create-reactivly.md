---
"@reactivly/core": minor
---

`createReactivly({ query, task, live })` gives `live`, `liveStream`, `createLiveQuery` and `createLiveTask` with the default
options of an application: `retry`, `onError`, `formatError`. Same signatures; an option given to one of them wins over
its default, and a `retry` object completes it. The ESLint rules know its `createLiveQuery`: they now go by that name,
whatever file it is imported from.
