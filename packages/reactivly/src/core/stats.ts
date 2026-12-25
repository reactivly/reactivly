export interface LiveStats {
  /** `live()` streams open now. */
  subscriptions: number;
  /** Live queries read now: one per value of the arguments. */
  queries: number;
  /** Runs of live queries since the process started. */
  runs: number;
  /** Runs that failed, retried ones included. */
  errors: number;
  /** Runs made by the `retry` option. */
  retries: number;
  /** Live tasks not stopped. */
  tasks: number;
  /** Runs of live tasks since the process started: `runs` and the others above only count queries. */
  taskRuns: number;
  /** Runs of live tasks that failed, retried ones included. */
  taskErrors: number;
  /** Runs of live tasks made by their `retry` option. */
  taskRetries: number;
}

/** Internal: counted by `live()` and the live queries. */
export const counters = { subscriptions: 0, queries: 0, runs: 0, errors: 0, retries: 0 };
/** Internal: counted by the live tasks. */
export const taskCounters = { tasks: 0, runs: 0, errors: 0, retries: 0 };

/**
 * What the process is doing: `subscriptions` and `queries` are counted now, the others since the
 * start. Reads a few numbers: call it as often as needed, from a health route or a metrics timer.
 */
export const liveStats = (): LiveStats => ({
  ...counters,
  tasks: taskCounters.tasks,
  taskRuns: taskCounters.runs,
  taskErrors: taskCounters.errors,
  taskRetries: taskCounters.retries,
});
