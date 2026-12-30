// `@reactivly/core/devtools`: which live queries and tasks run, and why they ran again. Imports
// nothing at run time: the core and the sources report to a global, empty unless this is enabled.
import type { RunHook, Subject } from "../core/devtools.js";
import type { SourceHook } from "../shared/devtools.js";

export interface InspectedSource {
  /** `messages`, `messages[owner_id=alice]`, a channel, a file, or a live query. */
  name: string;
  /**
   * Changes received since it was first read. Still 0 after a write: it was not told, e.g. the
   * write is on another value than the one listened to.
   */
  changes: number;
}

/** A live query, for one value of its arguments, or a task. */
export interface Inspected {
  kind: "query" | "task";
  /**
   * `inbox("alice")`: the `name` option, the name of the function, or the file and line where it is
   * declared, then the arguments. Without parentheses for a task.
   */
  name: string;
  /** Of the last run. `waiting`: for the first value of one of the sources. */
  status: "running" | "waiting" | "ready" | "error";
  runs: number;
  errors: number;
  /** Duration of the last finished run, in ms. */
  duration: number | undefined;
  /**
   * What is followed, plain signals and stores excepted: what the last run of a query read before
   * its first `await`, or the source of a task.
   */
  sources: InspectedSource[];
}

export interface RunEvent {
  /** As in {@link Inspected}. */
  kind: "query" | "task";
  /** As in {@link Inspected}. */
  name: string;
  /** 1 for the first run. */
  run: number;
  /**
   * Why it ran: `["first read"]` (`["first run"]` for a task), `["retry"]`, `["again"]` (a task asked
   * for it), or the sources that changed since its previous run. `["signal"]` when none did: a
   * signal, a store or a memo, which the devtools do not see.
   */
  causes: string[];
  duration: number;
  error?: unknown;
}

export interface DevtoolsOptions {
  /** Called at the end of each run. Defaults to one line in the console; `false` for none. */
  log?: ((event: RunEvent) => void) | false;
}

export interface Devtools {
  /** The live queries read now, and the tasks that are not stopped. */
  inspect(): Inspected[];
  /**
   * Calls `listener` when what `inspect()` returns may have changed, once for all the changes of a
   * turn of the event loop. Returns the function that stops it.
   */
  onChange(listener: () => void): () => void;
  /** Turns the devtools off. */
  stop(): void;
}

interface Source extends InspectedSource {
  /** When it last changed, on the counter shared by the runs, and why. */
  at: number;
  why?: string;
}

interface Entry extends Inspected {
  sources: Source[];
  /** Changed since the last run started, and maybe not read any more: a task reads its source before it runs. */
  moved: Set<Source>;
  startedAt: number;
}

const KEY = Symbol.for("@reactivly/core/devtools");
const MAX_ARGS = 80;

/**
 * Follows the live queries and tasks of the process, for development: arguments of queries appear
 * in it. Call it once at startup, before the first query runs and the first task is created.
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
  const entries = new Map<Subject, Entry>();
  const sources = new WeakMap<object, Source>();
  let clock = 0;
  /** What the query running now, or the source of a task, reads: until its first `await`. */
  let reads: Set<Source> | undefined;

  const listeners = new Set<{ call: () => void }>();
  let telling: ReturnType<typeof setTimeout> | undefined;
  /** Later: never in the middle of an update of Solid, and once for many changes. */
  const touch = () => {
    if (listeners.size === 0) return;
    telling ??= setTimeout(() => {
      telling = undefined;
      for (const listener of [...listeners]) if (listeners.has(listener)) safely(listener.call);
    }, 0);
  };

  const entryOf = (subject: Subject): Entry => {
    let entry = entries.get(subject);
    if (!entry) {
      const { kind } = subject;
      entry = { kind, name: nameOf(subject), status: "waiting", runs: 0, errors: 0, duration: undefined, sources: [], moved: new Set(), startedAt: 0 };
      entries.set(subject, entry);
    }
    return entry;
  };
  const keepMoved = ({ sources, moved, startedAt }: Entry) => {
    for (const source of sources) if (source.at > startedAt) moved.add(source);
  };
  /** Gives `entry` the sources read from now on, until the function returned is called. */
  const collect = (entry: Entry) => {
    const outer = reads;
    const mine = (reads = new Set<Source>());
    return () => {
      reads = outer;
      // The source of a task is read before its run, which has yet to tell what changed.
      if (entry.kind === "task") keepMoved(entry);
      entry.sources = [...mine];
      touch();
    };
  };

  const hook: SourceHook & RunHook = {
    // A source, under its name, or a live query.
    read(key: object, name?: string) {
      let source = sources.get(key);
      if (!source) sources.set(key, (source = { name: name ?? nameOf(key as Subject), changes: 0, at: 0 }));
      reads?.add(source);
    },
    changed(key: object, why?: string) {
      const source = sources.get(key);
      if (!source) return;
      source.at = ++clock;
      source.why = why;
      if (!why) source.changes++;
      touch();
    },
    released(subject) {
      if (entries.delete(subject)) touch();
    },
    follow: (task) => collect(entryOf(task)),
    run(subject, why) {
      const entry = entryOf(subject);
      const { kind, name, moved } = entry;
      keepMoved(entry);
      const run = ++entry.runs;
      const causes =
        run === 1
          ? [kind === "task" ? "first run" : "first read"]
          : why
            ? [why]
            : [...moved].map(({ name, why }) => (why ? `${name} (${why})` : name));
      moved.clear();
      entry.status = "running";
      entry.startedAt = ++clock;
      const started = performance.now();
      // What the action of a task reads is not followed.
      const tracked = kind === "query" ? collect(entry) : () => {};
      touch();
      return {
        tracked,
        waiting() {
          entry.status = "waiting";
          touch();
        },
        end(failed) {
          const duration = (entry.duration = performance.now() - started);
          entry.status = failed ? "error" : "ready";
          if (failed) entry.errors++;
          touch();
          if (!log || globals[KEY] !== hook) return;
          const event: RunEvent = { kind, name, run, causes: causes.length ? causes : ["signal"], duration };
          if (failed) event.error = failed.error;
          safely(() => log(event));
        },
      };
    },
  };
  globals[KEY] = hook;

  return {
    inspect: () =>
      [...entries.values()].map(({ kind, name, status, runs, errors, duration, sources }) => ({
        kind,
        name,
        status,
        runs,
        errors,
        duration,
        sources: sources.map(({ name, changes }) => ({ name, changes })),
      })),
    onChange(call) {
      const listener = { call }; // the same function can be given twice
      if (globals[KEY] === hook) listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      if (globals[KEY] === hook) delete globals[KEY];
      entries.clear();
      listeners.clear();
      clearTimeout(telling);
    },
  };
}

/** A failing `log` or listener, async or not, must not change what the queries do. */
function safely(call: () => unknown) {
  void (async () => call())().catch((error: unknown) => console.error(error));
}

function print(event: RunEvent) {
  const { kind, name, run, causes, duration, error } = event;
  const line = `[reactivly] ${kind === "task" ? "task " : ""}${name}  run ${run}, ${Math.round(duration)} ms  <- ${causes.join(", ")}`;
  if (!("error" in event)) console.log(line);
  else console.log(`${line}  FAILED: ${error instanceof Error ? error.message : String(error)}`);
}

function nameOf({ kind, name, args }: Subject): string {
  const shown = (typeof name === "string" ? name : placeOf(name)) ?? kind;
  if (!args) return shown;
  const text = args
    .map((arg) => JSON.stringify(arg, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)) ?? "undefined")
    .join(", ");
  return `${shown}(${text.length > MAX_ARGS ? `${text.slice(0, MAX_ARGS)}…` : text})`;
}

/** `queries.ts:12`: where an error was created, the functions of the library left out. */
function placeOf(error: Error): string | undefined {
  let stack: unknown;
  try {
    stack = error.stack;
  } catch {
    // An `Error.prepareStackTrace` of the application, that fails, or does not return a text.
  }
  if (typeof stack !== "string") return undefined;
  const frames = stack.split("\n").flatMap((line) => {
    // "    at name (path:12:5)" or "    at path:12:5"; a dev server may add "?t=123" to the path.
    const [, path, at] = /^\s*at (?:.*? \()?(.+?)(?:\?[^/\\]*)?:(\d+):\d+\)?$/.exec(line) ?? [];
    if (!path) return [];
    const [, folder, file] = /^(.*?)([^/\\]*)$/.exec(path)!;
    return [{ folder, place: `${file}:${at}` }];
  });
  // The first one is in the core. In a bundle everything may be there: nothing to show then.
  return frames.find(({ folder }) => folder !== frames[0]!.folder)?.place;
}
