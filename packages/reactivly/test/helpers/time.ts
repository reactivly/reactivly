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
