// `@reactivly/core/react`: React bindings for what `live()` emits. Only types come from the core.
import { useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import {
  applyLiveUpdate,
  createLiveStore,
  type AnyLiveUpdate,
  type LiveClientRetry,
  type LiveClientSource,
  type LiveClientState,
  type LiveSource,
  type LiveStore,
  type LiveTopic,
  type LiveValue,
} from "../client/index.js";
import { createLiveInfiniteStore, loadingInfinite, type LiveInfiniteOptions, type LiveInfiniteState, type LiveRange } from "../client/infinite.js";
import { sourceFor } from "../client/live-client.js";
import { same } from "../client/same.js";
import type { LiveState, LiveUpdate } from "../core/protocol.js";

export type { LiveInfiniteOptions, LiveInfiniteState, LiveRange } from "../client/infinite.js";
export type { AnyLiveUpdate, LiveClientRetry, LiveClientSource, LiveClientState, LiveSource, LiveTopic, LiveValue } from "../client/index.js";
export type { LiveError, LivePatch, LiveState, LiveUpdate } from "../core/protocol.js";

export interface UseLiveOptions<T = unknown, S = T> {
  /** `false` subscribes to nothing: the state is `loading`. */
  enabled?: boolean;
  /**
   * The part of the value that the component uses: `value` is what it returns, and the component
   * renders again only when its content changes, or the rest of the state. A pure function.
   */
  select?: (value: T) => S;
  /**
   * When the key changes, keeps the previous value, `refreshing`, until the first one of the new
   * subscription. By default, the state is `loading` again.
   */
  keepPrevious?: boolean;
  /**
   * When the subscription ends (refused, failed, completed by the server), it starts again, later
   * and later. `when: (error) => false` gives up. Read when the key changes.
   */
  retry?: LiveClientRetry;
}

const loading = { status: "loading" } as const;

/**
 * The same text for the same content, whatever the order of the properties (as TanStack Query, which
 * refuses a bigint). A bigint is written as an object whose properties are not sorted: no other value
 * gives this text.
 */
const hashKey = (key: readonly unknown[]) =>
  JSON.stringify(key, (_, value: unknown) =>
    typeof value === "bigint"
      ? { n: String(value), bigint: true }
      : value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value
  );

/**
 * Follows a `live()` procedure. Returns its whole state, whether the server sends whole values or
 * patches, and starts the subscription again when it ends. While it is interrupted, the state is
 * `stale`: its value may be out of date.
 *
 * ```tsx
 * // On the connection of a `createLiveClient`, which decides when to start again:
 * const live = feed.sources(({ api }) => api); // once, next to the client
 * const posts = useLive(live.posts.subscribe); // tRPC
 * const posts = useLive(live.posts);           // oRPC
 * const messages = useLive(live.messages, { input: roomId });
 *
 * // With the TanStack Query utils of tRPC:
 * const posts = useLive(trpc.posts.subscriptionOptions());
 *
 * // Renders again only when the count changes:
 * const { value: count } = useLive(live.posts, { select: (posts) => posts.length });
 * ```
 *
 * On the connection of a `createLiveClient`, the components that follow the same procedure with the
 * same input share one subscription. Otherwise, each has its own.
 */
export function useLive<T, S = T>(
  procedure: LiveTopic<undefined, T>,
  options?: Omit<UseLiveOptions<T, S>, "retry"> & { input?: undefined }
): LiveClientState<S>;
export function useLive<T, I, S = T>(
  procedure: LiveTopic<I, T>,
  options: Omit<UseLiveOptions<T, S>, "retry"> & { input: NoInfer<I> }
): LiveClientState<S>;
export function useLive<T, S = T>(source: LiveClientSource<T>, options?: Omit<UseLiveOptions<T, S>, "retry">): LiveClientState<S>;
export function useLive<U extends AnyLiveUpdate, S = LiveValue<U>>(
  source: LiveSource<U>,
  options?: UseLiveOptions<LiveValue<U>, S>
): LiveClientState<S>;
export function useLive<T, S>(
  from: LiveTopic<never, T> | LiveClientSource<T> | LiveSource<AnyLiveUpdate>,
  options: UseLiveOptions<T, S> & { input?: unknown } = {}
): LiveClientState<S> {
  const given = sourceFor(from, options.input);
  // Copied only when nothing is followed: a copy loses the methods of a class.
  const source = options.enabled === false ? { ...given, enabled: false } : given;
  const id = source.enabled === false ? undefined : hashKey(source.queryKey);
  const create = (initial?: LiveClientState<T>): { id: string | undefined; store: LiveStore<T> } => ({
    id,
    store:
      "follow" in source
        ? createLiveStore(source, { initial })
        : (createLiveStore(source, { retry: options.retry, initial }) as LiveStore<T>),
  });
  const [kept, keep] = useState(() => create());
  let current = kept;
  if (kept.id !== id) {
    // Another subscription: replaced during this render, so the old value is never shown for the new key.
    const last = kept.store.get();
    const previous = options.keepPrevious && id !== undefined && last.status !== "loading" && "value" in last;
    current = create(previous ? { status: "ready", value: last.value as T, refreshing: true } : undefined);
    keep(current);
  }
  const { store } = current;
  const { select } = options;
  const shown = useRef<LiveClientState<S>>(undefined);
  const get = useMemo(() => {
    if (!select) return store.get as unknown as () => LiveClientState<S>;
    let from: LiveClientState<T> | undefined;
    let last: LiveClientState<S> | undefined;
    return () => {
      const state = store.get();
      if (last && from === state) return last;
      const next = selected(state, select, last ?? shown.current);
      from = state;
      return (last = next);
    };
  }, [store, select]);
  const state = useSyncExternalStore(store.subscribe, get, () => loading);
  // For a `select` written in the component, which is a new one at each render.
  useEffect(() => void (shown.current = state), [state]);
  return state;
}

/**
 * Follows a long list page by page, every page live, on the connection of a `createLiveClient`. The
 * procedure takes `after` and `before` in its input (see {@link LiveRange}), which the hook fills in.
 *
 * ```tsx
 * const { items, hasMore, loadMore } = useLiveInfinite(live.feed, { // tRPC: live.feed.subscribe
 *   input: { room },
 *   cursor: (row) => row.id,
 *   pageSize: 20,
 * });
 * ```
 *
 * Another `input` is another list: it starts again from its first page. `cursor` and `pageSize` are read when a
 * list starts: changing them alone does nothing.
 */
export function useLiveInfinite<I extends LiveRange, Row>(
  procedure: LiveTopic<I, Row[]>,
  options: LiveInfiniteOptions<NoInfer<I>, NoInfer<Row>>
): LiveInfiniteState<Row> & { loadMore: () => void } {
  const id = hashKey(sourceFor(procedure as LiveTopic<never, Row[]> | LiveClientSource<Row[]>, { ...options.input }).queryKey);
  const create = () => ({ id, store: createLiveInfiniteStore(procedure, options) });
  const [kept, keep] = useState(create);
  let current = kept;
  // Replaced during this render, so the old list is never shown for the new input.
  if (kept.id !== id) keep((current = create()));
  const { store } = current;
  const state = useSyncExternalStore(store.subscribe, store.get, () => loadingInfinite as LiveInfiniteState<Row>);
  return { ...state, loadMore: store.loadMore };
}

/** `state` with a part of its value. What has the same content as `last` keeps its reference. */
function selected<T, S>(state: LiveClientState<T>, select: (value: T) => S, last: LiveClientState<S> | undefined) {
  if (state.status === "loading" || !("value" in state)) return state as LiveClientState<S>;
  let value = select(state.value as T);
  if (last && "value" in last && same(last.value, value)) value = last.value as S;
  const next = { ...state, value } as LiveClientState<S>;
  return last && same(last, next) ? last : next;
}

/**
 * The state of a live subscription, rebuilt from its updates (whole states or patches).
 * Pass the returned function as the subscription's `onData`: every update is applied in
 * order, even when React renders several of them at once.
 *
 * ```tsx
 * const [posts, onPosts] = useLiveState<Post[]>();
 * useSubscription(trpc.posts.subscriptionOptions(undefined, { onData: onPosts }));
 * return <List state={posts} />;
 * ```
 */
export function useLiveState<T>(): [
  state: LiveState<T> | undefined,
  onData: (update: LiveUpdate<T>) => void,
] {
  return useReducer(applyLiveUpdate<T>, undefined);
}
