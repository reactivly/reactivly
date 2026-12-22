---
"@reactivly/core": minor
---

Add `partial` to `live(fn, { key, partial: true })`: a row sends only the properties that changed (`changed` in the patch: properties to set, names to delete), for rows that change often and little. When all 100 rows of a list change 2 properties of 8, an update takes 4 KB instead of 11. Off by default: clients must run this version of `@reactivly/core/client` or `/react` before a server turns it on, 0.4 ignores these changes.
