// Solid only, no database: N async memos, each in its own root, read through `live`, all
// invalidated by one signal (as per-client queries reading the same table are). Each compute
// awaits `delay` ms, standing for a fast query. Measures, while the signal changes every
// `interval` ms: values delivered, CPU, event loop delay.
//
//   tsx src/solid-async.ts 100,1000,3000 100 2 shared|independent
//   independent: each memo reads its own signal, all set at the same time (one flush).
//   flush: each memo reads its own signal, each set in its own flush.
//   signal: no async memo. An effect runs the compute outside Solid and writes the result to a
//   plain signal, which the client reads (through an async memo until the first value).
//   signal-sync: the same, the client reads the plain signal (undefined until the first value).
import { monitorEventLoopDelay } from "node:perf_hooks";
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush,
  type Accessor,
  type Setter,
} from "@solidjs/signals";
import { liveStream } from "@reactivly/core";

const sizes = (process.argv[2] ?? "100,1000,3000").split(",").map(Number);
const interval = Number(process.argv[3] ?? 100);
const delay = Number(process.argv[4] ?? 2);
const mode = process.argv[5] ?? "shared";
const seconds = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const n of sizes) {
  const sources: [Accessor<number>, Setter<number>][] = [];
  const source = createSignal(0);
  const memos: Accessor<number>[] = [];
  for (let i = 0; i < n; i++) {
    const [read] =
      mode === "shared" || mode.startsWith("signal")
        ? source
        : (sources[i] = createSignal(0));
    if (mode.startsWith("signal")) {
      memos.push(
        createRoot(() => {
          const [value, setValue] = createSignal<number | undefined>(undefined);
          let run = 0;
          createEffect(
            () => read(),
            (v) => {
              const mine = ++run;
              void sleep(delay).then(() => mine === run && setValue(v));
            },
          );
          // Pending until the first result, like the async memo.
          if (mode === "signal-sync") return value as Accessor<number>;
          return createMemo(
            async () => value() ?? new Promise<number>(() => {}),
          );
        }),
      );
      continue;
    }
    memos.push(
      createRoot(() =>
        createMemo(
          async () => {
            const v = read();
            await sleep(delay);
            return v;
          },
          { lazy: true },
        ),
      ),
    );
  }
  let delivered = 0;
  let firstValues = 0;
  let measuring = false;
  const ctrl = new AbortController();
  const done = memos.map((memo) =>
    (async () => {
      let first = true;
      for await (const s of liveStream(memo, { signal: ctrl.signal })) {
        if (s.status !== "ready" || s.refreshing || s.value === undefined)
          continue;
        if (first) {
          first = false;
          firstValues++;
        } else if (measuring) delivered++;
      }
    })(),
  );
  const t = performance.now();
  while (firstValues < n && performance.now() - t < 60_000) await sleep(5);
  const connectMs = performance.now() - t;

  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  measuring = true;
  let bumps = 0;
  while (performance.now() - t0 < seconds * 1000) {
    bumps++;
    if (mode === "shared" || mode.startsWith("signal")) source[1](bumps);
    else if (mode === "flush")
      for (const [, set] of sources) {
        set(bumps);
        flush();
      }
    else for (const [, set] of sources) set(bumps);
    await sleep(interval);
  }
  const ms = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  measuring = false;
  loop.disable();
  ctrl.abort();
  await Promise.race([Promise.all(done), sleep(5000)]);
  console.log(
    `${mode} n=${n} every ${interval} ms, compute ${delay} ms: connect ${Math.round(connectMs)} ms, ` +
      `delivered ${delivered} of ${bumps * n} (${Math.round((delivered / (bumps * n)) * 100)}%), ` +
      `CPU ${Math.round(((cpu.user + cpu.system) / 1000 / ms) * 100)}%, loop p99 ${Math.round(loop.percentile(99) / 1e6)} ms`,
  );
}
process.exit(0);
