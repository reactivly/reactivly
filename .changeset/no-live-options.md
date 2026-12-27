---
"@reactivly/core": minor
---

**Breaking:** `liveOptions` is gone. With oRPC, `createLiveClient({ connect: () => client }).sources((api) => api)` gives every
live procedure of the client, once for the application: `useLive(live.posts, { input })` replaces
`useLive(liveOptions(orpc.posts, input))`, and components share their subscriptions.
