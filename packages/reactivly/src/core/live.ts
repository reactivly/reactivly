import {
  createEffect,
  createErrorBoundary,
  createLoadingBoundary,
  createRoot,
  isPending,
} from "@solidjs/signals";
import { copy, diffList, equal } from "./patch.js";
import type { LiveError, LiveKeyOf, LivePatch, LiveState, LiveUpdate } from "./protocol.js";
import { counters } from "./stats.js";
import { read, track, updateRead } from "./stores.js";
import { isLiveQuery, withWaiting } from "./waiting.js";

export interface LiveOptions {
  /**
   * Turns a thrown error into what the client receives.
   * Defaults to `{ message }`, without stack or other properties.
   */
  formatError?: (error: unknown) => LiveError;
}

export interface LivePatchOptions<T> extends LiveOptions {
  /**
   * Sends patches instead of the whole list: the property that keys each row (a string or a
   * number, unique in the list), usually the `key` of the projection. The client applies them
   * with `applyLiveUpdate` from `@reactivly/core/client`.
   */
  key: LiveKeyOf<T>;
  /**
   * Sends only the properties that changed in a row, instead of the whole row: worth it when
   * rows change often and little (positions, counters). Clients must run
   * `@reactivly/core/client` 0.5 or later: older ones ignore these changes.
   */
  partial?: boolean;
}

export interface LiveStreamOptions extends LiveOptions {
  /** Stops the stream when aborted (pass the transport's `signal`). */
  signal?: AbortSignal;
}

// `key?: undefined`: options holding a `key` widened to `string` must not land in the overload
// that sends whole states.
interface Whole {
  key?: undefined;
  partial?: undefined;
}

/** What tRPC and oRPC call a procedure with: the context, the input, and the client's `signal`. */
export interface LiveCall {
  signal?: AbortSignal | undefined;
}

/** What a live procedure sends for a read of type `T`: its value, or that of the accessor it returns. */
export type LiveRead<T> = T extends () => infer V ? V : T;

const defaultFormatError = (error: unknown): LiveError => ({
  message: error instanceof Error ? error.message : String(error),
});


/**
 * A deep copy of what is sent, or `undefined` if it cannot be copied (the next value is then
 * sent whole). `same` holds the rows already copied, by index: only the others are copied.
 */
function copySent<T>(value: T, same: readonly unknown[] = []): { value: T } | undefined {
  try {
    if (!same.length || !Array.isArray(value)) return { value: copy(value) };
    const copies = new Map<object, unknown>();
    return { value: value.map((row: unknown, i) => same[i] ?? copy(row, copies)) as T };
  } catch {
    return undefined;
  }
}

const isEmptyPatch = (patch: LivePatch<unknown>) =>
  !patch.removed && !patch.updated && !patch.changed && !patch.added && !patch.order;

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
 * With `key`, a list is sent whole first, then as patches (see {@link LiveUpdate}).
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
  options: LiveOptions & { key?: string; partial?: boolean } = {}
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
 * With `key`, a list is sent whole first, then as patches of the list the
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
  options: LiveStreamOptions & { key?: string; partial?: boolean } = {}
): AsyncGenerator<LiveUpdate<T>, void, undefined> {
  const { signal, formatError = defaultFormatError, key, partial } = options;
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

  // With `key`: the value the consumer has, the base of the next patch. Computed here, for
  // the states actually sent, since a slow consumer skips some. A copy: rows of a plain
  // signal can be mutated in place later, and the base must stay what was sent. It is never
  // handed out nor changed, so the copies of unchanged rows pass from one base to the next.
  let sent: { value: T } | undefined;
  // The `refreshing` of the ready value the consumer shows; `undefined` while it shows none.
  let shown: boolean | undefined;
  /** What to send for `state`; `undefined` when the consumer already shows exactly that. */
  const toUpdate = (state: LiveState<T>, key: string): LiveUpdate<T> | undefined => {
    const base = sent;
    const was = shown;
    shown = state.status === "ready" ? state.refreshing : undefined;
    if (state.status !== "ready" || !base) {
      sent = state.status !== "loading" && "value" in state ? copySent(state.value as T) : undefined;
      return state;
    }
    const same: unknown[] = [];
    const patch = diffList<never>(base.value, state.value, key, same, partial);
    sent = copySent(state.value, same);
    const unchanged = patch ? isEmptyPatch(patch) : equal(base.value, state.value);
    // A new list with the same content (a filtered view whose excluded rows changed): only a
    // change of `refreshing`, or leaving an error, is worth a message.
    if (unchanged && was === state.refreshing) return undefined;
    return patch ? { status: "patch", patch, refreshing: state.refreshing } : state;
  };

  counters.subscriptions++;
  try {
    while (!done) {
      if (!next) await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
      if (done) break;
      const state = next;
      next = undefined;
      // With `key`, a ready list goes to `toUpdate` even with the same reference: its rows may
      // have been mutated in place.
      const byContent = key !== undefined && state?.status === "ready" && Array.isArray(state.value);
      if (!state || (!byContent && sameState(last, state))) continue;
      last = state;
      const update = key === undefined ? state : toUpdate(state, key);
      if (update) yield update;
    }
  } finally {
    counters.subscriptions--;
    signal?.removeEventListener("abort", stop);
    dispose();
  }
}
