// One load scenario, in a fresh process (run with --expose-gc): N clients subscribed with `live`,
// exactly as a tRPC or oRPC procedure does, without the transport. Prints one JSON line of metrics.
//
// - "shared": one global lazy memo, read by every client (the `itemCount` pattern).
// - "per-client": one root per client with its own parametrized query (the session `posts`
//   pattern). Every change to the table re-runs every client's query.
// - "keyed": the same per-client query, invalidated by its own channel: a row trigger notifies
//   items_<owner>, so a write re-runs only the queries of that owner.
// Prototypes, on the per-client query (invalidated by the whole table):
// - "grouped": identical queries (same SQL, same parameters, same table version) share one run.
// - "gated": automatic debounce. A reader is not re-run while its query is in flight; the
//   changes that arrive meanwhile make one re-run, as soon as it returns.
// - "grouped-gated": both.
// - "live-query": `createLiveQuery` from the library, declared at module level: one query per
//   distinct owner, shared by its readers, never dropped, changes merged (what sync-grouped
//   prototyped).
// - "sync", "sync-grouped": no async memo. Solid 2 holds the values of the async memos invalidated
//   together until all of them settle (one "lane"), at a cost that grows faster than their number:
//   with many readers, nothing is delivered. Here an effect runs the query outside Solid, one at a
//   time per reader (the changes that arrive meanwhile make one more run), and writes the rows to
//   a plain signal. "sync-grouped" also shares identical queries.
// `groups`: how many distinct parameter values the clients use (client i reads owner i % groups).
import { fork } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  type Accessor,
} from "@solidjs/signals";
import pg from "pg";
import { createLiveQuery, liveStream } from "@reactivly/core";
import { channelFor, createPgListener } from "@reactivly/core/pg";

export interface ScenarioConfig {
  url: string;
  scenario:
    | "shared"
    | "per-client"
    | "keyed"
    | "grouped"
    | "gated"
    | "grouped-gated"
    | "sync"
    | "sync-grouped"
    | "live-query";
  clients: number;
  groups: number;
  writes: number; // per second
  seconds: number;
  batch?: number;
}

const config = JSON.parse(process.argv[2]!) as ScenarioConfig;
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run with --expose-gc");

type Row = { id: number; ts: string };

const memory = () => {
  gc();
  gc();
  const m = process.memoryUsage();
  return {
    rss: m.rss,
    heap: m.heapUsed,
    external: m.external + m.arrayBuffers,
  };
};

/* ---------- Server ---------- */

const pool = new pg.Pool({ connectionString: config.url, max: 10 });
let queries = 0;
const query = async (text: string, params: unknown[] = []) => {
  queries++;
  return (await pool.query<Row>(text, params)).rows;
};
let maxWaiting = 0;
const waiting = setInterval(
  () => (maxWaiting = Math.max(maxWaiting, pool.waitingCount)),
  20,
);

await query("SELECT 1"); // warm the pool and the driver before the baseline
const baseline = memory();

const listener = createPgListener({
  connectionString: config.url,
  batch: config.batch,
});
const items$ = listener.table("items");

const shared = createMemo(
  async () => {
    items$();
    return query("SELECT id, ts FROM items ORDER BY id DESC LIMIT 20");
  },
  { lazy: true },
);

/** The table's change counter: the accessor `items$` reads, as a number. */
const itemsVersion = listener.channel(channelFor("items"));

/* Prototype 1: identical queries of the same table version share one run. */
const runs = new Map<string, Promise<Row[]>>();
let runsVersion = -1;
function grouped(version: number, text: string, params: unknown[]) {
  if (version < runsVersion) return query(text, params); // a late reader of an older version
  if (version > runsVersion) {
    runs.clear(); // results of an older version are never reused
    runsVersion = version;
  }
  const key = `${text}\0${JSON.stringify(params)}`;
  let run = runs.get(key);
  if (!run) {
    run = query(text, params);
    run.catch(() => runs.get(key) === run && runs.delete(key));
    runs.set(key, run);
  }
  return run;
}

/* Prototype 2: the version a reader sees moves only while it has no query in flight. */
function gate(source: Accessor<number>) {
  const [seen, setSeen] = createSignal(untrackedValue(source), {
    equals: false,
  });
  let latest = untrackedValue(source);
  let busy = false;
  createEffect(
    () => source(),
    (version) => {
      latest = version;
      if (!busy) setSeen(version);
    },
  );
  return {
    seen,
    /** Wraps one run of the reader: the next version is released when it settles. */
    async run<T>(version: number, fn: () => Promise<T>) {
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
        // After the value reaches the reader, not before: re-running now would discard it.
        if (latest !== version) setTimeout(() => !busy && setSeen(latest), 0);
      }
    },
  };
}
function untrackedValue(source: Accessor<number>) {
  try {
    return source();
  } catch {
    return 0; // not computed yet
  }
}

const QUERY =
  "SELECT id, ts FROM items WHERE owner = $1 ORDER BY id DESC LIMIT 20";

/** The rows of a reader, as a plain signal: undefined until the first result. */
function syncReader(
  owner: number,
  grouping: boolean,
): Accessor<Row[] | undefined> {
  return createRoot(() => {
    const [rows, setRows] = createSignal<Row[] | undefined>(undefined, {
      equals: false,
    });
    let running = false;
    let next: number | undefined;
    const run = (version: number) => {
      running = true;
      const result = grouping
        ? grouped(version, QUERY, [owner])
        : query(QUERY, [owner]);
      result
        .then(setRows, () => errors++)
        .finally(() => {
          running = false;
          if (next !== undefined) {
            const v = next;
            next = undefined;
            run(v);
          }
        });
    };
    createEffect(
      () => itemsVersion(),
      (version) => {
        if (running) next = version;
        else run(version);
      },
    );
    return rows;
  });
}

/** The library's live query: declared once, read by every client with its owner. */
const itemsOf = createLiveQuery(async (owner: number) => {
  items$(); // the table, read before the first await
  return query(QUERY, [owner]);
});

function perClient(owner: number, mode: ScenarioConfig["scenario"]) {
  if (mode === "live-query") return () => itemsOf(owner);
  if (mode === "sync" || mode === "sync-grouped")
    return syncReader(owner, mode === "sync-grouped") as Accessor<Row[]>;
  return createRoot(() => {
    if (mode === "keyed") {
      const changes = listener.channel(`items_${owner}`);
      return createMemo(
        async () => {
          changes();
          return query(QUERY, [owner]);
        },
        { lazy: true },
      );
    }
    const gated = mode === "gated" || mode === "grouped-gated";
    const grouping = mode === "grouped" || mode === "grouped-gated";
    const g = gated ? gate(itemsVersion) : undefined;
    return createMemo(
      async () => {
        const version = g ? g.seen() : itemsVersion();
        const run = () =>
          grouping ? grouped(version, QUERY, [owner]) : query(QUERY, [owner]);
        return g ? g.run(version, run) : run();
      },
      { lazy: true },
    );
  });
}

/* ---------- Clients ---------- */

// Commit → update latency, in ms, as a histogram (millions of samples at high load).
const latency = new Uint32Array(60_001);
let samples = 0;
let measuring = false;
let updates = 0;
/** Fresh values per client during the run: a client with none was starved. */
const servedClients = new Uint32Array(config.clients);
let errors = 0;
let ready = 0;
const ctrl = new AbortController();

function subscribe(source: Accessor<Row[]>, client: number) {
  let lastSeen = Infinity; // first value: the baseline, not a change
  let first = true;
  return (async () => {
    for await (const state of liveStream(source, { signal: ctrl.signal })) {
      if (state.status === "error") errors++;
      if (state.status !== "ready" || state.value === undefined) continue;
      if (first) {
        first = false;
        ready++;
        lastSeen = state.value[0]?.id ?? 0;
        continue;
      }
      if (state.refreshing) continue; // the previous value, while the new one is computed
      updates++;
      if (measuring) servedClients[client]!++;
      const now = Number(process.hrtime.bigint() / 1_000_000n); // the writer's clock
      for (const row of state.value) {
        if (row.id <= lastSeen) break;
        if (measuring) {
          latency[Math.min(60_000, Math.max(0, now - Number(row.ts)))]!++;
          samples++;
        }
      }
      lastSeen = Math.max(lastSeen, state.value[0]?.id ?? 0);
    }
  })();
}

const percentile = (p: number) => {
  if (samples === 0) return null;
  let target = Math.ceil(samples * p);
  for (let ms = 0; ms < latency.length; ms++)
    if ((target -= latency[ms]!) <= 0) return ms;
  return 60_000;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const connectStart = performance.now();
const done: Promise<void>[] = [];
for (let i = 0; i < config.clients; i++)
  done.push(
    subscribe(
      config.scenario === "shared"
        ? shared
        : perClient(i % config.groups, config.scenario),
      i,
    ),
  );
while (ready < config.clients) {
  if (performance.now() - connectStart > 120_000)
    throw new Error(`only ${ready} clients ready after 120 s`);
  await sleep(5);
}
const connectMs = performance.now() - connectStart;
await sleep(500); // LISTEN is set up
const connected = memory();

/* ---------- Load ---------- */

const writer = fork(
  new URL("./writer.ts", import.meta.url),
  [
    config.url,
    String(config.writes),
    String(config.seconds),
    String(config.groups),
  ],
  {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  },
);
// The window opens when the writer is connected (its own start-up is not part of the load).
await new Promise((r) => writer.once("message", r));
const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
const queriesBefore = queries;
const updatesBefore = updates;
const cpuBefore = process.cpuUsage();
const t0 = performance.now();
measuring = true;
let writerOut = "";
writer.stdout!.on("data", (d) => (writerOut += d));
await new Promise((r) => writer.on("exit", r));
const written = (JSON.parse(writerOut.trim()) as { written: number }).written;

const windowMs = performance.now() - t0;
const cpu = process.cpuUsage(cpuBefore);
const loadQueries = queries - queriesBefore;
const loadUpdates = updates - updatesBefore;
loop.disable();
const loaded = memory();

// Drain: how long until the last write reaches its clients once writes stop.
const drainStart = performance.now();
let lastQueries = queries;
let quiet = 0;
while (performance.now() - drainStart < 30_000 && quiet < 300) {
  await sleep(50);
  quiet = queries === lastQueries && pool.waitingCount === 0 ? quiet + 50 : 0;
  lastQueries = queries;
}
const drainMs = Math.max(0, performance.now() - drainStart - quiet);
measuring = false;

ctrl.abort();
await Promise.race([Promise.all(done), sleep(5000)]);
clearInterval(waiting);
await listener.close();
await pool.end();

const mb = (n: number) => Math.round((n / 1024 / 1024) * 10) / 10;
console.log(
  JSON.stringify({
    ...config,
    url: undefined,
    written,
    writesPerSec: Math.round(written / (windowMs / 1000)),
    connectMs: Math.round(connectMs),
    queriesPerSec: Math.round(loadQueries / (windowMs / 1000)),
    queriesPerWrite: written
      ? Math.round((loadQueries / written) * 10) / 10
      : null,
    updatesPerSec: Math.round(loadUpdates / (windowMs / 1000)),
    servedPercent:
      Math.round(
        (servedClients.filter((n) => n > 0).length / config.clients) * 1000,
      ) / 10,
    latency: {
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: percentile(1),
      samples,
    },
    drainMs: Math.round(drainMs),
    cpuPercent: Math.round(((cpu.user + cpu.system) / 1000 / windowMs) * 100),
    eventLoopP99Ms: Math.round(loop.percentile(99) / 1e6),
    poolMaxWaiting: maxWaiting,
    memoryMB: {
      baselineHeap: mb(baseline.heap),
      connectedHeap: mb(connected.heap),
      loadedHeap: mb(loaded.heap),
      connectedRss: mb(connected.rss),
      loadedRss: mb(loaded.rss),
    },
    heapPerClientKB:
      Math.round((connected.heap - baseline.heap) / config.clients / 102.4) /
      10,
    errors,
  }),
);
process.exit(0);
