---
"@reactivly/core": minor
---

`useLive` and `createLiveStore` follow a procedure on the connection of a `createLiveClient`:
`useLive(feed.source("messages", ({ api }) => api.messages.subscribe, roomId))`. The input and the value are inferred,
with tRPC and oRPC. `feed.restart()` puts every component back to `loading`, without the value of the previous account.
