---
"@reactivly/core": minor
---

**Breaking:** `live(fn, { patch })` replaces `key` and `partial`, and patches objects and nested lists too, at any depth.

```ts
live(posts, { key: "id" });                // before, with or without `partial: true`
live(posts, { patch: "id" });              // after

live(settings, { patch: true });           // new: an object
live(room, { patch: { messages: "id" } }); // new: a list in an object
```

Objects are compared property by property without anything to declare. Each list is followed by the key given at its place; TypeScript checks the names. The value that clients get does not change, but the patches do: ship the clients first, with this version. `LivePatch` is no longer generic, `applyPatch` takes an object or a list, and `LiveKeyOf`, `LiveRow` and `LiveRowChange` are gone.
