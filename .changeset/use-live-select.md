---
"@reactivly/core": minor
---

`useLive(source, { select })` returns a part of the value, and renders again only when that part changes:
`useLive(live.posts.subscribe(), { select: (posts) => posts.length })`.
