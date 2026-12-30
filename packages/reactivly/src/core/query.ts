import {
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  NotReadyError,
  onCleanup,
  runWithOwner,
  untrack,
  type Accessor,
} from "@solidjs/signals";
import { devtools, nameFor, type Run, type Subject } from "./devtools.js";
import { originalError, tell } from "./errors.js";
import { sameResult } from "./patch.js";
import { createRunner, type RetryOptions } from "./runner.js";
import { counters } from "./stats.js";
import { createTracker } from "./tracker.js";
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

export interface LiveQueryRetry extends RetryOptions {
  /**
   * After this many failures in a row, the readers get the error, and the attempts go on.
   * Never by default: they keep the last value, or stay loading, until an attempt succeeds.
   */
  attempts?: number;
  /**
   * Called with every error: only decides, see `onError` to log. `false` for a final refusal (not
   * allowed, not found): the readers get it at once, and the query waits for the next change. Every
   * error is retried by default.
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
  /** Shown by `@reactivly/core/devtools`. Defaults to the name of the function, or its file and line. */
  name?: string;
}

type State<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "error"; error: unknown; value?: { current: T } };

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
  const name = nameFor(options.name, fn);
  return markLiveQuery((...args: A): T => {
    const key = keyOf(args);
    let member = members.get(key);
    if (!member) {
      // Another live query read by this one suspends it, as in a memo: `live()` only sees this one.
      const call = () => withWaiting(undefined, () => fn(...args));
      member = createMember(call, { kind: "query", name, args }, options, () => members.delete(key));
      members.set(key, member);
    }
    return member.read();
  });
}

/** The query for one value of its arguments: runs while someone reads it, for all its readers. */
function createMember<T>(call: () => Promise<T> | T, self: Subject, options: LiveQueryOptions, released: () => void): Member<T> {
  const { onError, retry } = options;
  const { attempts = Infinity } = typeof retry === "object" ? retry : {};

  const create = (dispose: () => void): Member<T> => {
    let idle = false;
    let disposed = false;
    const [state, setState] = createSignal<State<T>>(
      { status: "loading" },
      {
        equals: false,
        // The last reader left (`live()` reads the state, a Solid composition reads it through
        // `settled`). Released after the current flush, unless a reader comes back meanwhile (a
        // reader moving to another key, then back).
        unobserved: () => {
          idle = true;
          queueMicrotask(() => idle && !disposed && dispose());
        },
      }
    );
    let shown: State<T> = { status: "loading" };
    const publish = (next: State<T>) => {
      if (disposed) return;
      // The same value changes nothing for the queries and tasks that read this one.
      if (shown.status !== "ready" || next.status !== "ready" || !Object.is(shown.value, next.value))
        devtools()?.changed(self, shown.status === "loading" && next.status === "ready" ? "loaded" : undefined);
      setState((shown = next));
    };

    let last: { current: T } | undefined;
    /** A source went down during the run: readers have the error, the next run decides. */
    let sourceDown = false;
    /** Given to `onError` when a source went down during a run: the next run fails with it too. */
    let sourceError: { error: unknown } | undefined;

    let inspected: Run | undefined;
    /** The next run is a retry, unless something changes before. */
    let retrying = false;
    const tracker = createTracker({
      running: () => runner.running,
      changed: () => {
        retrying = false;
        runner.request();
      },
      // A change too: the query runs, and its readers get the error with the last value.
      failed: (thrown) => {
        if (disposed) return;
        const error = originalError(thrown);
        const { running } = runner;
        retrying = false;
        runner.request();
        if (!running) return;
        if (onError && (!sourceError || sourceError.error !== error)) {
          sourceError = { error };
          tell(onError, error);
        }
        if (runner.retries(error)) return; // readers keep the last value
        // Not after the run, which may take long, or never end.
        sourceDown = true;
        publish({ status: "error", error, value: last });
      },
    });
    const wake = () => queueMicrotask(() => !runner.running && runner.request());

    const runner = createRunner<T>({
      start: () => {
        sourceDown = false;
        return tracker.call(() => {
          inspected = devtools()?.run(self, retrying ? "retry" : undefined);
          retrying = false;
          try {
            return call();
          } finally {
            inspected?.tracked();
          }
        });
      },
      retry,
      onError,
      counters,
      succeeded: (value) => {
        inspected?.end();
        if (!runner.dirty) sourceError = undefined;
        // Same content (a write that changes nothing here): the previous value keeps its
        // reference, so no reader sees a change. Compared once, for all of them.
        if (last && sameResult(last.current, value)) value = last.current;
        last = { current: value };
        if (!sourceDown) publish({ status: "ready", value });
      },
      postponed: (thrown) => {
        if (!(thrown instanceof NotReadyError)) return undefined;
        inspected?.waiting();
        return () => tracker.wait(thrown, call, wake);
      },
      silent: (error) => {
        if (!sourceError || sourceError.error !== error) return false;
        sourceError = undefined; // told when it happened
        return true;
      },
      failed: (error, failures) => {
        inspected?.end({ error });
        retrying = failures > 0 && !runner.dirty;
        if (!sourceDown && (failures === 0 || failures >= attempts))
          publish({ status: "error", error, value: last });
      },
    });
    counters.queries++;
    onCleanup(() => {
      counters.queries--;
      disposed = true;
      devtools()?.released(self);
      runner.stop();
      released();
    });

    const settled = createSettled(state);
    runner.request();
    return {
      read: () => {
        idle = false;
        devtools()?.read(self);
        if (untrack(state).status === "loading") reportWaiting();
        if (!insideLive()) return settled();
        // Read by `live()`: the state itself, never a pending promise. Not loaded yet: reported
        // above, and `live()` sends "loading" instead of this value.
        const current = state();
        if (current.status === "ready") return current.value;
        if (current.status === "error") throw current.error;
        return undefined as T;
      },
    };
  };
  // Owned by no reader: a member outlives the reader that created it, until it has none.
  return runWithOwner(null, () => createRoot(create)) as Member<T>;
}

/**
 * The value, for a Solid composition. Pending (a promise) only until the first result, then a plain
 * value: the readers never form an async lane once the query has a value.
 */
function createSettled<T>(state: Accessor<State<T>>): Accessor<T> {
  let first: Promise<T> | undefined;
  let resolveFirst: ((value: T) => void) | undefined;
  let rejectFirst: ((error: unknown) => void) | undefined;
  return createMemo<T>(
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
    { lazy: true }
  );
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
