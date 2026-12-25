// Internal: what live queries and live tasks have in common. One run at a time, never dropped for a
// newer one; what is asked meanwhile makes one more run; a failed run is tried again, later and later.
import { originalError, tell } from "./errors.js";

export interface RetryOptions {
  /** First delay before running again, in ms. Defaults to 250. */
  minDelay?: number;
  /** The delay doubles at each failure in a row, up to this, in ms. Defaults to 10 000. */
  maxDelay?: number;
  /** Whether to try again after this error. Every error is retried by default. */
  when?: (error: unknown) => boolean;
}

export interface RunnerOptions<T> {
  /** One run. Must not throw: a failure is a rejection. */
  start: () => Promise<T>;
  succeeded?: (value: T) => void;
  /** `failures`: in a row, among those to retry; 0 when this one is not. */
  failed?: (error: unknown, failures: number) => void;
  /** A run that could not take place, rather than a failure: called once it is over, or not at all. */
  postponed?: (thrown: unknown) => (() => void) | undefined;
  /** Whether an error was already told, or is not worth telling. */
  silent?: (error: unknown) => boolean;
  onError?: (error: unknown) => void;
  retry?: boolean | RetryOptions;
  /** Where the runs are counted. */
  counters: { runs: number; errors: number; retries: number };
}

export interface Runner {
  readonly running: boolean;
  /** Something was asked during the run: another one follows. */
  readonly dirty: boolean;
  /** Runs now, or once more after the current run. Replaces a scheduled retry. */
  request(): void;
  /** No run starts until the next `request`: forgets the retry, and what was asked meanwhile. */
  pause(): void;
  /** No run starts any more. The current one goes on. */
  stop(): void;
  /** Whether this error is one to retry. */
  retries(error: unknown): boolean;
}

export function createRunner<T>(options: RunnerOptions<T>): Runner {
  const { start, onError, counters } = options;
  const retry = options.retry === true ? {} : options.retry || undefined;
  const { minDelay = 250, maxDelay = 10_000 } = retry ?? {};
  let running = false;
  let dirty = false;
  let paused = false;
  let stopped = false;
  let failures = 0; // in a row, among those retried
  let timer: ReturnType<typeof setTimeout> | undefined;

  const retries = (error: unknown): boolean => {
    try {
      return retry !== undefined && (retry.when?.(error) ?? true);
    } catch {
      return false; // `when` itself fails: as a refusal
    }
  };

  const run = () => {
    clearTimeout(timer);
    counters.runs++;
    running = true;
    let next: (() => void) | undefined;
    let again = false;
    void start()
      .then(
        (value) => {
          failures = 0;
          options.succeeded?.(value);
        },
        (thrown: unknown) => {
          next = options.postponed?.(thrown);
          if (next) return;
          const error = originalError(thrown);
          counters.errors++;
          if (!options.silent?.(error) && onError) tell(onError, error);
          failures = retries(error) ? failures + 1 : 0;
          again = failures > 0;
          options.failed?.(error, failures);
        }
      )
      .finally(() => {
        running = false;
        if (stopped || paused) return;
        if (dirty) {
          dirty = false;
          run();
        } else if (next) next();
        else if (again) {
          // ±25%: those that failed together do not all run at the same instant.
          const delay = Math.min(maxDelay, minDelay * 2 ** (failures - 1));
          timer = setTimeout(() => {
            counters.retries++;
            run();
          }, delay * (0.75 + Math.random() * 0.5));
        }
      });
  };

  return {
    get running() {
      return running;
    },
    get dirty() {
      return dirty;
    },
    request() {
      if (stopped) return;
      paused = false;
      if (running) dirty = true;
      else run();
    },
    pause() {
      paused = true;
      dirty = false;
      clearTimeout(timer);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    retries,
  };
}
