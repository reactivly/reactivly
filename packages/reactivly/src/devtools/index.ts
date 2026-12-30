// `@reactivly/core/devtools`: which live queries run, and why they ran again. Imports nothing at
// run time: the core and the sources report to a global, empty unless this is enabled.
import type { QueryHook } from "../core/devtools.js";
import type { SourceHook } from "../shared/devtools.js";

export interface InspectedSource {
  /** `messages`, `messages[owner_id=alice]`, a channel, a file, or another live query. */
  name: string;
  /**
   * Changes received since it was first read. Still 0 after a write: it was not told, e.g. the
   * write is on another value than the one this query listens to.
   */
  changes: number;
}

export interface InspectedQuery {
  /** `inbox("alice")`: the `name` option, or the name of the function, and the arguments. */
  name: string;
  /** `waiting`: for the first value of one of its sources. */
  status: "running" | "waiting" | "ready" | "error";
  runs: number;
  errors: number;
  /** Duration of the last finished run, in ms. */
  duration: number | undefined;
  /** What the last run read before its first `await`, plain signals and stores excepted. */
  sources: InspectedSource[];
}

export interface QueryRunEvent {
  /** As in {@link InspectedQuery}. */
  query: string;
  /** 1 for the first run. */
  run: number;
  /**
   * Why it ran: `["first read"]`, `["retry"]`, or the sources that changed since its previous
   * run. `["signal"]` when none did: a signal, a store or a memo, which the devtools do not see.
   */
  causes: string[];
  duration: number;
  error?: unknown;
}

export interface DevtoolsOptions {
  /** Called at the end of each run. Defaults to one line in the console; `false` for none. */
  log?: ((event: QueryRunEvent) => void) | false;
}

export interface Devtools {
  /** The live queries read now. */
  inspect(): InspectedQuery[];
  /** Turns the devtools off. */
  stop(): void;
}

interface Source extends InspectedSource {
  /** When it last changed, on the counter shared by the runs, and why. */
  at: number;
  why?: string;
}

interface Query extends InspectedQuery {
  sources: Source[];
  startedAt: number;
}

const KEY = Symbol.for("@reactivly/core/devtools");
const MAX_ARGS = 80;

/**
 * Follows the live queries of the process, for development: arguments of queries appear in it.
 * Call it once at startup, before the first query runs.
 *
 * ```ts
 * if (process.env.NODE_ENV !== "production") enableDevtools();
 * // inbox("alice")  run 3, 8 ms  <- messages[owner_id=alice]
 * ```
 */
export function enableDevtools(options: DevtoolsOptions = {}): Devtools {
  const globals = globalThis as Record<symbol, unknown>;
  if (globals[KEY]) throw new Error("The devtools are already enabled: call stop() first");
  const { log = print } = options;
  const queries = new Map<object, Query>();
  const sources = new WeakMap<object, Source>();
  let clock = 0;
  /** What the query running now reads, until its first `await`. */
  let reads: Set<Source> | undefined;

  const read = (key: object, name: string) => {
    let source = sources.get(key);
    if (!source) sources.set(key, (source = { name, changes: 0, at: 0 }));
    reads?.add(source);
  };
  const changed = (key: object, why?: string) => {
    const source = sources.get(key);
    if (!source) return;
    source.at = ++clock;
    source.why = why;
    if (!why) source.changes++;
  };

  const hook: SourceHook & QueryHook = {
    // A query read by another one is one of its sources.
    read: (key: object, name?: string, args?: readonly unknown[]) =>
      read(key, args ? nameOf(name, args) : name!),
    changed,
    released: (key) => void queries.delete(key),
    run(key, name, args, retried) {
      let query = queries.get(key);
      const first = !query;
      if (!query) {
        query = { name: nameOf(name, args), status: "running", runs: 0, errors: 0, duration: undefined, sources: [], startedAt: 0 };
        queries.set(key, query);
      }
      const current = query;
      const { startedAt } = current;
      const causes = first
        ? ["first read"]
        : retried
          ? ["retry"]
          : current.sources
              .filter((source) => source.at > startedAt)
              .map(({ name, why }) => (why ? `${name} (${why})` : name));
      const run = ++current.runs;
      current.status = "running";
      current.startedAt = ++clock;
      const started = performance.now();
      const outer = reads;
      const mine = (reads = new Set());
      return {
        tracked() {
          reads = outer;
          current.sources = [...mine];
        },
        waiting() {
          current.status = "waiting";
        },
        end(failed) {
          current.duration = performance.now() - started;
          current.status = failed ? "error" : "ready";
          if (failed) current.errors++;
          if (!log || globals[KEY] !== hook) return;
          const event: QueryRunEvent = {
            query: current.name,
            run,
            causes: causes.length ? causes : ["signal"],
            duration: current.duration,
          };
          if (failed) event.error = failed.error;
          try {
            log(event);
          } catch (error) {
            console.error(error); // a failing log must not change what the queries do
          }
        },
      };
    },
  };
  globals[KEY] = hook;

  return {
    inspect: () =>
      [...queries.values()].map(({ name, status, runs, errors, duration, sources }) => ({
        name,
        status,
        runs,
        errors,
        duration,
        sources: sources.map(({ name, changes }) => ({ name, changes })),
      })),
    stop() {
      if (globals[KEY] === hook) delete globals[KEY];
      queries.clear();
    },
  };
}

function print(event: QueryRunEvent) {
  const { query, run, causes, duration, error } = event;
  const line = `[reactivly] ${query}  run ${run}, ${Math.round(duration)} ms  <- ${causes.join(", ")}`;
  if (!("error" in event)) console.log(line);
  else console.log(`${line}  FAILED: ${error instanceof Error ? error.message : String(error)}`);
}

function nameOf(name: string | undefined, args: readonly unknown[]): string {
  const text = args
    .map((arg) => JSON.stringify(arg, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)) ?? "undefined")
    .join(", ");
  return `${name || "query"}(${text.length > MAX_ARGS ? `${text.slice(0, MAX_ARGS)}…` : text})`;
}
