# Load test: database → server

Measures the part reactivly owns: from a database commit to the value each subscription gets,
and what the server spends on it (queries, CPU, memory). Clients are simulated in the server
process with `live()`, exactly as a tRPC or oRPC procedure subscribes, without the transport:
serialization and the socket depend on the web server and the protocol.

```bash
pnpm --filter @reactivly/bench load                                  # default matrix (about 20 min)
pnpm --filter @reactivly/bench load shared,keyed 1000,10000 10,100 15
#                                   scenarios    clients     writes/s seconds
```

A throwaway Postgres starts (no Docker). Each configuration runs in a fresh Node process
(`--expose-gc`, for clean memory figures). A separate process writes the load: rows of
`items(id, owner, ts)`, spread over one owner per client, each stamped with its send time.

## Scenarios

| Scenario | Server code | A write re-runs |
|---|---|---|
| `shared` | One global lazy memo, read by every client (the `itemCount` pattern): `SELECT … ORDER BY id DESC LIMIT 20` | 1 query |
| `per-client` | One root per client with its own query, invalidated by the table (the session `posts` pattern): `… WHERE owner = $1` | 1 query **per client** |
| `keyed` | The same per-client query, invalidated by its own channel: a row trigger notifies `items_<owner>`, the client reads `listener.channel(\`items_${owner}\`)` | the queries of that owner only |

## Columns

- **connect**: time for every client to get its first value (all connect at once).
- **queries/s**, **queries/write**: queries the server sent during the run. Batching (10 ms) can make it less than 1 per write.
- **updates/s**: new values delivered to clients, all clients together.
- **latency**: commit → value in the client, per written row and per client that sees it.
- **drain**: once writes stop, time until the server is idle.
- **CPU**: of the server process, 100% = one core. **loop p99**: event loop delay (Windows timers add about 15 ms).
- **pool wait**: most queries queued for the 10 pool connections.
- **heap/client**: heap after connecting, minus the heap before, per client.

## Results

11th Gen Intel Core i5-1135G7 (4 cores, 8 threads), 15 GB, Windows 11, Node 26.15, PostgreSQL 19.0
embedded, 15 s per run, December 2026.

| scenario | clients | writes | connect | queries/s | queries/write | updates/s | latency p50 / p95 / p99 | drain | CPU | loop p99 | pool wait | heap (connected / loaded) | RSS | heap/client | errors |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| shared | 100 | 10/s | 24 ms | 10 | 1 | 991 | 23 / 39 / 45 ms | 53 ms | 12% | 26 ms | 0 | 11.9 / 13.3 MB | 76.1 MB | 12.8 KB | 0 |
| shared | 100 | 100/s | 22 ms | 56 | 0.6 | 5562 | 8 / 25 / 31 ms | 76 ms | 42% | 25 ms | 0 | 11.9 / 13.7 MB | 77.7 MB | 13 KB | 0 |
| shared | 1000 | 10/s | 91 ms | 10 | 1 | 9910 | 54 / 74 / 85 ms | 86 ms | 41% | 36 ms | 0 | 18.5 / 20.7 MB | 131.5 MB | 8.1 KB | 0 |
| shared | 1000 | 100/s | 79 ms | 31 | 0.3 | 31391 | 37 / 132 / 386 ms | 70 ms | 98% | 85 ms | 0 | 18.5 / 21 MB | 140.2 MB | 8.1 KB | 0 |
| shared | 10000 | 10/s | 957 ms | 3 | 0.3 | 31237 | 354 / 548 / 621 ms | 294 ms | 114% | 390 ms | 0 | 81.8 / 94.6 MB | 350.6 MB | 7.3 KB | 0 |
| shared | 10000 | 98/s | 1070 ms | 3 | 0 | 30079 | 310 / 410 / 452 ms | 411 ms | 115% | 364 ms | 0 | 81.8 / 94.7 MB | 396.2 MB | 7.3 KB | 0 |
| per-client | 100 | 10/s | 351 ms | 992 | 100 | 992 | 35 / 54 / 68 ms | 80 ms | 28% | 24 ms | 90 | 12.8 / 14.1 MB | 93 MB | 22.1 KB | 0 |
| per-client | 100 | 100/s | 358 ms | 6194 | 62.1 | 2827 | 28 / 373 / 676 ms | 83 ms | 89% | 18 ms | 610 | 12.8 / 14.8 MB | 125.7 MB | 22.1 KB | 0 |
| per-client | 1000 | 10/s | 502 ms | 9900 | 1000 | 0 | 8438 / 15132 / 15733 ms | 892 ms | 110% | 60 ms | 3067 | 20.9 / 24.7 MB | 151.8 MB | 10.5 KB | 0 |
| per-client | 1000 | 99/s | 512 ms | 32985 | 331.6 | 0 | null / null / null ms | 30030 ms | 123% | 40 ms | 481428 | 20.9 / 901.4 MB | 1022.6 MB | 10.5 KB | 0 |
| per-client | 10000 | 10/s | 18791 ms | 53764 | 5503.4 | 0 | null / null / null ms | 30065 ms | 158% | 245 ms | 817915 | 96 / 1600.2 MB | 1866.5 MB | 8.7 KB | 0 |
| per-client | 10000 | 97/s | 18979 ms | 47325 | 487.3 | 0 | null / null / null ms | 30046 ms | 161% | 591 ms | 738337 | 96 / 1435.5 MB | 1855 MB | 8.7 KB | 0 |
| keyed | 100 | 10/s | 477 ms | 10 | 1 | 10 | 12 / 16 / 34 ms | 44 ms | 3% | 24 ms | 90 | 13.1 / 13.9 MB | 74.9 MB | 25.5 KB | 0 |
| keyed | 100 | 100/s | 891 ms | 99 | 1 | 99 | 11 / 14 / 16 ms | 74 ms | 11% | 20 ms | 90 | 13.1 / 14.6 MB | 77.9 MB | 25.6 KB | 0 |
| keyed | 1000 | 10/s | 597 ms | 10 | 1 | 10 | 29 / 32 / 49 ms | 78 ms | 3% | 21 ms | 990 | 23.8 / 24.4 MB | 106.2 MB | 13.5 KB | 0 |
| keyed | 1000 | 100/s | 630 ms | 100 | 1 | 100 | 16 / 17 / 18 ms | 79 ms | 9% | 17 ms | 990 | 23.9 / 26.2 MB | 108.3 MB | 13.5 KB | 0 |
| keyed | 10000 | 10/s | 24125 ms | 10 | 1 | 10 | 19 / 22 / 27 ms | 70 ms | 6% | 22 ms | 9983 | 130.7 / 125.8 MB | 192.6 MB | 12.3 KB | 0 |
| keyed | 10000 | 100/s | 22902 ms | 100 | 1 | 100 | 23 / 24 / 25 ms | 74 ms | 13% | 17 ms | 9990 | 127 / 128.7 MB | 196.3 MB | 11.9 KB | 0 |

## Reading

**Shared query: the database load does not depend on the number of clients.** One query per
write at most, fewer under load (batching): 3 queries/s for 10,000 clients. The limit is the
server's fan-out, about 30,000 values delivered per second on one core here. Past it, clients
skip intermediate values and get the latest (it is a live value, not a log): at 10,000 clients
each still gets about 3 updates/s, 350 ms after the commit at the median.

**Per-client queries invalidated by the whole table do not scale.** Every write re-runs every
client's query: 100 clients × 100 writes/s already make 6,000 queries/s, and from 1,000
clients × 10 writes/s the database cannot keep up. Then two things go wrong:

1. *Starvation*: a client's query is invalidated again before it returns, so the client gets
   nothing until writes stop (0 updates/s during the run, 8 to 15 s latency afterwards).
2. *Unbounded memory*: a superseded query is not cancelled, it waits in the pool queue and runs
   anyway. The queue reaches 800,000 queries and the heap 1.6 GB.

**Keyed channels fix it.** With one channel per owner, a write re-runs only the queries that can
change: 1 query per write, about 20 ms latency, 13% CPU at 10,000 clients and 100 writes/s.

**Memory: 7 to 25 KB of heap per subscription** (a Solid root, its memo and the `live`
iterator). 10,000 subscriptions: 80 to 130 MB of heap, 200 to 400 MB RSS, steady under load
(except the per-client collapse above).

**Connecting** 10,000 clients at once queues 10,000 first queries (20 s here) in the per-client
scenarios; the shared one needs a single query.
