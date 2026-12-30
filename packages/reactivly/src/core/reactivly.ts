import { live, liveStream, type LiveOptions, type LiveStreamOptions } from "./live.js";
import { createLiveQuery, type LiveQueryOptions, type LiveQueryRetry } from "./query.js";
import { createLiveTask, type LiveTaskOptions } from "./task.js";

/** The defaults of each function: those of one never apply to another. */
export interface ReactivlyOptions {
  /** For `createLiveQuery`. */
  query?: Omit<LiveQueryOptions, "name">;
  /** For `createLiveTask`. */
  task?: Omit<LiveTaskOptions, "name">;
  /** For `live` and `liveStream`. */
  live?: LiveOptions;
}

/** The functions of `@reactivly/core`, with the defaults of an application. */
export interface Reactivly {
  live: typeof live;
  liveStream: typeof liveStream;
  createLiveQuery: typeof createLiveQuery;
  createLiveTask: typeof createLiveTask;
}

// Options are read one by one, not spread: what an object gets from its class would be lost (the
// `signal` of a `Request`). `satisfies` fails when an option is added and forgotten here.

type Retry = LiveQueryOptions["retry"];

/** The `retry` of one call: `true` turns on that of the application, an object completes it. */
function mergeRetry(base: Retry, own: Retry): Retry {
  if (own === undefined) return base;
  if (!own) return false;
  if (own === true) return base || true;
  const from: LiveQueryRetry = typeof base === "object" ? base : {};
  return {
    minDelay: own.minDelay ?? from.minDelay,
    maxDelay: own.maxDelay ?? from.maxDelay,
    attempts: own.attempts ?? from.attempts,
    when: own.when?.bind(own) ?? from.when,
  } satisfies Record<keyof LiveQueryRetry, unknown>;
}

/** The options of a query or a task, completed by the defaults. */
const merge = (base: LiveQueryOptions, own: LiveQueryOptions | LiveTaskOptions = {}) =>
  ({
    retry: mergeRetry(base.retry, own.retry),
    onError: own.onError ?? base.onError,
    name: own.name,
  }) satisfies Record<keyof LiveQueryOptions | keyof LiveTaskOptions, unknown>;

/**
 * `live`, `liveStream`, `createLiveQuery` and `createLiveTask` with the default options of an
 * application, given once. Same signatures; an option given to one of them wins over its default.
 *
 * ```ts
 * // reactivly.ts
 * export const { live, liveStream, createLiveQuery, createLiveTask } = createReactivly({
 *   query: { retry: { attempts: 10 }, onError: (error) => logger.error(error) },
 *   live: { formatError: (error) => ({ message: isRefusal(error) ? error.message : "Server error" }) },
 * });
 * ```
 *
 * `retry` is completed field by field: `{ attempts: 3 }` keeps the other fields of the default,
 * `true` turns the default on, `false` turns it off. `undefined` always keeps the default.
 *
 * The options are read once: changing them later does nothing. Only `retry.when` still sees its
 * object, if it uses `this`.
 *
 * Two calls are independent, and the functions exported by `@reactivly/core` never change.
 */
export function createReactivly(options: ReactivlyOptions = {}): Reactivly {
  // Copies: changing `options` later does nothing. `when` keeps its object, which may be of a class.
  const query = merge({}, options.query);
  const task = merge({}, options.task);
  const formatError = options.live?.formatError;
  type Own = LiveStreamOptions & { patch?: unknown };
  /** The options of a stream: only `formatError` has a default. */
  const streamed = (own: Own = {}) =>
    ({
      signal: own.signal,
      patch: own.patch,
      formatError: own.formatError ?? formatError,
    }) satisfies Record<keyof Own, unknown> as LiveStreamOptions;

  return {
    live: ((read: Parameters<typeof live>[0], own?: Own) => live(read, streamed(own))) as typeof live,
    liveStream: ((fn: () => unknown, own?: Own) => liveStream(fn, streamed(own))) as typeof liveStream,
    createLiveQuery: (fn, own) => createLiveQuery(fn, merge(query, own)),
    createLiveTask: (source, action, own) => createLiveTask(source, action, merge(task, own)),
  };
}
