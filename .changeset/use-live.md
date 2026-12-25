---
"@reactivly/core": minor
---

Add `useLive` to `@reactivly/core/react`: follows any `live()` procedure and returns its `LiveState`, whether the server sends whole values or patches. It takes tRPC's `subscriptionOptions()` as it is, or a key and a function that opens the stream (oRPC), and starts a subscription again when it ends. `createLiveStore` (`@reactivly/core/client`) does the same without a framework.
