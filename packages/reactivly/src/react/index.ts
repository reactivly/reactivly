// `@reactivly/core/react`: React bindings for what `live()` emits. Only types come from the core.
import { useReducer } from "react";
import { applyLiveUpdate } from "../client/index.js";
import type { LiveState, LiveUpdate } from "../core/protocol.js";

export type { LiveError, LivePatch, LiveState, LiveUpdate } from "../core/protocol.js";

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
