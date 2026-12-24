---
"@reactivly/core": minor
---

`createPgListener` and `createMysqlListener` notice a connection that died without a word (network cut, firewall dropping idle connections): readers kept their last value as if it were up to date, for as long as the server ran. They now get the error, then the new values once the connection is replaced.

- PostgreSQL: a `SELECT 1` every 30 s while something is read. No answer in 10 s, also to connect and to `LISTEN`, and the connection is replaced.
- MySQL, binlog: the server sends a sign of life every 30 s without events. A stream silent for about 40 s is replaced.
- MySQL, triggers: a `query` without an answer in 10 s is an error, and the polling goes on.

`heartbeat: { interval, timeout }` changes the delays, `heartbeat: false` turns the check off.
