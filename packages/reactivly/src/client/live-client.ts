// Follows live subscriptions over any transport: one connection for the page, updates applied in
// order, subscriptions started again when they end.
import type { LiveState, LiveUpdate } from "../core/protocol.js";
import { applyLiveUpdate } from "./apply.js";

/** What a subscription reports to. Pass it as is to tRPC's `subscribe(input, on)`. */
export interface LiveSubscriber<T> {
  /** Aborted when the subscription is no longer wanted. */
  readonly signal: AbortSignal;
  readonly onData: (update: LiveUpdate<T>) => void;
  readonly onError: (error: unknown) => void;
  readonly onComplete: () => void;
}

/** What starts a subscription returns: tRPC's `{ unsubscribe }`, or a stream (oRPC). */
export type LiveSubscription<T> =
  | { unsubscribe(): void }
  | AsyncIterable<LiveUpdate<T>>
  | PromiseLike<AsyncIterable<LiveUpdate<T>>>;

export interface LiveClientRetry {
  /** First delay before starting an ended subscription again, in ms. Defaults to 1000. */
  minDelay?: number;
  /** The delay doubles at each failure in a row, up to this, in ms. Defaults to 30 000. */
  maxDelay?: number;
  /** `false` gives up on this error: the subscription waits for `restart()`. Always retries by default. */
  when?: (error: unknown) => boolean;
}

export interface LiveClientOptions<C> {
  /**
   * Opens the connection shared by every subscription; its result is given to each of them.
   * Called when the first one starts, and after `restart()`. `lost` is for a transport that does
   * not reconnect by itself (a bare WebSocket): call it when the connection is gone, and the
   * subscriptions start again on a new one. tRPC's WebSocket client reconnects: no need there.
   */
  connect: (lost: () => void) => C;
  /** Closes the connection. */
  close?: (connection: C) => unknown;
  /** How long the connection stays open with nothing to follow, in ms. Defaults to 5000. */
  idle?: number;
  /** When a subscription ends (refused, failed, completed by the server), it starts again. */
  retry?: LiveClientRetry;
}

export interface LiveClient<C> {
  /**
   * Follows a live procedure until the returned function is called. `onState` gets whole states,
   * patches applied, and nothing when the content did not change. A subscription that fails gives
   * an `error` state with the last value, then a `ready` one when it is back, even with the same value.
   */
  follow<T>(
    start: (connection: C, on: LiveSubscriber<T>) => LiveSubscription<T>,
    onState: (state: LiveState<T>) => void
  ): () => void;
  /**
   * Starts everything again on a new connection, e.g. when the account changes. The values are
   * forgotten (`loading`), and late answers to the previous subscriptions are ignored.
   */
  restart(): void;
  /** Stops everything and closes the connection. A later `follow` opens a new one. */
  close(): void;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

/** Same content, for plain values and dates. Anything else is only equal to itself. */
function sameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isObject(a) || !isObject(b)) return false;
  const proto = Object.getPrototypeOf(a) as unknown;
  if (proto !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown as unknown[]).length && a.findIndex((v, i) => !sameContent(v, b[i])) < 0; // sees holes
  if (a instanceof Date) return a.getTime() === (b as unknown as Date).getTime();
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameContent(a[k], b[k]));
}

function same(a: unknown, b: unknown): boolean {
  try {
    return sameContent(a, b);
  } catch {
    return false; // a value that contains itself
  }
}

/** The last value of a state, if it has one. */
const valueOf = <T>(state: LiveState<T> | undefined): { value: T } | undefined =>
  state && state.status !== "loading" && "value" in state ? { value: state.value as T } : undefined;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A followed subscription, as the connection sees it. */
interface Follow {
  start(): void;
  halt(): void;
  /** Halts, and forgets the last value. */
  reset(): void;
  /** The connection is gone: what to call for the subscription on now, if it is still the same. */
  losing(): () => void;
}

/** How a subscription ends: no longer wanted, by itself, or with its connection. */
type End = "stopped" | "over" | "lost";

/**
 * Follows live procedures over one shared connection, whatever the transport.
 *
 * ```ts
 * const feed = createLiveClient({
 *   connect: () => {
 *     const socket = createWSClient({ url });
 *     return { socket, api: createTRPCClient<AppRouter>({ links: [wsLink({ client: socket })] }) };
 *   },
 *   close: ({ socket }) => socket.close(),
 * });
 * const stop = feed.follow(({ api }, on) => api.posts.subscribe(undefined, on), (state: LiveState<Post[]>) => render(state));
 * ```
 */
export function createLiveClient<C>(options: LiveClientOptions<C>): LiveClient<C> {
  const { idle = 5000, retry = {} } = options;
  const { minDelay = 1000, maxDelay = 30_000 } = retry;
  const follows = new Set<Follow>();
  let connection: { value: C } | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  // Not at once: the subscriptions stopped just before may still have to tell the server.
  const close = (value: C) =>
    void setTimeout(() => void (async () => options.close?.(value))().catch(() => {}));

  const disconnect = () => {
    clearTimeout(idleTimer);
    const old = connection;
    connection = undefined;
    if (old) close(old.value);
  };

  const connected = (): C => {
    clearTimeout(idleTimer);
    if (connection) return connection.value;
    let gone = false;
    let mine: { value: C } | undefined;
    const value = options.connect(() => {
      gone = true;
      if (!mine || connection !== mine) return;
      disconnect();
      // Each one as it is now: `onState` may stop or restart the next ones.
      for (const lose of [...follows].map((follow) => follow.losing())) lose();
    });
    if (gone) {
      close(value);
      throw new Error("The connection was lost");
    }
    connection = mine = { value };
    return value;
  };

  return {
    follow<T>(
      start: (connection: C, on: LiveSubscriber<T>) => LiveSubscription<T>,
      onState: (state: LiveState<T>) => void
    ) {
      /** Changes when a subscription ends: what the previous ones still send is ignored. */
      let turn = 0;
      /** Defined while a subscription is on. */
      let cancel: ((how: End) => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let delay = minDelay;
      /** What `onState` got last. */
      let shown: LiveState<T> | undefined;
      /** What the current subscription sent: the base of its next patch. */
      let received: LiveState<T> | undefined;
      let startedAt = 0;

      const show = (next: LiveState<T>) => {
        const last = valueOf(shown);
        const value = valueOf(next);
        // Same content: the value keeps its reference, for UIs that compare it.
        if (last && value && same(last.value, value.value)) next = { ...next, value: last.value } as LiveState<T>;
        if (same(shown, next)) return;
        shown = next;
        try {
          onState(next);
        } catch (error) {
          // A bug of the application, not of the subscription: reported as an uncaught error.
          setTimeout(() => {
            throw error;
          });
        }
      };

      const halt = (how: End = "stopped") => {
        turn++;
        clearTimeout(timer);
        const stop = cancel;
        cancel = undefined;
        stop?.(how);
      };

      const ended = (error: unknown, failed: boolean, how: End = "over") => {
        const worked = valueOf(received) !== undefined;
        const mine = turn + 1;
        halt(how);
        if (mine !== turn) return; // stopped or restarted by what `halt` called
        if (failed || !worked) show({ status: "error", error: { message: messageOf(error) }, ...valueOf(shown) });
        if (mine !== turn) return; // or by `onState`
        if (failed && retry.when && !retry.when(error)) return;
        if (mine !== turn) return; // or by `when`
        // Not after a first value alone: a server failing right after it would be called in a loop.
        if (worked && Date.now() - startedAt > delay) delay = minDelay;
        timer = setTimeout(begin, delay * (0.75 + Math.random() * 0.5));
        delay = Math.min(maxDelay, delay * 2);
      };

      const receive = (update: LiveUpdate<T>) => {
        try {
          received = applyLiveUpdate(received, update);
        } catch (error) {
          return ended(error, true, "stopped"); // a patch that does not apply: start again from a whole value
        }
        if (received.status === "error") show({ ...valueOf(shown), ...received });
        // A subscription started again loads: what is shown stays until its first value.
        else if (received.status === "ready" || !shown) show(received);
      };

      const begin = () => {
        halt();
        const mine = turn;
        const ctrl = new AbortController();
        let subscription: LiveSubscription<T> | undefined;
        let over = false;
        cancel = (how) => {
          if (how === "stopped") ctrl.abort();
          // Most streams end with their connection, a moment later: the others are aborted. Nothing
          // is left to abort in one that is over, and oRPC would throw on its closed socket.
          if (how === "lost") setTimeout(() => !over && ctrl.abort());
          if (subscription && "unsubscribe" in subscription) subscription.unsubscribe();
        };
        received = undefined;
        startedAt = Date.now();
        const on: LiveSubscriber<T> = {
          signal: ctrl.signal,
          onData: (update) => void (mine === turn && receive(update)),
          onError: (error) => {
            over = true;
            if (mine === turn) ended(error, true);
          },
          onComplete: () => {
            over = true;
            if (mine === turn) ended(new Error("The subscription ended without a value"), false);
          },
        };
        try {
          subscription = start(connected(), on);
        } catch (error) {
          return on.onError(error);
        }
        if (!("unsubscribe" in subscription)) void drain(subscription, on);
        else if (mine !== turn) subscription.unsubscribe(); // ended before `start` returned
      };

      const entry: Follow = {
        start: begin,
        halt,
        reset() {
          halt();
          delay = minDelay;
          if (shown) show({ status: "loading" });
        },
        losing() {
          // One waiting for its next attempt, or for `restart()`, loses nothing.
          if (!cancel) return () => {};
          const mine = turn;
          return () => void (mine === turn && ended(new Error("The connection was lost"), true, "lost"));
        },
      };
      follows.add(entry);
      begin();
      return () => {
        if (!follows.delete(entry)) return;
        halt();
        if (follows.size > 0) return;
        idleTimer = setTimeout(disconnect, idle);
        (idleTimer as { unref?: () => void }).unref?.(); // Node: an idle connection keeps nothing alive
      };
    },
    restart() {
      const all = [...follows];
      for (const follow of all) follow.halt();
      disconnect();
      for (const follow of all) if (follows.has(follow)) follow.reset();
      for (const follow of all) if (follows.has(follow)) follow.start();
    },
    close() {
      const all = [...follows];
      follows.clear();
      for (const follow of all) follow.halt();
      disconnect();
    },
  };
}

/** Reads a stream into `on`, until it ends or `on.signal` aborts. */
async function drain<T>(
  stream: AsyncIterable<LiveUpdate<T>> | PromiseLike<AsyncIterable<LiveUpdate<T>>>,
  on: LiveSubscriber<T>
) {
  try {
    const iterator = (await stream)[Symbol.asyncIterator]();
    const stop = () => void (async () => iterator.return?.())().catch(() => {});
    if (on.signal.aborted) return stop();
    on.signal.addEventListener("abort", stop, { once: true });
    for (;;) {
      const next = await iterator.next();
      if (next.done) return on.onComplete();
      if (on.signal.aborted) return; // `return` is optional: an iterator without it would go on
      on.onData(next.value);
    }
  } catch (error) {
    on.onError(error);
  }
}
