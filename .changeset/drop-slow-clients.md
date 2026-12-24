---
"@reactivly/core": minor
---

Add `dropSlowClients(wss.clients)`: closes the WebSocket connections whose client no longer reads (more than 512 KB waiting for 5 s by default, without going down). Over WebSocket, tRPC and oRPC send every state without waiting for the client, so a stuck one used the server's memory without limit; the README said otherwise.
