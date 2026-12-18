/** What a session must provide: typically the object returned by a `createRoot`. */
export interface Disposable {
  dispose(): void;
}

export interface SessionsOptions {
  /** How long a session with no active request stays alive, in ms. Defaults to 60 000. */
  ttl?: number;
}

export interface Sessions<S extends Disposable> {
  /**
   * The session for `id`, created on first use, kept alive until `signal` aborts.
   * Pass the request's signal: a subscription holds its session for as long as it streams,
   * a mutation for as long as it runs.
   */
  hold(id: string, signal: AbortSignal): S;
  /** The session for `id`, created on first use. Resets its idle delay when nothing holds it. */
  get(id: string): S;
  /** Disposes the session now, whatever holds it (e.g. on logout). */
  delete(id: string): void;
  /** Disposes every session. */
  clear(): void;
  readonly size: number;
}

interface Entry<S> {
  session: S;
  holds: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Sessions identified by an id (a cookie, a token) instead of a connection, for transports
 * where one client makes several requests (SSE, HTTP mutations) or reconnects (WebSocket).
 * A session lives while a request holds it, then `ttl` ms more.
 *
 * ```ts
 * const sessions = createSessions(() =>
 *   createRoot((dispose) => {
 *     const [user, setUser] = createSignal<string | null>(null);
 *     return { user, setUser, dispose };
 *   })
 * );
 * // per request:
 * const session = sessions.hold(sessionIdFromCookie, request.signal);
 * ```
 */
export function createSessions<S extends Disposable>(
  create: (id: string) => S,
  options: SessionsOptions = {}
): Sessions<S> {
  const { ttl = 60_000 } = options;
  const entries = new Map<string, Entry<S>>();

  const dispose = (id: string) => {
    const entry = entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entries.delete(id);
    entry.session.dispose();
  };

  const scheduleIdle = (id: string, entry: Entry<S>) => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entries.get(id) === entry && entry.holds === 0) dispose(id);
    }, ttl);
    // Do not keep a Node process alive for an idle session.
    (entry.timer as { unref?: () => void }).unref?.();
  };

  const ensure = (id: string): Entry<S> => {
    let entry = entries.get(id);
    if (!entry) {
      entry = { session: create(id), holds: 0, timer: undefined };
      entries.set(id, entry);
    }
    return entry;
  };

  return {
    hold(id, signal) {
      const entry = ensure(id);
      if (signal.aborted) {
        if (entry.holds === 0) scheduleIdle(id, entry);
        return entry.session;
      }
      entry.holds++;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      signal.addEventListener(
        "abort",
        () => {
          entry.holds--;
          if (entry.holds === 0 && entries.get(id) === entry) scheduleIdle(id, entry);
        },
        { once: true }
      );
      return entry.session;
    },
    get(id) {
      const entry = ensure(id);
      if (entry.holds === 0) scheduleIdle(id, entry);
      return entry.session;
    },
    delete: dispose,
    clear() {
      for (const id of [...entries.keys()]) dispose(id);
    },
    get size() {
      return entries.size;
    },
  };
}
