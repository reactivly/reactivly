import { live, liveStream, type LiveOptions } from "./live.js";
import { createLiveQuery, type LiveQueryOptions } from "./query.js";
import type { RetryOptions } from "./runner.js";
import { createLiveTask, type LiveTaskOptions } from "./task.js";

/** The defaults of each function: those of one never apply to another. */
export interface ReactivlyOptions {
  /** For `createLiveQuery`. */
  query?: LiveQueryOptions;
  /** For `createLiveTask`. */
  task?: LiveTaskOptions;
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

type Retry = boolean | RetryOptions | undefined;

/** The `retry` of one call: `true` turns on that of the application, an object completes it. */
function mergeRetry(base: Retry, own: Retry): Retry {
  if (own === undefined) return base;
  if (!own) return false;
  if (own === true) return base || true;
  const given = Object.entries(own).filter(([, value]) => value !== undefined);
  return { ...(typeof base === "object" ? base : {}), ...Object.fromEntries(given) };
}

/** `retry` and `onError`, as given to a query or a task, completed by the defaults. */
function merge<O extends LiveQueryOptions | LiveTaskOptions>(base: O | undefined, own: O | undefined): O {
  return {
    ...own,
    retry: mergeRetry(base?.retry, own?.retry),
    onError: own?.onError ?? base?.onError,
  } as O;
}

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
 * Two calls are independent, and the functions exported by `@reactivly/core` never change.
 */
export function createReactivly(options: ReactivlyOptions = {}): Reactivly {
  const { query, task } = options;
  const formatError = options.live?.formatError;
  /** The options of a stream: only `formatError` has a default. */
  const streamed = <O extends LiveOptions>(own: O | undefined) =>
    ({ ...own, formatError: own?.formatError ?? formatError }) as O;

  return {
    live: ((read: Parameters<typeof live>[0], own?: LiveOptions) => live(read, streamed(own))) as typeof live,
    liveStream: ((fn: () => unknown, own?: LiveOptions) => liveStream(fn, streamed(own))) as typeof liveStream,
    createLiveQuery: (fn, own) => createLiveQuery(fn, merge(query, own)),
    createLiveTask: (source, action, own) => createLiveTask(source, action, merge(task, own)),
  };
}
