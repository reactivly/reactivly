import { flush } from "@solidjs/signals";

export const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

/** Let timers, microtasks and Solid's queue drain. */
export async function settle(ms = 0) {
  if (ms) await tick(ms);
  for (let i = 0; i < 5; i++) {
    flush();
    await tick();
  }
}

/** Waits for a condition, on real timers (sockets, databases). */
export async function until(check: () => boolean, what = "a condition", ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Still waiting for ${what} after ${ms} ms`);
    await tick(5);
  }
}
