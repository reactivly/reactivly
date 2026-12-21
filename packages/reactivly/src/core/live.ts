import {
  createEffect,
  createErrorBoundary,
  createLoadingBoundary,
  createRoot,
  deep,
  isPending,
  snapshot,
} from "@solidjs/signals";
import { withWaiting } from "./waiting.js";

/** Serializable error sent to the client. */
export interface LiveError {
  message: string;
}

/** What a live subscription emits. */
export type LiveState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; refreshing: boolean }
  | { status: "error"; error: LiveError; value?: T };

export interface LiveOptions {
  /** Stops the subscription when aborted (pass the transport's `signal`). */
  signal?: AbortSignal;
  /**
   * Turns a thrown error into what the client receives.
   * Defaults to `{ message }`, without stack or other properties.
   */
  formatError?: (error: unknown) => LiveError;
}

const defaultFormatError = (error: unknown): LiveError => ({
  message: error instanceof Error ? error.message : String(error),
});

const isObject = (value: unknown): value is object =>
  value !== null && typeof value === "object";

/** Reads a value; stores and projections are read deeply, so every key is tracked. */
function track<T>(fn: () => T): T {
  const value = fn();
  return isObject(value) ? deep(value) : value;
}

/** Tracked read, as a plain value safe to send (stores are snapshotted). */
function read<T>(fn: () => T): T {
  const value = track(fn);
  return isObject(value) ? (snapshot(value) as T) : value;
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
 * Turns a reactive read into an `AsyncGenerator` of {@link LiveState}, for a
 * tRPC v11 subscription or an oRPC streaming handler.
 *
 * ```ts
 * t.procedure.subscription(async function* ({ signal }) {
 *   yield* live(() => posts(), { signal });
 * });
 * ```
 *
 * Only the latest state is kept while the consumer is busy: intermediate
 * states are dropped, never queued. Everything created for the subscription
 * is disposed when the consumer stops (`return()`) or `signal` aborts.
 */
export async function* live<T>(
  fn: () => T,
  options: LiveOptions = {}
): AsyncGenerator<LiveState<T>, void, undefined> {
  const { signal, formatError = defaultFormatError } = options;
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

  const dispose = createRoot((dispose) => {
    const loading = createLoadingBoundary(
      (): LiveState<T> => {
        notLoaded = false;
        let value: T;
        try {
          value = read(tracked);
        } catch (error) {
          // `fn` failed on the `undefined` of a live query not loaded yet (`.length`…).
          if (notLoaded) return waitingState();
          throw error;
        }
        if (notLoaded) return waitingState();
        return { status: "ready", value, refreshing: isPending(() => track(tracked)) };
      },
      (): LiveState<T> => ({ status: "loading" })
    );
    const view = createErrorBoundary(
      () => loading(),
      (error): LiveState<T> => ({ status: "error", error: formatError(error()) })
    );
    createEffect(view, (state) => {
      if (state.status === "ready") lastValue = { value: state.value };
      if (state.status === "error" && lastValue) state = { ...state, value: lastValue.value };
      push(state);
    });
    return dispose;
  });

  try {
    while (!done) {
      if (!next) await new Promise<void>((resolve) => (wake = resolve));
      wake = undefined;
      if (done) break;
      const state = next;
      next = undefined;
      if (!state || sameState(last, state)) continue;
      last = state;
      yield state;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    dispose();
  }
}
