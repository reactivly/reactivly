---
"@reactivly/core": minor
---

`useLiveInfinite(live.feed, { cursor, pageSize })`: a long list followed page by page, for an infinite scroll. Every page is
live, new rows go to the top, and a row inserted or deleted anywhere makes no gap and no duplicate. The procedure takes
`after` and `before` in its input. Without React, `createLiveInfiniteStore` from `@reactivly/core/client`.
