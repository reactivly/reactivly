// Internal: what a live query and the `live()` reading it tell each other.
//
// - A live query read by `live()` before its first value returns `undefined` and reports it,
//   instead of returning a pending promise: thousands of reads pending together form one Solid
//   lane, whose cost grows with the square of its size (bench/repro). Throwing instead costs
//   about as much (the error boundary recovers the same way). `live()` sees the report during
//   its compute and sends "loading" instead of the value.
// - A live query for new arguments tells `live()` it has no value yet, so that the client keeps
//   its previous value as "refreshing". Solid holds the effects of a transition until it settles,
//   so `live()` cannot see this through an effect.

let current: (() => void) | undefined;

/**
 * Runs `fn`, calling `onWaiting` if it reads a live query that has no value yet. `undefined`: `fn`
 * is not read by `live()`, whatever is around it.
 */
export function withWaiting<T>(onWaiting: (() => void) | undefined, fn: () => T): T {
  const previous = current;
  current = onWaiting;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

/** Whether the current read comes from `live()`. */
export function insideLive(): boolean {
  return current !== undefined;
}

/** Called by a live query read before its first value. */
export function reportWaiting(): void {
  current?.();
}

const queries = new WeakSet<object>();

/** Remembers a live query, whose arguments must all be its own. */
export function markLiveQuery<Q extends object>(query: Q): Q {
  queries.add(query);
  return query;
}

export const isLiveQuery = (value: object): boolean => queries.has(value);
