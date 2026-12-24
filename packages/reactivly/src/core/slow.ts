/** What {@link dropSlowClients} needs of a WebSocket: those of `ws` have it. */
export interface SlowSocket {
  /** Bytes accepted by `send()` and not sent yet. */
  readonly bufferedAmount: number;
  /** Closes the connection now, without waiting for the client. */
  terminate(): void;
}

export interface DropSlowClientsOptions {
  /** Bytes a client may leave waiting. Defaults to 512 KB. */
  max?: number;
  /** How long a client may stay above `max` without catching up, in ms. Defaults to 5000. */
  grace?: number;
  /** Time between two checks, in ms. Defaults to 1000. */
  interval?: number;
}

interface Late {
  /** The shortest queue seen, and when: the client is cut `grace` after it. */
  shortest: number;
  at: number;
  last: number;
  /** The queue went down at the last check. */
  falling: boolean;
  /** The longest queue since the last burst it recovered from, and that of this burst. */
  peak: number;
  highest: number;
}

function follow(before: Late, amount: number, now: number): Late {
  const falling = amount < before.last;
  const next = { ...before, last: amount, falling, peak: Math.max(before.peak, amount) };
  // Going down again after a burst: a new start, unless each burst leaves it higher than before.
  const recovers = falling && before.falling && next.peak <= before.highest;
  if (amount < before.shortest) return { ...next, shortest: amount, at: now };
  return recovers ? { ...next, shortest: amount, at: now, peak: amount, highest: next.peak } : next;
}

/**
 * Closes the connections whose client does not read what it is sent. Over WebSocket, tRPC and
 * oRPC send without waiting: everything a stuck client does not read piles up in the server's
 * memory. A client cut this way reconnects, and starts from a whole, fresh state.
 *
 * ```ts
 * const stop = dropSlowClients(wss.clients); // a live collection: read at each check
 * ```
 *
 * A client above `max` is not cut while its queue goes down: a first list larger than `max`
 * takes time on a slow network, and cutting it would only make the client ask for it again.
 */
export function dropSlowClients(clients: Iterable<SlowSocket>, options: DropSlowClientsOptions = {}): () => void {
  const { max = 512 * 1024, grace = 5000, interval = 1000 } = options;
  let late = new Map<SlowSocket, Late>(); // the clients above `max`
  const timer = setInterval(() => {
    const now = performance.now();
    const still: typeof late = new Map();
    for (const client of clients) {
      const amount = client.bufferedAmount;
      if (amount <= max) continue;
      const before = late.get(client);
      const next = before ? follow(before, amount, now) : { shortest: amount, at: now, last: amount, falling: false, peak: amount, highest: Infinity };
      if (next.at === now || now - next.at < grace) still.set(client, next);
      else client.terminate();
    }
    late = still; // forgets the clients that caught up or left
  }, interval);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
