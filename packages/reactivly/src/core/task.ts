import { createEffect, createRoot, getOwner, NotReadyError, onCleanup, runWithOwner } from "@solidjs/signals";
import { originalError, tell } from "./errors.js";
import { createRunner, type RetryOptions } from "./runner.js";
import { taskCounters } from "./stats.js";
import { withWaiting } from "./waiting.js";

export interface LiveTaskRetry extends RetryOptions {
  /**
   * Called with every error of the action: only decides, see `onError` to log. `false` for a final
   * refusal: the task waits for the next change of the source. Every error is retried by default.
   */
  when?: (error: unknown) => boolean;
}

export interface LiveTaskOptions {
  /**
   * Runs a failed action again, later and later, with the latest value of the source. A change of
   * the source runs it at once. Off by default: it waits for the next change.
   */
  retry?: boolean | LiveTaskRetry;
  /**
   * Called once for each failed run, also when it is retried, and when the source fails. By
   * default, the error goes to the console.
   */
  onError?: (error: unknown) => void;
}

/** What the action gets, in one object. */
export interface LiveTaskCall<T> {
  /** The latest value of the source. */
  value: T;
  /** Aborted by `stop()`. */
  signal: AbortSignal;
}

export interface LiveTask {
  /**
   * No run starts any more, and the `signal` of the current one is aborted. Resolves once it is
   * over: do not wait for it in the action itself.
   */
  stop(): Promise<void>;
}

const logError = (error: unknown) => console.error("[reactivly] createLiveTask: a run failed:", error);

const isAbort = (error: unknown, signal: AbortSignal) =>
  error === signal.reason || (error instanceof Error && error.name === "AbortError");

/**
 * Runs an async action on the server when a source has a value, then at each of its changes.
 *
 * ```ts
 * const outbox = createLiveTask(
 *   listener.channel("outbox"),
 *   async ({ signal }) => sendPending(signal),
 *   { retry: true },
 * );
 * // when the server stops
 * await outbox.stop();
 * ```
 *
 * `source` is a reactive read, followed as in a memo. It may be read more than once: it must only
 * read. What `action` reads is not followed.
 *
 * One run at a time, never dropped for a newer one: the changes that arrive during a run make one
 * more, with the latest value. The action runs at each change of what `source` reads, even if it
 * returns the same value (a table, a counter): no notification is lost. It can also run when nothing
 * changed, e.g. after a reconnection: it must bear it.
 *
 * While the source has no value yet, or is down, no run starts.
 *
 * Runs until `stop()`, or until the root it is created in is disposed.
 */
export function createLiveTask<T>(
  source: () => T,
  action: (call: LiveTaskCall<T>) => unknown,
  options: LiveTaskOptions = {}
): LiveTask {
  const { retry, onError = logError } = options;
  let latest: { value: T } | undefined;
  let current: { ctrl: AbortController; done: Promise<void> } | undefined;
  let stopping: Promise<void> | undefined;

  const start = (): Promise<void> => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const { value } = latest!;
    // Known before the action runs: it can call `stop()` at once.
    let end!: () => void;
    current = { ctrl, done: new Promise((resolve) => (end = resolve)) };
    const done = (async () => {
      try {
        await action({ value, signal });
      } catch (error) {
        if (!signal.aborted) throw error;
        // Interrupted, as asked. Anything else is still worth telling, but not retrying.
        if (isAbort(error, signal)) return;
        taskCounters.errors++;
        tell(onError, originalError(error));
      }
    })();
    done.then(end, end);
    return done;
  };
  const runner = createRunner<void>({ start, retry, onError, counters: taskCounters });

  let asked = false;
  /** After the update: the action can write signals, and `flush` them. */
  const ask = () => {
    if (asked) return;
    asked = true;
    queueMicrotask(() => {
      asked = false;
      if (latest) runner.request();
    });
  };
  let failure: { error: unknown } | undefined;
  /** The source has no value now: it asks for a run when it has one. */
  const down = (thrown: unknown) => {
    if (stopping) return;
    latest = undefined;
    runner.pause();
    if (thrown instanceof NotReadyError) return;
    const error = originalError(thrown);
    if (!failure || failure.error !== error) tell(onError, error); // seen by the read, and by the effect
    failure = { error };
  };
  const follow = () => {
    try {
      latest = { value: withWaiting(undefined, source) };
    } catch (thrown) {
      down(thrown);
      throw thrown;
    }
    failure = undefined;
    ask();
  };
  // Asked for by the read itself, not by the effect: Solid holds the effects of an update until every
  // async memo it touches has settled, even those that have nothing to do with the source.
  //
  // Owned by nobody: what creates the task may be a memo, that Solid runs again.
  const dispose = runWithOwner(null, () =>
    createRoot((dispose) => {
      // A source that goes down does not run the read again: only the effect gets the error.
      createEffect(follow, { effect: () => {}, error: down });
      return dispose;
    })
  );
  taskCounters.tasks++;

  const stop = () => {
    if (stopping) return stopping;
    stopping = current?.done ?? Promise.resolve(); // first: aborting can call `stop()` again
    taskCounters.tasks--;
    runner.stop();
    dispose();
    current?.ctrl.abort();
    return stopping;
  };
  if (getOwner()) onCleanup(() => void stop());
  return { stop };
}
