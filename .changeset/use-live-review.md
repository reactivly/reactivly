---
"@reactivly/core": patch
---

Rare cases of live queries, patches and stores:

- `createLiveQuery`: a result that cannot be compared with the previous one (a getter that throws) is sent as a new one. The update was lost, with an unhandled rejection.
- `createLiveStore`: a listener added while the source gives its first state no longer opens a second subscription, which stayed open.
- `live(fn, { patch: "" })`: an empty property name is a key like the others.
- `live(fn, { patch })`: a value where thousands of objects become the same one no longer takes a time that grows with their square.
