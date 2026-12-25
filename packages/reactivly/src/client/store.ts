// One live subscription as a store: what the hooks of each UI framework build on.
import type { LiveState } from "../core/protocol.js";
import { createLiveClient, type LiveClientRetry, type LiveSubscriber, type LiveSubscription } from "./live-client.js";

/** What any `live()` procedure sends, whole states or patches. */
export type AnyLiveUpdate = LiveState<unknown> | { status: "patch" };

/** The value a live procedure follows, from the type of what it sends. */
export type LiveValue<U> = U extends { status: "ready"; value?: infer T } ? T : never;

/**
 * A live procedure and its input. tRPC's `subscriptionOptions(input)` is one; for oRPC, give a key
 * and a function that opens the stream.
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
  }) => { unsubscribe(): void } | AsyncIterable<U> | PromiseLike<AsyncIterable<U>>;
}

export interface LiveStoreOptions<T> {
  /** When the subscription ends (refused, failed, completed by the server), it starts again. */
  retry?: LiveClientRetry;
  /** The state until the first one received. Defaults to `loading`. */
  initial?: LiveState<T>;
}

export interface LiveStore<T> {
  /** The current state, patches applied. The same object until it changes. */
  get(): LiveState<T>;
  /** Calls `listener` after each change. Subscribed to the server while there is a listener. */
  subscribe(listener: () => void): () => void;
}

/**
 * The state of one live subscription, patches applied, for a UI framework without a binding here.
 * In React, use `useLive` from `@reactivly/core/react`.
 */
export function createLiveStore<U extends AnyLiveUpdate>(
  source: LiveSource<U>,
  options: LiveStoreOptions<LiveValue<U>> = {}
): LiveStore<LiveValue<U>> {
  type T = LiveValue<U>;
  const client = createLiveClient({ connect: () => undefined, retry: options.retry });
  const start = source.subscribe as unknown as (on: LiveSubscriber<T>) => LiveSubscription<T>;
  const listeners = new Set<() => void>();
  let state: LiveState<T> = options.initial ?? { status: "loading" };
  let received = false; // or `state` is still the initial one
  let following = false; // true before `stop` is set: a source may give its first state at once
  let stop: (() => void) | undefined;

  const onState = (next: LiveState<T>) => {
    // Loading again (listened to again, or with an initial value): what is shown stays meanwhile.
    if (next.status === "loading" && state.status !== "loading") return;
    // An error keeps the last value, also one received before the last stop. Not the initial one.
    if (next.status === "error" && !("value" in next) && received && state.status !== "loading" && "value" in state)
      next = { ...next, value: state.value };
    if (next.status === "ready") received = true;
    state = next;
    for (const listener of [...listeners]) listener();
  };

  return {
    get: () => state,
    subscribe(listener) {
      const mine = () => listener(); // the same function may listen twice
      listeners.add(mine);
      if (source.enabled !== false && !following) {
        following = true;
        stop = client.follow<T>((_, on) => start(on), onState);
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
