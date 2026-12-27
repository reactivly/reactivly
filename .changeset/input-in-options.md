---
"@reactivly/core": minor
---

**Breaking:** the procedures of `sources` are no longer called: the input goes in the options of `useLive` and
`createLiveStore`. `useLive(live.posts.subscribe, { input })` replaces `useLive(live.posts.subscribe(input))` with tRPC, and
`useLive(live.posts, { input })` replaces `useLive(live.posts(input))` with oRPC.
