// Minimal reproduction, @solidjs/signals only. N async memos, each in its own root, read by an
// effect that also asks `isPending` (as a UI shows a stale indicator), all depending on one
// signal. One write to the signal: how long until every effect has the new value?
//
//   node lanes.mjs                    # with isPending
//   node lanes.mjs no-pending         # the same effects without isPending, for comparison
//   node lanes.mjs 250,500,1000,2000
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush,
  isPending,
} from "@solidjs/signals";

const withPending = !process.argv.includes("no-pending");
const sizes = (process.argv.find((a) => /^\d/.test(a)) ?? "250,500,1000,2000")
  .split(",")
  .map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const n of sizes) {
  const [source, setSource] = createSignal(0);
  let current = 0; // effects that have the latest value, not pending
  const disposers = [];
  for (let i = 0; i < n; i++)
    createRoot((dispose) => {
      disposers.push(dispose);
      const value = createMemo(async () => {
        const v = source();
        await sleep(1); // any async work: a query, a fetch
        return v;
      });
      createEffect(
        () =>
          withPending
            ? { v: value(), pending: isPending(() => value()) }
            : { v: value(), pending: false },
        ({ v, pending }) => {
          if (v === source() && !pending) current++;
        },
      );
    });

  const settle = async (expected) => {
    const t = performance.now();
    while (current < expected) {
      flush();
      await sleep(0);
      if (performance.now() - t > 120_000) return Infinity;
    }
    return performance.now() - t;
  };

  const initial = await settle(n);
  current = 0;
  const cpu = process.cpuUsage();
  setSource(1); // one write
  const update = await settle(n);
  const { user, system } = process.cpuUsage(cpu);
  console.log(
    `${withPending ? "isPending   " : "no isPending"} n=${String(n).padStart(5)}: first values ${Math.round(initial)} ms, ` +
      `one update ${Math.round(update)} ms (CPU ${Math.round((user + system) / 1000)} ms)`,
  );
  for (const d of disposers) d();
}
