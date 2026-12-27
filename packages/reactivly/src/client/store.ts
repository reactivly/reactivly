// One live subscription as a store: what the hooks of each UI framework build on.
import {
  createLiveClient,
  sourceFor,
  type AnyLiveUpdate,
  type LiveClientRetry,
  type LiveClientSource,
  type LiveClientState,
  type LiveProcedure,
  type LiveTopic,
  type LiveValue,
} from "./live-client.js";

/**
 * A live procedure and its input: tRPC's `subscriptionOptions(input)`. Anything else can give a key, and
 * a function that starts the subscription; for oRPC, use the `sources` of a `createLiveClient`.
 */
export interface LiveSource<U extends AnyLiveUpdate> {
  /** Identifies the procedure and its input: another key is another subscription. */
  readonly queryKey: readonly unknown[];
  /** `false` subscribes to nothing: the state stays `loading`. */
  readonly enabled?: boolean;
  readonly subscribe: (on: {
    readonly signal: AbortSignal;
    readonly onData: (update: U) => void;
    readonly onError: (error: unknown) => void;
    readonly onComplete: () => void;
    /** Given by tRPC: without it, a cut is not seen and the value is not `stale`. */
    readonly onConnectionStateChange: (connection: { readonly state: string; readonly error?: unknown }) => void;
  }) => { unsubscribe(): void } | AsyncIterable<U> | PromiseLike<AsyncIterable<U>>;
}

export interface LiveStoreOptions<T> {
  /** When the subscription ends (refused, failed, completed by the server), it starts again. A client has its own. */
  retry?: LiveClientRetry;
  /** The state until the first one received. Defaults to `loading`. */
  initial?: LiveClientState<T>;
}

export interface LiveStore<T> {
  /** The current state, patches applied. The same object until it changes. */
  get(): LiveClientState<T>;
  /** Calls `listener` after each change. Subscribed to the server while there is a listener. */
  subscribe(listener: () => void): () => void;
}

/**
 * The state of one live subscription, patches applied, for a UI framework without a binding here.
 * `source` is a subscription of its own, or a procedure of a client (`client.sources(…)`), shared by all the
 * stores and components that follow the same procedure with the same input. In React, use
 * `useLive` from `@reactivly/core/react`.
 */
export function createLiveStore<T>(
  source: LiveTopic<undefined, T>,
  options?: Omit<LiveStoreOptions<T>, "retry"> & { input?: undefined }
): LiveStore<T>;
export function createLiveStore<T, I>(
  source: LiveTopic<I, T>,
  options: Omit<LiveStoreOptions<T>, "retry"> & { input: NoInfer<I> }
): LiveStore<T>;
export function createLiveStore<T>(
  source: LiveClientSource<T>,
  options?: Omit<LiveStoreOptions<T>, "retry">
): LiveStore<T>;
export function createLiveStore<U extends AnyLiveUpdate>(
  source: LiveSource<U>,
  options?: LiveStoreOptions<LiveValue<U>>
): LiveStore<LiveValue<U>>;
export function createLiveStore<T>(
  from: LiveTopic<never, T> | LiveClientSource<T> | LiveSource<AnyLiveUpdate>,
  options: LiveStoreOptions<T> & { input?: unknown } = {}
): LiveStore<T> {
  const source = sourceFor(from, options.input);
  const { follow, current, restarts } = "follow" in source ? source : own<T>(source, options.retry);
  const listeners = new Set<() => void>();
  // What others already follow, at once: it is more recent than the initial one.
  const known = source.enabled === false ? undefined : current();
  const already = known && known.status !== "loading" ? known : undefined;
  let state: LiveClientState<T> = already ?? options.initial ?? loading;
  let restart = restarts(); // the one `state` was received after
  let received = already !== undefined; // or `state` is still the initial one
  let following = false; // true before `stop` is set: a source may give its first state at once
  let stop: (() => void) | undefined;

  const set = (next: LiveClientState<T>) => {
    state = next;
    for (const listener of [...listeners]) listener();
  };
  const forget = () => {
    restart = restarts();
    received = false;
    state = loading;
  };
  const onState = (next: LiveClientState<T>) => {
    if (next === state) return; // taken from the others when this store was created
    // Loading again (listened to again, or with an initial value): what is shown stays meanwhile.
    if (next.status === "loading" && state.status !== "loading") return;
    // An error keeps the last value, also one received before the last stop. Not the initial one.
    if (next.error && !("value" in next) && received && state.status !== "loading" && "value" in state)
      next = { ...next, value: state.value, stale: true };
    if (next.status === "ready" || "value" in next) received = true; // an error can come with a value
    set(next);
  };
  const onRestart = () => {
    forget();
    set(state);
  };
  const onLost = () => {
    if (received && state.status !== "loading" && "value" in state && !state.stale) set({ ...state, stale: true });
  };

  return {
    // The client may have restarted while nobody listened: the value is that of another account.
    get: () => (restart === restarts() ? state : loading),
    subscribe(listener) {
      const mine = () => listener(); // the same function may listen twice
      listeners.add(mine);
      if (source.enabled !== false && !following) {
        if (restart !== restarts()) forget();
        following = true;
        stop = follow(onState, onRestart, onLost);
      }
      return () => {
        if (!listeners.delete(mine) || listeners.size > 0) return;
        following = false;
        stop?.();
        stop = undefined;
      };
    },
  };
}

const loading = { status: "loading" } as const;

/** A subscription without a client: one for it alone, which never restarts. */
function own<T>(source: LiveSource<AnyLiveUpdate>, retry?: LiveClientRetry) {
  const start: LiveProcedure<undefined> = (_, on) => source.subscribe(on);
  return createLiveClient({ connect: () => undefined, retry }).source("", () => start) as LiveClientSource<T>;
}
