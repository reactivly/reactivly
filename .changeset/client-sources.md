---
"@reactivly/core": minor
---

`createLiveClient` gives all its live procedures with `sources`, without declaring them one by one:
`const live = feed.sources(({ api }) => api)`, then `useLive(live.messages.subscribe(roomId))` with tRPC, or
`useLive(live.messages(roomId))` with oRPC.
