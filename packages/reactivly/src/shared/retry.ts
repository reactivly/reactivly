// Internal: retries a task with an exponential backoff, for the database sub-paths. Only uses
// timers: no Node built-ins.

export interface ReconnectOptions {
  /** First delay before retrying, in ms. Defaults to 250. */
  minDelay?: number;
  /** Longest delay between two attempts, in ms. Defaults to 10 000. */
  maxDelay?: number;
}

export interface Retry {
  /**
   * Runs the task after the current delay, unless an attempt is already scheduled. During an
   * attempt, waits for its outcome: a failure schedules the next one with a longer delay.
   */
  schedule(): void;
  /** Cancels the scheduled attempt and resets the delay. */
  cancel(): void;
}

/**
 * Retries `task` until it resolves: 250 ms, then twice longer each time, up to `maxDelay`, with
 * ±25% jitter so that servers do not all reconnect at the same instant.
 */
export function createRetry(task: () => Promise<unknown>, options: ReconnectOptions = {}): Retry {
  const { minDelay = 250, maxDelay = 10_000 } = options;
  let delay = minDelay;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let running = false;
  /** Requested during an attempt: decided by its outcome. */
  let again = false;

  const schedule = () => {
    if (running) {
      again = true;
      return;
    }
    if (timer) return;
    const run = generation;
    timer = setTimeout(() => {
      timer = undefined;
      running = true;
      again = false;
      const settled = (ok: boolean) => {
        running = false;
        if (run !== generation) {
          // Cancelled during the attempt: only a request made since then counts.
          if (again) schedule();
          return;
        }
        if (ok) {
          delay = minDelay;
          if (again) schedule();
        } else {
          delay = Math.min(maxDelay, delay * 2);
          schedule();
        }
      };
      task().then(
        () => settled(true),
        () => settled(false)
      );
    }, delay * (0.75 + Math.random() * 0.5));
  };

  return {
    schedule,
    cancel() {
      generation++;
      clearTimeout(timer);
      timer = undefined;
      delay = minDelay;
      again = false;
    },
  };
}
