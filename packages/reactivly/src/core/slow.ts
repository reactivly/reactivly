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
  /** The shortest queue of each client since it went above `max`, and when it was seen. */
  let late = new Map<SlowSocket, { amount: number; at: number }>();
  const timer = setInterval(() => {
    const now = performance.now();
    const still: typeof late = new Map();
    for (const client of clients) {
      const amount = client.bufferedAmount;
      if (amount <= max) continue;
      const before = late.get(client);
      if (!before || amount < before.amount) still.set(client, { amount, at: now });
      else if (now - before.at < grace) still.set(client, before);
      else client.terminate();
    }
    late = still; // forgets the clients that caught up or left
  }, interval);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
