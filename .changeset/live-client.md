---
"@reactivly/core": minor
---

Add `createLiveClient` to `@reactivly/core/client`: follows live procedures over one connection shared by the page, with any transport (tRPC, oRPC). It applies patches in order, starts a subscription again when the connection is lost or when the server refused or ended it (growing delay, jitter), starts everything again for another account (`restart()`), and does not repeat an identical state.
