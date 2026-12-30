// Internal: what the live queries and tasks tell `@reactivly/core/devtools`, when it is on. Same
// global as the sources (`shared/devtools.ts`), which the core does not import.

/** One live query (for one value of its arguments), or one task: identifies it, and names it. */
export interface Subject {
  kind: "query" | "task";
  /** Without a name, an error created where it is declared: the devtools show the file and line. */
  name: string | Error;
  /** Of a query. */
  args?: readonly unknown[];
}

export interface Run {
  /** The synchronous part of a query returned: what is read from now on is not tracked. */
  tracked(): void;
  /** A query read something not loaded yet: it runs again once it is. */
  waiting(): void;
  end(failed?: { error: unknown }): void;
}

export interface RunHook {
  /** `why`: when nothing changed. */
  run(subject: Subject, why?: "retry" | "again"): Run;
  /** A task reads its source, until the function returned is called. */
  follow(task: Subject): () => void;
  /** The last reader of the query left, or the task is over. */
  released(subject: Subject): void;
  /** A query is read, maybe by another one or by a task. */
  read(query: Subject): void;
  changed(query: Subject, why?: string): void;
}

export const devtools = (): RunHook | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("@reactivly/core/devtools")] as RunHook | undefined;

/** The `name` option, the name of the function, or where this is called from. */
export const nameFor = (option: string | undefined, fn: { name: string }): string | Error =>
  option || fn.name || new Error("declared here");
