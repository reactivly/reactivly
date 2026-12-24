---
"@reactivly/core": minor
---

`createPgListener` notices a connection that died without a word (network cut, firewall dropping idle connections): readers kept their last value as if it were up to date, for as long as the server ran. It now sends a `SELECT 1` every 30 s while something is read, and replaces the connection when it gets no answer in 10 s, also to connect and to `LISTEN`. `heartbeat: { interval, timeout }` changes the delays, `heartbeat: false` turns the check off.
