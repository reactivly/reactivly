---
"@reactivly/core": minor
---

Add `@reactivly/core/mysql`: `createMysqlListener` exposes MySQL tables as lazy accessors, like `createPgListener`. Two modes: `"binlog"` (default) reads the binary log like a replica, through the optional peer `@vlasky/zongji`, loaded on demand: commits are seen within milliseconds, with no trigger and no polling. `"triggers"` takes a query function and polls change counters that `changesTriggerSql(table)` sets up once per table; the counters are sharded so that concurrent writers do not queue behind one row.
