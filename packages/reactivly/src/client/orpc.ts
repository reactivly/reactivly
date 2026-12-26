// What `subscriptionOptions` is to tRPC, for oRPC. No import of oRPC: only the shape it needs.
import type { AnyLiveUpdate } from "./live-client.js";
import type { LiveSource } from "./store.js";

/** A `live()` procedure in the utils of `@orpc/tanstack-query` (`createTanstackQueryUtils`): `orpc.posts`. */
export interface LiveOrpcProcedure<I, U extends AnyLiveUpdate> {
  key(options: { type: "live"; input?: never }): readonly unknown[];
  call(input: I, options: { signal: AbortSignal }): PromiseLike<AsyncIterable<U>>;
}

/**
 * A live procedure of oRPC and its input, for `useLive` (React) or `createLiveStore`. The input and
 * the value are inferred.
 *
 * ```tsx
 * const posts = useLive(liveOptions(orpc.posts));
 * const messages = useLive(liveOptions(orpc.messages, roomId));
 * ```
 */
export function liveOptions<I, U extends AnyLiveUpdate>(
  procedure: LiveOrpcProcedure<I, U>,
  ...[input]: undefined extends I ? [input?: NoInfer<I>] : [input: NoInfer<I>]
): LiveSource<U> {
  return {
    queryKey: procedure.key({ type: "live", input: input as never }),
    subscribe: ({ signal }) => procedure.call(input as I, { signal }),
  };
}
