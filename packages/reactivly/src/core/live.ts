import {
  createEffect,
  createErrorBoundary,
  createLoadingBoundary,
  createRoot,
  isPending,
} from "@solidjs/signals";
import { hideError } from "./errors.js";
import { copy, diff } from "./patch.js";
import type { LiveError, LivePatchKeys, LiveState, LiveUpdate } from "./protocol.js";
import { counters } from "./stats.js";
import { read, track, updateRead } from "./stores.js";
import { isLiveQuery, withWaiting } from "./waiting.js";

export interface LiveOptions {
  /**
   * Turns a thrown error into what the client receives. Called for each subscriber: to log errors,
   * see `onError` of `createLiveQuery`.
   *
   * By default, the client only gets "Internal error", and the error goes to the console of the
   * server, once, unless an `onError` had it. Give a function to show the errors meant for users.
   */
  formatError?: (error: unknown) => LiveError;
}

export interface LivePatchOptions<T> extends LiveOptions {
  /**
   * Sends only what changed, after a first whole value. Objects are compared property by property,
   * at any depth: `true` is enough when there is no list to follow. For a list, give the property
   * that identifies its rows (a string or a number, unique in the list), in the shape of the value:
   *
   * - `"id"`: the value is a list, whose rows have an `id`;
   * - `{ messages: "id" }`: a list in an object;
   * - `{ messages: { key: "id", rows: { reactions: "userId" } } }`: a list in the rows of a list.
   *
   * A list without a key here is sent whole when it changes. The client applies the patches with
   * `useLive`, or `applyLiveUpdate` from `@reactivly/core/client`.
   */
  patch: LivePatchKeys<T> | ([Extract<T, readonly unknown[]>] extends [never] ? true : never);
}

export interface LiveStreamOptions extends LiveOptions {
  /** Stops the stream when aborted (pass the transport's `signal`). */
  signal?: AbortSignal;
}

// `patch?: false`: options holding a `patch` widened to `string` must not land in the overload
// that sends whole states.
interface Whole {
  patch?: false | undefined;
}

/** What tRPC and oRPC call a procedure with: the context, the input, and the client's `signal`. */
export interface LiveCall {
  signal?: AbortSignal | undefined;
}

/** What a live procedure sends for a read of type `T`: its value, or that of the accessor it returns. */
export type LiveRead<T> = T extends () => infer V ? V : T;

/** A deep copy of what is sent, or `undefined` if it cannot be copied: the next value is then sent whole. */
function copySent<T>(value: T): { value: T } | undefined {
  try {
    return { value: copy(value) };
  } catch {
    return undefined;
  }
}

function sameState<T>(a: LiveState<T> | undefined, b: LiveState<T>): boolean {
  if (!a || a.status !== b.status) return false;
  if (a.status === "ready" && b.status === "ready")
    return a.value === b.value && a.refreshing === b.refreshing;
  if (a.status === "error" && b.status === "error")
    return a.error.message === b.error.message && a.value === b.value;
  return true;
}

/**
 * A live procedure, for tRPC v11's `subscription` or oRPC's `handler`: sends the value of a
 * reactive read, then again each time it changes, as {@link LiveState}s.
 *
 * ```ts
 * counter: t.procedure.subscription(live(counter)),
 * posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
 * byLength: t.procedure.input(z.number()).subscription(live(({ input }) => postsByLength(input))),
 * ```
 *
 * `read` gets what the transport calls the procedure with, and returns a value or an accessor. It
 * runs again at each change. The subscription stops with the client's `signal`.
 *
 * With `patch`, the value is sent whole first, then as patches (see {@link LiveUpdate}).
 */
export function live<C extends LiveCall, T>(
  read: (call: C) => T,
  options: LivePatchOptions<LiveRead<T>>
): (call: C) => AsyncGenerator<LiveUpdate<LiveRead<T>>, void, undefined>;
export function live<C extends LiveCall, T>(
  read: (call: C) => T,
  options?: LiveOptions & Whole
): (call: C) => AsyncGenerator<LiveState<LiveRead<T>>, void, undefined>;
export function live<C extends LiveCall, T>(
  read: (call: C) => T,
  options: LiveOptions & { patch?: unknown } = {}
): (call: C) => AsyncGenerator<LiveUpdate<LiveRead<T>>, void, undefined> {
  return (call) => {
    const value = (): LiveRead<T> => {
      // A live query without arguments, given as it is: the call would be its argument.
      const result = isLiveQuery(read) ? (read as () => T)() : read(call);
      // A function cannot be sent: it is an accessor.
      return (typeof result === "function" ? result() : result) as LiveRead<T>;
    };
    return liveStream(value, { ...options, signal: call.signal } as LiveStreamOptions & Whole);
  };
}

/**
 * Turns a reactive read into an `AsyncGenerator` of {@link LiveState}: what {@link live} serves,
 * for a procedure that does something around it, or outside of a procedure.
 *
 * ```ts
 * t.procedure.subscription(async function* ({ ctx, signal }) {
 *   const room = await join(ctx.user);
 *   try {
 *     yield* liveStream(() => room.messages(), { signal });
 *   } finally {
 *     room.leave();
 *   }
 * });
 * ```
 *
 * Only the latest state is kept while the consumer is busy: intermediate
 * states are dropped, never queued. Everything created for the subscription
 * is disposed when the consumer stops (`return()`) or `signal` aborts.
 *
 * With `patch`, the value is sent whole first, then as patches of the one the
 * consumer already has (see {@link LiveUpdate}).
 */
export function liveStream<T>(
  fn: () => T,
  options: LivePatchOptions<T> & LiveStreamOptions
): AsyncGenerator<LiveUpdate<T>, void, undefined>;
export function liveStream<T>(
  fn: () => T,
  options?: LiveStreamOptions & Whole
): AsyncGenerator<LiveState<T>, void, undefined>;
export async function* liveStream<T>(
  fn: () => T,
  options: LiveStreamOptions & { patch?: unknown } = {}
): AsyncGenerator<LiveUpdate<T>, void, undefined> {
  const { signal, formatError = hideError, patch: keys } = options;
  if (signal?.aborted) return;

  let next: LiveState<T> | undefined;
  let last: LiveState<T> | undefined;
  let lastValue: { value: T } | undefined;
  let wake: (() => void) | undefined;
  let done = false;

  const push = (state: LiveState<T>) => {
    next = state;
    wake?.();
  };
  const stop = () => {
    done = true;
    wake?.();
  };
  signal?.addEventListener("abort", stop, { once: true });

  // A read of a live query for arguments not loaded yet: Solid keeps showing the previous
  // value without calling it pending. Report it as refreshing, as for a pending async memo.
  // A live query read before its first value reports it: the compute sends "loading" (or the
  // previous value, refreshing) instead of what `fn` returned.
  let notLoaded = false;
  const onWaiting = () => {
    notLoaded = true;
    if (lastValue && (next ?? last)?.status === "ready")
      push({ status: "ready", value: lastValue.value, refreshing: true });
  };
  const tracked = () => withWaiting(onWaiting, fn);
  const waitingState = (): LiveState<T> =>
    lastValue
      ? { status: "ready", value: lastValue.value, refreshing: true }
      : { status: "loading" };

  /** The first read happens at once, not in an update. */
  let updating = false;
  const dispose = createRoot((dispose) => {
    const loading = createLoadingBoundary(
      (): LiveState<T> => {
        notLoaded = false;
        let value: T;
        try {
          value = read(tracked, updating);
        } catch (error) {
          // `fn` failed on the `undefined` of a live query not loaded yet (`.length`…).
          if (notLoaded) return waitingState();
          throw error;
        }
        if (notLoaded) return waitingState();
        return { status: "ready", value, refreshing: isPending(() => track(tracked, updating)) };
      },
      (): LiveState<T> => ({ status: "loading" })
    );
    const view = createErrorBoundary(
      () => loading(),
      (error): LiveState<T> => ({ status: "error", error: formatError(error()) })
    );
    createEffect(view, (state) => {
      updateRead(); // effects run after every read of the update
      if (state.status === "ready") lastValue = { value: state.value };
      if (state.status === "error" && lastValue) state = { ...state, value: lastValue.value };
      push(state);
    });
    return dispose;
  });
  updating = true;

  // With `patch`: the value the consumer has, the base of the next patch. Computed here, for
  // the states actually sent, since a slow consumer skips some. A copy: the objects of a plain
  // signal can be mutated in place later, and the base must stay what was sent. It is never
  // handed out nor changed, so the copies of what did not change pass from one base to the next.
  let sent: { value: T } | undefined;
  // The `refreshing` of the ready value the consumer shows; `undefined` while it shows none.
  let shown: boolean | undefined;
  /** What to send for `state`; `undefined` when the consumer already shows exactly that. */
  const toUpdate = (state: LiveState<T>): LiveUpdate<T> | undefined => {
    const base = sent;
    const was = shown;
    shown = state.status === "ready" ? state.refreshing : undefined;
    sent = undefined;
    if (state.status !== "ready" || !base) {
      if (state.status !== "loading" && "value" in state) sent = copySent(state.value as T);
      return state;
    }
    let result: ReturnType<typeof diff>;
    try {
      result = diff(base.value, state.value, keys);
    } catch {
      return state; // something in it cannot be copied
    }
    sent = { value: result.base as T };
    const { patch } = result;
    if (!patch) return state;
    // The same content (a filtered view whose excluded rows changed): only a change of
    // `refreshing`, or leaving an error, is worth a message.
    if (was === state.refreshing && Object.keys(patch).length === 0) return undefined;
    return { status: "patch", patch, refreshing: state.refreshing };
  };

  const patched = keys !== undefined && keys !== null && keys !== false; // "" is a key
  counters.subscriptions++;
  try {
    while (!done) {
      if (!next) await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
      if (done) break;
      const state = next;
      next = undefined;
      // With `patch`, a ready object goes to `toUpdate` even with the same reference: it may have
      // been mutated in place.
      const byContent = patched && state?.status === "ready" && typeof state.value === "object";
      if (!state || (!byContent && sameState(last, state))) continue;
      last = state;
      const update = patched ? toUpdate(state) : state;
      if (update) yield update;
    }
  } finally {
    counters.subscriptions--;
    signal?.removeEventListener("abort", stop);
    dispose();
  }
}
