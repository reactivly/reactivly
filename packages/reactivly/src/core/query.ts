import {
  createMemo,
  createReaction,
  createRoot,
  createSignal,
  getOwner,
  NotReadyError,
  onCleanup,
  runWithOwner,
  untrack,
} from "@solidjs/signals";
import { originalError, tell } from "./errors.js";
import { sameResult } from "./patch.js";
import { counters } from "./stats.js";
import { insideLive, markLiveQuery, reportWaiting, withWaiting } from "./waiting.js";

/** What a live query can take as arguments: values compared by content. */
export type LiveQueryKey =
  | string
  | number
  | boolean
  | bigint
  | null
  | undefined
  | readonly LiveQueryKey[]
  | { readonly [key: string]: LiveQueryKey };

/** A live query: call it with its arguments to read its latest value. */
export type LiveQuery<A extends LiveQueryKey[], T> = (...args: A) => T;

export interface LiveQueryRetry {
  /** First delay before running again, in ms. Defaults to 250. */
  minDelay?: number;
  /** The delay doubles at each failure in a row, up to this, in ms. Defaults to 10 000. */
  maxDelay?: number;
  /**
   * After this many failures in a row, the readers get the error, and the attempts go on.
   * Never by default: they keep the last value, or stay loading, until an attempt succeeds.
   */
  attempts?: number;
  /**
   * Called with every error: only decides, see `onError` to log. `false` for a final refusal (not allowed, not found): the readers get
   * it at once, and the query waits for the next change. Every error is retried by default.
   */
  when?: (error: unknown) => boolean;
}

export interface LiveQueryOptions {
  /**
   * Runs a failed query again while someone reads it, later and later: its readers keep the last
   * value instead of getting the error. A change of what it read runs it at once. Off by default.
   */
  retry?: boolean | LiveQueryRetry;
  /**
   * Called once for each failed run, however many readers there are, also when it is retried: to log.
   * Does not change what the readers get.
   */
  onError?: (error: unknown) => void;
}

type State<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; error: unknown; value?: { current: T } };

const keepDependencies = new Error("A live query changed while it was running");

interface Member<T> {
  read: () => T;
}

/**
 * A query shared by every reader, declared at module level and read like a signal.
 *
 * ```ts
 * export const postsByLength = createLiveQuery(async (min: number) => {
 *   const table = items$(); // read before the first await: tracked
 *   return db.select().from(table).where(sql`length(${table.name}) >= ${min}`);
 * });
 * // in a session
 * const posts = () => postsByLength(minLength());
 * // in the router
 * posts: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
 * ```
 *
 * Each value of the arguments is one query, run while someone reads it and shared by all its
 * readers. Reads before the first `await` are tracked, as in an async memo. Unlike an async
 * memo, a run is never dropped for a newer one: it publishes its result, then the changes that
 * arrived meanwhile make one more run. Readers always get values, at the pace the database
 * allows, with at most one run in flight per query.
 *
 * Must be called at module level, outside any root: a query declared in a session would not be
 * shared. What depends on the client goes in the arguments.
 */
export function createLiveQuery<A extends LiveQueryKey[], T>(
  fn: (...args: A) => Promise<T> | T,
  options: LiveQueryOptions = {},
): LiveQuery<A, T> {
  if (getOwner())
    throw new Error(
      "createLiveQuery must be called at module level, not inside a root or a session: " +
        "a query declared per session is not shared. Pass what depends on the client as arguments.",
    );
  const members = new Map<string, Member<T>>();
  const retry = options.retry === true ? {} : options.retry || undefined;
  const { minDelay = 250, maxDelay = 10_000, attempts = Infinity } = retry ?? {};
  const retries = (error: unknown): boolean => {
    try {
      return retry !== undefined && (retry.when?.(error) ?? true);
    } catch {
      return false; // `when` itself fails: the readers get the error of the query
    }
  };

  const { onError } = options;

  // Another live query read by this one suspends it, as in a memo: `live()` only sees this one.
  const call = (args: A) => withWaiting(undefined, () => fn(...args));

  const create = (key: string, args: A): Member<T> =>
    // Owned by no reader: a member outlives the reader that created it, until it has none.
    runWithOwner(null, () =>
      createRoot((dispose) => {
        const [state, setState] = createSignal<State<T>>(
          { status: "loading" },
          {
            equals: false,
            // The last reader left (`live()` reads the state, a Solid composition reads it
            // through `read`). Released after the current flush, unless a reader comes back
            // meanwhile (a reader moving to another key, then back).
            unobserved: () => {
              idle = true;
              queueMicrotask(() => idle && !disposed && dispose());
            },
          },
        );
        let last: { current: T } | undefined;
        let running = false;
        let dirty = false;
        /** A source went down during the run: readers have the error, the next run decides. */
        let sourceDown = false;
        /** Given to `onError` when a source went down during a run: the next run fails with it too. */
        let sourceError: { error: unknown } | undefined;
        let arming = false;
        let disposed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let failures = 0; // in a row, among those retried

        const publish = (next: State<T>) => {
          if (!disposed) setState(next);
        };
        // Fires once at the first change of what the last run read (changes during that run do not
        // fire it: see `run`). One reaction per run, and the previous one is released after: a
        // source that both runs read stays observed.
        const owner = getOwner();
        let release: (() => void) | undefined;
        const track = (reads: () => void) => {
          const previous = release;
          runWithOwner(owner, () =>
            createRoot((dispose) => {
              release = dispose;
              createReaction({
                effect: () => run(),
                // A read that now throws (its source is down) is a change too: the query runs, and
                // its readers get the error with the last value.
                error: (thrown) => {
                  if (thrown === keepDependencies || disposed) return;
                  const error = originalError(thrown);
                  if (!running) return run();
                  dirty = true;
                  if (onError && sourceError?.error !== error) {
                    sourceError = { error };
                    tell(onError, error);
                  }
                  if (retries(error)) return; // readers keep the last value
                  // Not after the run, which may take long, or never end.
                  sourceDown = true;
                  publish({ status: "error", error, value: last });
                },
              })(reads);
            }),
          );
          previous?.();
        };
        // Something the query reads has no value yet (a file being read, an async memo, another live
        // query): runs again when it has one, or at the first change of the rest.
        const wait = (notReady: NotReadyError) => {
          let waiting = true;
          const wake = () => {
            if (!waiting) return;
            waiting = false;
            queueMicrotask(() => !disposed && !running && run());
          };
          let first = true;
          track(() => {
            if (!first) {
              wake();
              throw keepDependencies; // observed until the next run reads it: it would start over
            }
            first = false;
            // What an async function threw is only known once its reads are over: read again, for
            // Solid to suspend this pass on them.
            void (async () => call(args))().then(wake, (error) => error instanceof NotReadyError || wake());
            throw notReady;
          });
        };
        function run() {
          clearTimeout(timer);
          counters.runs++;
          running = true;
          sourceDown = false;
          let result: Promise<T> | T | undefined;
          let thrown: { error: unknown } | undefined;
          let notReady: NotReadyError | undefined;
          arming = true;
          try {
            // Solid re-runs this once when a read changes, before the reaction: only the arming
            // call runs the query.
            track(() => {
              if (!arming) {
                if (!running) return;
                // A pass that throws keeps its dependencies, one that returns releases them: what
                // the query reads stays observed until the next run, which would otherwise
                // stop and start the source again (and re-run for that, in a loop).
                dirty = true;
                throw keepDependencies;
              }
              try {
                result = call(args);
              } catch (error) {
                thrown = { error };
              }
            });
          } finally {
            arming = false;
          }
          const settled = thrown
            ? Promise.reject(thrown.error)
            : Promise.resolve(result as Promise<T> | T);
          void settled
            .then(
              (value) => {
                failures = 0;
                if (!dirty) sourceError = undefined;
                // Same content (a write that changes nothing here): the previous value keeps its
                // reference, so no reader sees a change. Compared once, for all of them.
                if (last && sameResult(last.current, value)) value = last.current as Awaited<T>;
                last = { current: value };
                if (!sourceDown) publish({ status: "ready", value });
              },
              (thrown: unknown) => {
                if (thrown instanceof NotReadyError) return void (notReady = thrown);
                const error = originalError(thrown);
                counters.errors++;
                if (sourceError?.error === error) sourceError = undefined; // told when it happened
                else if (onError) tell(onError, error);
                failures = retries(error) ? failures + 1 : 0;
                if (!sourceDown && (failures === 0 || failures >= attempts))
                  publish({ status: "error", error, value: last });
              },
            )
            .finally(() => {
              running = false;
              if (disposed) return;
              if (dirty) {
                dirty = false;
                run();
              } else if (notReady) wait(notReady);
              else if (failures > 0) {
                // ±25%: the queries that failed together do not all run at the same instant.
                const delay = Math.min(maxDelay, minDelay * 2 ** (failures - 1));
                timer = setTimeout(() => {
                  counters.retries++;
                  run();
                }, delay * (0.75 + Math.random() * 0.5));
              }
            });
        }
        counters.queries++;
        onCleanup(() => {
          counters.queries--;
          disposed = true;
          clearTimeout(timer);
          members.delete(key);
        });

        let first: Promise<T> | undefined;
        let resolveFirst: ((value: T) => void) | undefined;
        let rejectFirst: ((error: unknown) => void) | undefined;
        // Pending (a promise) only until the first result, then a plain value: the readers
        // never form an async lane once the query has a value.
        const read = createMemo<T>(
          () => {
            const current = state();
            if (current.status === "ready") {
              resolveFirst?.(current.value);
              return current.value;
            }
            if (current.status === "error") {
              rejectFirst?.(current.error);
              throw current.error;
            }
            return (first ??= new Promise<T>((resolve, reject) => {
              resolveFirst = resolve;
              rejectFirst = reject;
            })) as unknown as T;
          },
          { lazy: true },
        );
        let idle = false;
        run();
        return {
          read: () => {
            idle = false;
            if (untrack(state).status === "loading") reportWaiting();
            if (!insideLive()) return read();
            // Read by `live()`: the state itself, never a pending promise. Not loaded yet: reported
            // above, and `live()` sends "loading" instead of this value.
            const current = state();
            if (current.status === "ready") return current.value;
            if (current.status === "error") throw current.error;
            return undefined as T;
          },
        };
      }),
    ) as Member<T>;

  return markLiveQuery((...args: A): T => {
    const key = keyOf(args);
    let member = members.get(key);
    if (!member) {
      member = create(key, args);
      members.set(key, member);
    }
    return member.read();
  });
}

/** A stable key: arguments are compared by content, objects whatever their key order. */
function keyOf(value: LiveQueryKey): string {
  if (value === undefined) return "u";
  if (typeof value === "bigint") return `${value}n`;
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol")
      throw new TypeError(
        `createLiveQuery arguments must be plain values (got a ${typeof value})`,
      );
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(keyOf).join(",")}]`;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null)
    throw new TypeError(
      "createLiveQuery arguments must be plain values: numbers, strings, arrays, plain objects",
    );
  const record = value as Record<string, LiveQueryKey>;
  return `{${Object.keys(record)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${keyOf(record[k])}`)
    .join(",")}}`;
}
