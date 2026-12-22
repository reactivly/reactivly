# Load test: database → server

Measures the part reactivly owns: from a database commit to the value each subscription gets,
and what the server spends on it (queries, CPU, memory). Clients are simulated in the server
process with `live()`, exactly as a tRPC or oRPC procedure subscribes, without the transport:
serialization and the socket depend on the web server and the protocol.

```bash
pnpm --filter @reactivly/bench load                                  # default matrix (about 40 min)
pnpm --filter @reactivly/bench load shared,sync-grouped 1000,10000 10,100 15 20
#                                   scenarios           clients     writes/s seconds groups
```

A throwaway Postgres starts (no Docker). Each configuration runs in a fresh Node process
(`--expose-gc`, for clean memory figures). A separate process writes the load: rows of
`items(id, owner, ts)`, spread over the owners the clients read, each stamped with its send time.

`groups`: how many distinct parameter values the per-client queries use (client _i_ reads
owner _i_ mod _groups_). Default: one per client.

## Scenarios

| Scenario       | Server code                                                                                                                                                            | A write re-runs                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `shared`       | One global lazy memo, read by every client (the `itemCount` pattern): `SELECT … ORDER BY id DESC LIMIT 20`                                                             | 1 query                                                                                                    |
| `per-client`   | One root per client with its own async memo, invalidated by the table (the session `posts` pattern): `… WHERE owner = $1`                                              | 1 query **per client**                                                                                     |
| `keyed`        | The same, invalidated by a channel per owner (a row trigger notifies `items_<owner>`)                                                                                  | the queries of that owner. Set aside: it needs to know what each query reads, which joins make impractical |
| `grouped`      | `per-client`, with identical queries sharing one run (same SQL, parameters and table version)                                                                          | 1 query per distinct parameter                                                                             |
| `gated`        | `per-client`, a reader not re-run while its query is in flight                                                                                                         | at most 1 query in flight per client                                                                       |
| `sync`         | No async memo: an effect runs the client's query outside Solid, one at a time (changes that arrive meanwhile make one more run), and writes the rows to a plain signal | at most 1 query in flight per client                                                                       |
| `sync-grouped` | `sync`, with identical queries sharing one run                                                                                                                         | at most 1 query in flight per distinct parameter                                                           |
| `live-query`   | `createLiveQuery` from the library, declared at module level and read with the client's owner (what `sync-grouped` prototyped)                                         | at most 1 query in flight per distinct parameter                                                           |

`solid-async.ts` is the same comparison without a database: N async memos invalidated together,
each compute waiting 2 ms, against effects writing to plain signals.

## Columns

- **connect**: time for every client to get its first value (all connect at once).
- **queries/s**, **queries/write**: queries the server sent during the run. Batching (10 ms) and merged re-runs can make it less than 1 per write.
- **updates/s**: new values delivered to clients, all clients together.
- **served**: clients that got at least one new value during the run. Below 100%, clients starve.
- **latency**: commit → value in the client, per written row and per client that sees it. Both processes stamp with `process.hrtime` (the `Date.now()` of two processes can differ by tens of ms on Windows).
- **drain**: once writes stop, time until the server is idle (30 s: the cap, never idle).
- **CPU**: of the server process, 100% = one core. **loop p99**: event loop delay (Windows timers add about 15 ms).
- **pool wait**: most queries queued for the 10 pool connections.
- **heap/client**: heap after connecting, minus the heap before, per client.

## Results

11th Gen Intel Core i5-1135G7 (4 cores, 8 threads), 15 GB, Windows 11, Node 26.15, PostgreSQL 19.0
embedded, 15 s per run, December 2026.

### One parameter per client

| scenario   | clients | writes | connect  | queries/s | queries/write | updates/s | served | latency p50 / p95 / p99  | drain    | CPU  | loop p99 | pool wait | heap (connected / loaded) | RSS       | heap/client | errors |
| ---------- | ------- | ------ | -------- | --------- | ------------- | --------- | ------ | ------------------------ | -------- | ---- | -------- | --------- | ------------------------- | --------- | ----------- | ------ |
| shared     | 100     | 10/s   | 39 ms    | 10        | 1             | 991       | 100%   | 21 / 29 / 59 ms          | 33 ms    | 8%   | 23 ms    | 0         | 11.9 / 13.3 MB            | 74.6 MB   | 13.3 KB     | 0      |
| shared     | 100     | 100/s  | 29 ms    | 58        | 0.6           | 5846      | 100%   | 7 / 22 / 27 ms           | 17 ms    | 29%  | 23 ms    | 0         | 11.9 / 13.7 MB            | 76.6 MB   | 13.1 KB     | 0      |
| shared     | 1000    | 10/s   | 80 ms    | 10        | 1             | 9916      | 100%   | 49 / 71 / 107 ms         | 19 ms    | 41%  | 37 ms    | 0         | 18.6 / 20.8 MB            | 130.1 MB  | 8.1 KB      | 0      |
| shared     | 1000    | 100/s  | 95 ms    | 33        | 0.3           | 32781     | 100%   | 36 / 67 / 106 ms         | 77 ms    | 101% | 51 ms    | 0         | 18.6 / 21.1 MB            | 139.7 MB  | 8.1 KB      | 0      |
| shared     | 10000   | 10/s   | 1031 ms  | 3         | 0.3           | 29793     | 100%   | 377 / 600 / 756 ms       | 344 ms   | 121% | 443 ms   | 0         | 81.9 / 93.3 MB            | 245.7 MB  | 7.3 KB      | 0      |
| shared     | 10000   | 99/s   | 1104 ms  | 3         | 0             | 29124     | 100%   | 325 / 450 / 761 ms       | 373 ms   | 118% | 383 ms   | 0         | 81.9 / 93.5 MB            | 253.6 MB  | 7.3 KB      | 0      |
| per-client | 1000    | 10/s   | 577 ms   | 9913      | 1000          | 0         | 100%   | 8299 / 14999 / 15600 ms  | 786 ms   | 112% | 59 ms    | 3656      | 21 / 25.7 MB              | 161.8 MB  | 10.6 KB     | 0      |
| per-client | 1000    | 99/s   | 559 ms   | 32352     | 325.6         | 0         | 0%     | null / null / null ms    | 30018 ms | 133% | 48 ms    | 472344    | 21 / 883.8 MB             | 1012.6 MB | 10.6 KB     | 0      |
| per-client | 10000   | 10/s   | 18218 ms | 59307     | 6040.3        | 0         | 0%     | null / null / null ms    | 30038 ms | 160% | 280 ms   | 897765    | 96.6 / 1747.8 MB          | 2083.6 MB | 8.8 KB      | 0      |
| per-client | 10000   | 99/s   | 22172 ms | 43071     | 433.6         | 0         | 0%     | null / null / null ms    | 30030 ms | 135% | 588 ms   | 658428    | 96.6 / 1292.3 MB          | 1796 MB   | 8.8 KB      | 0      |
| sync       | 100     | 10/s   | 522 ms   | 990       | 100           | 990       | 100%   | 24 / 39 / 48 ms          | 44 ms    | 16%  | 25 ms    | 90        | 12.6 / 13.5 MB            | 83.3 MB   | 20.5 KB     | 0      |
| sync       | 100     | 87/s   | 715 ms   | 3751      | 43.3          | 3751      | 100%   | 10 / 47 / 135 ms         | 78 ms    | 47%  | 24 ms    | 90        | 12.6 / 13.7 MB            | 121.3 MB  | 20.5 KB     | 0      |
| sync       | 1000    | 10/s   | 514 ms   | 6761      | 682.7         | 6694      | 100%   | 88 / 190 / 218 ms        | 265 ms   | 109% | 15 ms    | 990       | 21 / 21.8 MB              | 134.5 MB  | 10.6 KB     | 0      |
| sync       | 1000    | 100/s  | 498 ms   | 6447      | 64.7          | 6380      | 100%   | 84 / 194 / 245 ms        | 321 ms   | 108% | 15 ms    | 990       | 21 / 21.9 MB              | 134.1 MB  | 10.6 KB     | 0      |
| sync       | 10000   | 9/s    | 3957 ms  | 1143      | 121.9         | 513       | 100%   | 16415 / 24465 / 25514 ms | 17673 ms | 24%  | 733 ms   | 9990      | 98.6 / 115 MB             | 249.1 MB  | 9 KB        | 0      |
| sync       | 10000   | 99/s   | 6510 ms  | 1842      | 18.5          | 1178      | 100%   | 3605 / 7710 / 8386 ms    | 5459 ms  | 97%  | 51 ms    | 9990      | 98.7 / 115.3 MB           | 279.7 MB  | 9 KB        | 0      |

### 20 distinct parameters (as the `minLength` filter of the examples)

| scenario     | clients           | writes | connect  | queries/s | queries/write | updates/s | served | latency p50 / p95 / p99 | drain    | CPU  | loop p99 | pool wait | heap (connected / loaded) | RSS       | heap/client | errors |
| ------------ | ----------------- | ------ | -------- | --------- | ------------- | --------- | ------ | ----------------------- | -------- | ---- | -------- | --------- | ------------------------- | --------- | ----------- | ------ |
| per-client   | 1000 (20 groups)  | 10/s   | 793 ms   | 9681      | 979.9         | 0         | 0%     | null / null / null ms   | 30041 ms | 111% | 64 ms    | 123386    | 22 / 248.1 MB             | 371.9 MB  | 11.6 KB     | 0      |
| per-client   | 1000 (20 groups)  | 99/s   | 779 ms   | 24726     | 248.8         | 0         | 0%     | null / null / null ms   | 30055 ms | 110% | 79 ms    | 362730    | 22 / 686.3 MB             | 864 MB    | 11.6 KB     | 0      |
| per-client   | 10000 (20 groups) | 10/s   | 35435 ms | 33980     | 3489.9        | 0         | 0%     | null / null / null ms   | 30050 ms | 126% | 585 ms   | 518805    | 106.6 / 1064.5 MB         | 1393.1 MB | 9.8 KB      | 0      |
| per-client   | 10000 (20 groups) | 96/s   | 26258 ms | 31765     | 331.3         | 0         | 0%     | null / null / null ms   | 30034 ms | 132% | 646 ms   | 489078    | 106.6 / 1010.2 MB         | 1236.9 MB | 9.8 KB      | 0      |
| grouped      | 1000 (20 groups)  | 10/s   | 481 ms   | 36        | 3.6           | 263       | 100%   | 3174 / 9095 / 9685 ms   | 918 ms   | 99%  | 873 ms   | 18        | 20.3 / 23.6 MB            | 144.3 MB  | 9.8 KB      | 0      |
| grouped      | 1000 (20 groups)  | 99/s   | 525 ms   | 38        | 0.4           | 331       | 100%   | 1787 / 4464 / 5135 ms   | 747 ms   | 106% | 825 ms   | 30        | 20.3 / 23.8 MB            | 145.4 MB  | 9.8 KB      | 0      |
| grouped      | 10000 (20 groups) | 2/s    | 32009 ms | 0         | 0.3           | 0         | 0%     | null / null / null ms   | 85953 ms | 99%  | 94154 ms | 10        | 91.8 / 111 MB             | 209.7 MB  | 8.3 KB      | 0      |
| grouped      | 10000 (20 groups) | 17/s   | 26077 ms | 0         | 0             | 0         | 0%     | null / null / null ms   | 62622 ms | 96%  | 86705 ms | 3         | 91.8 / 110.7 MB           | 210.5 MB  | 8.3 KB      | 0      |
| sync         | 1000 (20 groups)  | 10/s   | 732 ms   | 3920      | 399.7         | 3854      | 100%   | 134 / 364 / 540 ms      | 442 ms   | 97%  | 34 ms    | 990       | 22 / 23 MB                | 141.8 MB  | 11.6 KB     | 0      |
| sync         | 1000 (20 groups)  | 89/s   | 928 ms   | 6562      | 73.9          | 6499      | 100%   | 84 / 226 / 321 ms       | 345 ms   | 103% | 23 ms    | 990       | 22 / 23.4 MB              | 157.8 MB  | 11.6 KB     | 0      |
| sync         | 10000 (20 groups) | 10/s   | 2767 ms  | 6749      | 683.2         | 6086      | 100%   | 835 / 3212 / 4037 ms    | 4033 ms  | 104% | 48 ms    | 9990      | 108.6 / 127.2 MB          | 485.6 MB  | 10 KB       | 0      |
| sync         | 10000 (20 groups) | 100/s  | 3038 ms  | 4017      | 40.3          | 3352      | 100%   | 1390 / 3217 / 3713 ms   | 3255 ms  | 108% | 30 ms    | 9990      | 108.6 / 132.2 MB          | 352.4 MB  | 10 KB       | 0      |
| sync-grouped | 1000 (20 groups)  | 10/s   | 966 ms   | 198       | 20            | 9896      | 100%   | 32 / 64 / 90 ms         | 74 ms    | 28%  | 31 ms    | 10        | 20.2 / 20.9 MB            | 131.6 MB  | 9.8 KB      | 0      |
| sync-grouped | 1000 (20 groups)  | 72/s   | 1190 ms  | 364       | 5.1           | 18181     | 100%   | 38 / 82 / 109 ms        | 89 ms    | 63%  | 91 ms    | 10        | 20.3 / 19.7 MB            | 141.7 MB  | 9.8 KB      | 0      |
| sync-grouped | 10000 (20 groups) | 10/s   | 2053 ms  | 101       | 10.3          | 50670     | 100%   | 181 / 377 / 398 ms      | 71 ms    | 113% | 308 ms   | 10        | 93.7 / 95.3 MB            | 508.4 MB  | 8.5 KB      | 0      |
| sync-grouped | 10000 (20 groups) | 99/s   | 1189 ms  | 128       | 1.3           | 63584     | 100%   | 147 / 263 / 308 ms      | 318 ms   | 117% | 214 ms   | 10        | 93.7 / 98.7 MB            | 291.9 MB  | 8.5 KB      | 0      |

### `createLiveQuery`

The library's primitive, built from the prototypes above. Same columns.

undefined

# Load test: database → server

| live-query | 1000 (20 groups) | 10/s | 677 ms | 198 | 20 | 9917 | 100% | 23 / 29 / 37 ms | 82 ms | 14% | 23 ms | 10 | 19.2 / 19.9 MB | 133.3 MB | 8.7 KB | 0 |
| live-query | 1000 (20 groups) | 100/s | 446 ms | 719 | 7.2 | 35952 | 100% | 20 / 40 / 44 ms | 48 ms | 41% | 24 ms | 10 | 19.2 / 18.7 MB | 138.3 MB | 8.7 KB | 0 |
| live-query | 10000 (20 groups) | 10/s | 1185 ms | 117 | 12.1 | 57707 | 100% | 145 / 871 / 1288 ms | 1302 ms | 89% | 452 ms | 10 | 82.3 / 81.7 MB | 226.3 MB | 7.3 KB | 0 |
| live-query | 10000 (20 groups) | 99/s | 3223 ms | 101 | 1 | 49691 | 100% | 199 / 409 / 502 ms | 428 ms | 111% | 308 ms | 10 | 82.3 / 83 MB | 352.9 MB | 7.3 KB | 0 |
| live-query | 1000 | 10/s | 585 ms | 9599 | 968.7 | 9539 | 100% | 63 / 151 / 232 ms | 171 ms | 108% | 22 ms | 990 | 22.6 / 23.4 MB | 146.9 MB | 12.2 KB | 0 |
| live-query | 1000 | 100/s | 681 ms | 9254 | 92.8 | 9188 | 100% | 57 / 112 / 149 ms | 223 ms | 118% | 13 ms | 990 | 22.6 / 23.4 MB | 138.2 MB | 12.2 KB | 0 |
| live-query | 10000 | 10/s | 2391 ms | 8531 | 862.2 | 7867 | 100% | 552 / 1571 / 1809 ms | 2031 ms | 108% | 19 ms | 9990 | 113.9 / 124.6 MB | 560.1 MB | 10.6 KB | 0 |
| live-query | 10000 | 100/s | 2407 ms | 10492 | 105.2 | 9827 | 100% | 513 / 1027 / 1199 ms | 1936 ms | 117% | 15 ms | 9990 | 113.9 / 124.2 MB | 445.7 MB | 10.6 KB | 0 |

Every client is served in every run. With 20 distinct parameters, 10,000 clients cost 1 to 12
queries per write, 145 to 200 ms latency at the median, 83 MB of heap. With one parameter per
client, the database is the limit (about 9,000 queries/s) but every client is served, 510 to
550 ms at the median at 10,000 clients, against nothing delivered with async memos. 10,000
distinct queries connect in 2.4 s: `live()` reads a live query's state directly, never a pending
promise (10,000 pending first values form one Solid lane: 30 to 35 s, see `repro/`).

## Reading

**Shared query: the database load does not depend on the number of clients.** One query per
write at most, fewer under load (batching): 3 queries/s for 10,000 clients. The limit is the
server's fan-out, about 30,000 values delivered per second on one core here. Past it, clients
skip intermediate values and get the latest (it is a live value, not a log): at 10,000 clients
each still gets about 3 updates/s, 350 ms after the commit at the median.

**Per-client async memos collapse, and the database is not the cause.** From 1,000 clients,
clients get nothing while writes go on (served 0%), even with 20 distinct parameters. The
queue of superseded queries reaches 900,000 and the heap 1.7 GB. Two causes:

1. Solid 2 holds the values of async memos invalidated together until all of them settle (a
   "lane"), at a cost that grows faster than their number. In `solid-async.ts`, without a
   database, 3,000 memos invalidated every 100 ms deliver one value each in 5 s, the event loop
   blocked 7 s; 70% of the CPU goes to `laneSeam` and `blockedBy`. Separate signals, or one
   flush per memo, do not change it.
2. A memo invalidated again while its query runs re-runs at once and drops the result in
   flight: under steady writes, it never delivers. The superseded query is not cancelled.

Gating re-runs (`gated`) fixes the second cause only: 8 to 70 times fewer queries and a bounded
heap (140 MB at 10,000 clients), but the clients still starve. Grouping (`grouped`) cuts the
queries to one per distinct parameter, and starves the same way past 1,000 clients.

**Without async memos, it holds.** With the query outside Solid and the result in a plain
signal (`sync`), every client is served in every run, the heap stays under 135 MB, and the
queries per write drop as writes speed up (changes merged while a query runs). With one
parameter per client the database stays the limit: at 10,000 clients each write still costs
thousands of queries, 3.6 s latency at the median. With 20 distinct parameters and grouping
(`sync-grouped`), 10,000 clients cost 1 to 10 queries per write, 150 to 180 ms latency at the
median, 300 to 400 ms at p99: better than the single shared memo, whose fan-out goes through
one async memo.

**Memory: 7 to 25 KB of heap per subscription** (a Solid root, its memo or effect, and the
`live` iterator). 10,000 subscriptions: 80 to 130 MB of heap, 200 to 500 MB RSS, steady under
load (except the async per-client collapse above).

**Connecting** 10,000 clients at once queues 10,000 first queries (20 s here) with async memos;
1 to 3 s with `sync`, which runs them one at a time per client, and the shared scenario needs a
single query.

## Patches

`src/patches.ts` (no database, a few seconds per line): what `live(fn, { key: "id" })` sends against whole
values, for a list of 1,000 posts (245 KB of JSON: title, author, status, tags, dates), 20 updates per
change. `projection`: a keyed `createProjection` (unchanged rows keep their reference); `fresh rows`:
new objects each time, as a query returns them.

```bash
pnpm --filter @reactivly/bench patches [rows] [updates]
```

| change                | read       | whole value | patch  | saved | server time per update (whole / patch) |
| --------------------- | ---------- | ----------- | ------ | ----- | -------------------------------------- |
| update 1 row          | projection | 244.6 KB    | 317 B  | 99.9% | 21 / 28 ms                             |
| update 1 row          | fresh rows | 244.6 KB    | 317 B  | 99.9% | 3.8 / 8.7 ms                           |
| insert 1 row          | projection | 244.6 KB    | 340 B  | 99.9% | 170 / 173 ms                           |
| insert 1 row          | fresh rows | 244.6 KB    | 340 B  | 99.9% | 3.9 / 7.2 ms                           |
| delete 1 row          | projection | 244.7 KB    | 341 B  | 99.9% | 170 / 198 ms                           |
| delete 1 row          | fresh rows | 244.7 KB    | 341 B  | 99.9% | 4.6 / 8.7 ms                           |
| update 10 rows        | projection | 244.6 KB    | 2.5 KB | 99.0% | 22 / 30 ms                             |
| update 10 rows        | fresh rows | 244.6 KB    | 2.5 KB | 99.0% | 4.1 / 6.7 ms                           |
| move 1 row to the top | projection | 244.6 KB    | 4.1 KB | 98.3% | 19 / 21 ms                             |
| move 1 row to the top | fresh rows | 244.6 KB    | 4.1 KB | 98.3% | 4.3 / 7.8 ms                           |
| reverse the order     | projection | 244.6 KB    | 3.9 KB | 98.4% | 162 / 150 ms                           |
| reverse the order     | fresh rows | 244.6 KB    | 3.9 KB | 98.4% | 4.6 / 7.0 ms                           |

Same machine, December 2026. Server time includes reading the value (projection: `deep` and
`snapshot`), `JSON.stringify` and, with patches, the copy of what was sent and the comparison
of rows by content. Single runs: expect noise of a few ms.

**Patches cut what goes on the wire by 98 to 99.9%** as long as few rows change, whatever the
reading. A reordering sends the keys of the whole list (about 4 KB here for 1,000 numeric ids).
**The server spends a few ms more** (3 to 5 ms per update of 1,000 rows): `live` keeps a deep copy of
what it sent, so that rows mutated in place are still seen as changed, and compares every row by
content. The times above are from 0.4.0, which copied the whole list each time; only the rows that
changed are copied since. **Keyed projections are costly here** (20 to 200 ms per update of 1,000 rows, against
4 to 9 ms for fresh rows): Solid's reconciliation, deep
tracking and snapshot, not the patch. For a list read from a database, `createLiveQuery` with
`key` on `live` gives the same patches without a projection.
