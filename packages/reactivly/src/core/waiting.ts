// Internal: lets a live query tell the `live()` reading it that it has no value yet. Solid holds
// the effects of a transition until it settles, so `live()` cannot see this through an effect.

let current: (() => void) | undefined;

/** Runs `fn`, calling `onWaiting` if it reads a live query that has no value yet. */
export function withWaiting<T>(onWaiting: () => void, fn: () => T): T {
  const previous = current;
  current = onWaiting;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

/** Called by a live query read before its first value. */
export function reportWaiting(): void {
  current?.();
}
