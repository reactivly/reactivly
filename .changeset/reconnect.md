---
"@reactivly/core": minor
---

Every adapter now recovers from a lost source. Readers get the error with their last value, then:

- `createPgListener` reconnects while something is read, listens again and re-runs every reader. Delays: 250 ms, doubling up to 10 s, with jitter (`reconnect` option, `false` to give up). Pass `client` as a function to reconnect with your own client.
- `createMysqlListener` reopens a lost binlog stream the same way; in triggers mode, polling continues and the first successful read re-runs every reader.
- `createSqliteListener` keeps checking; the first successful check re-runs every reader.
- `watchFile` reads and watches the file again until it comes back.
