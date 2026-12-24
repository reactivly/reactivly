import { flush } from "@solidjs/signals";

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits for a condition, however slow the machine. */
export async function until(condition: () => boolean, what = String(condition), ms = 5000) {
  const end = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > end) throw new Error(`Still waiting after ${ms} ms for: ${what}`);
    await tick(5);
  }
  await settle();
}

/** Let timers, microtasks and Solid's queue drain. */
export async function settle(ms = 0) {
  if (ms) await tick(ms);
  for (let i = 0; i < 5; i++) {
    flush();
    await tick();
  }
}
