import { createEffect, createRoot, getOwner, NotReadyError, onCleanup, runWithOwner } from "@solidjs/signals";
import { devtools, nameFor, type Subject } from "./devtools.js";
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
  /** Shown by `@reactivly/core/devtools`. Defaults to the name of the action, or its file and line. */
  name?: string;
}

/** What the action gets, in one object. */
export interface LiveTaskCall<T> {
  /** The latest value of the source. */
  value: T;
  /** Aborted by `stop()`. */
  signal: AbortSignal;
}

/** What the action can return, to run again without a change of the source. */
export interface LiveTaskResult {
  /**
   * Runs once more in this many ms, unless a change of the source comes first. At least 1 s: less
   * is 1 s, even 0 or a time in the past. `null`, `undefined` or `Infinity`: nothing is planned.
   */
  again?: number | null;
}

export interface LiveTask {
  /**
   * No run starts any more, even one asked for with `again`, and the `signal` of the current one is aborted. Resolves once it is
   * over: do not wait for it in the action itself.
   */
  stop(): Promise<void>;
}

const logError = (error: unknown) => console.error("[reactivly] createLiveTask: a run failed:", error);

/** The shortest `again`, in ms: an action that always returns 0 must not run in a loop. */
const MIN_AGAIN = 1000;
/** The longest delay of `setTimeout`, in ms (24.8 days): beyond, it fires at once. */
const MAX_TIMEOUT = 2 ** 31 - 1;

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
 * For work due at a known time, that no change will tell, the action returns `{ again: ms }`: one
 * more run after this delay, or at the next change if it comes first. Each run decides anew.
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
  const self: Subject = { kind: "task", name: nameFor(options.name, action) };
  /** For the devtools: why the next run starts, unless something changes before. */
  let why: "retry" | "again" | undefined;
  let latest: { value: T } | undefined;
  let current: { ctrl: AbortController; done: Promise<void> } | undefined;
  let stopping: Promise<void> | undefined;
  let alarm: ReturnType<typeof setTimeout> | undefined;

  const start = (): Promise<unknown> => {
    clearTimeout(alarm); // this run decides anew
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const { value } = latest!;
    // Known before the action runs: it can call `stop()` at once.
    let end!: () => void;
    current = { ctrl, done: new Promise((resolve) => (end = resolve)) };
    const inspected = devtools()?.run(self, why);
    why = undefined;
    const done = (async () => {
      try {
        const result = await action({ value, signal });
        inspected?.end();
        return result;
      } catch (error) {
        const interrupted = signal.aborted && isAbort(error, signal);
        inspected?.end(interrupted ? undefined : { error: originalError(error) });
        if (!signal.aborted) throw error;
        // Interrupted, as asked. Anything else is still worth telling, but not retrying.
        if (interrupted) return undefined;
        taskCounters.errors++;
        tell(onError, originalError(error));
        return undefined;
      }
    })();
    done.then(end, end);
    return done;
  };
  /** Plans the run the action asked for. If a change came during this one, the next run cancels it. */
  const plan = (result: unknown) => {
    const again = (result as LiveTaskResult | null | undefined)?.again;
    // Without a source, nothing runs: it asks for a run when it is back.
    if (again == null || again === Infinity || stopping || !latest) return;
    if (typeof again !== "number" || Number.isNaN(again))
      throw new TypeError(`createLiveTask: \`again\` must be a number of ms, not ${String(again)}`);
    const wait = (ms: number) => {
      const step = Math.min(ms, MAX_TIMEOUT);
      alarm = setTimeout(() => {
        if (ms > step) return wait(ms - step);
        why = "again";
        runner.request();
      }, step);
    };
    wait(Math.max(again, MIN_AGAIN));
  };
  const succeeded = (result: unknown) => {
    try {
      plan(result);
    } catch (error) {
      tell(onError, error); // even a getter that throws, or a value without a text: nobody else would catch it
    }
  };
  const failed = (_: unknown, failures: number) => {
    if (failures > 0 && !runner.dirty) why = "retry";
  };
  const runner = createRunner<unknown>({ start, succeeded, failed, retry, onError, counters: taskCounters });

  let asked = false;
  /** After the update: the action can write signals, and `flush` them. */
  const ask = () => {
    if (asked) return;
    asked = true;
    queueMicrotask(() => {
      asked = false;
      why = undefined;
      if (latest) runner.request();
    });
  };
  let failure: { error: unknown } | undefined;
  /** The source has no value now: it asks for a run when it has one. */
  const down = (thrown: unknown) => {
    if (stopping) return;
    latest = undefined;
    clearTimeout(alarm);
    runner.pause();
    if (thrown instanceof NotReadyError) return;
    const error = originalError(thrown);
    if (!failure || failure.error !== error) tell(onError, error); // seen by the read, and by the effect
    failure = { error };
  };
  const follow = () => {
    const followed = devtools()?.follow(self);
    try {
      latest = { value: withWaiting(undefined, source) };
    } catch (thrown) {
      down(thrown);
      throw thrown;
    } finally {
      followed?.();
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
    clearTimeout(alarm);
    runner.stop();
    dispose();
    current?.ctrl.abort();
    void stopping.then(() => devtools()?.released(self));
    return stopping;
  };
  if (getOwner()) onCleanup(() => void stop());
  return { stop };
}
