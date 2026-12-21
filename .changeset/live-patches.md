---
"@reactivly/core": minor
---

Add patches: `live(fn, { key: "id" })` sends a list whole once, then only what changed (rows added with their index, updated, removed, and the order when rows moved), against what this subscriber already has. Rows are compared by reference, then by content, so it works for keyed projections and for live queries. Values that are not keyed lists, first values and patches as large as the list are sent whole. Without `key`, nothing changes. Add `@reactivly/core/client` (`applyLiveUpdate`, `liveStates`, `applyPatch`: no dependency, any runtime) and `@reactivly/core/react` (`useLiveState`), with `react` as an optional peer.
