# One write re-settling N async memos read with `isPending` costs O(N²)

## Summary

N async memos, each in its own root and read by an effect that also asks `isPending`, all
depending on one signal. After one write to that signal, the time until every effect has the new
value grows quadratically with N: 0.1 s at 2,000 memos, 0.5 s at 4,000, 3.1 s at 8,000. Without
`isPending`, the same update stays under 60 ms up to 8,000 memos. The profile is dominated by `laneSeam` and
`blockedBy`.

## Reproduction

`@solidjs/signals` only, plain Node ESM: [`lanes.mjs`](lanes.mjs).

```js
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush,
  isPending,
} from "@solidjs/signals";

const [source, setSource] = createSignal(0);
for (let i = 0; i < n; i++)
  createRoot(() => {
    const value = createMemo(async () => {
      const v = source();
      await sleep(1); // any async work: a query, a fetch
      return v;
    });
    createEffect(
      () => ({ v: value(), pending: isPending(() => value()) }),
      ({ v, pending }) => {
        /* count effects with the latest value, not pending */
      },
    );
  });

setSource(1); // one write: time until every effect has { v: 1, pending: false }
```

```bash
npm install @solidjs/signals@2.0.5
node lanes.mjs                # with isPending
node lanes.mjs no-pending     # same effects without isPending
```

## Results

One write, time until all N effects have the new value:

|     N | without `isPending` | with `isPending` | CPU (with) |
| ----: | ------------------: | ---------------: | ---------: |
|   250 |                9 ms |            17 ms |      47 ms |
|   500 |                4 ms |            15 ms |      47 ms |
| 1,000 |               11 ms |            25 ms |      46 ms |
| 2,000 |               17 ms |           114 ms |     188 ms |
| 4,000 |               49 ms |           526 ms |     578 ms |
| 8,000 |               57 ms |         3,077 ms |   3,188 ms |

Doubling N multiplies the update time by about 4.6 to 5.8. The first values (initial load) stay
fast: 54 ms at 8,000.

Self time, N = 4,000 (`node --cpu-prof`):

|       |                                |
| ----: | ------------------------------ |
| 32.7% | `laneSeam` (lanes.js:650)      |
| 16.9% | `blockedBy` (scheduler.js:404) |
|  7.5% | anonymous (lanes.js:661)       |
|  3.2% | `recompute` (core.js:122)      |

## Context

We use `@solidjs/signals` on a server: each client subscription reads a live query through a
loading boundary and `isPending`, to send `{ value, refreshing }`. Thousands of subscriptions
then depend on the same table. Under steady writes, once one update costs more than the interval
between writes, no subscription receives a value anymore. In a browser N is usually small: below
about 1,000 memos the cost does not show (17 to 25 ms here).

The behavior itself (a lane holding the values until it settles) is expected; the question is the
cost. Is it known, and is it expected to grow with the square of the memos invalidated together?

## Environment

`@solidjs/signals` 2.0.5, Node 26.15, Windows 11, Intel Core i5-1135G7.
