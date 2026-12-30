// Internal: what the live queries tell `@reactivly/core/devtools`, when it is on. Same global as
// the sources (`shared/devtools.ts`), which the core does not import.
export interface QueryRun {
  /** The synchronous part of the query returned: what is read from now on is not tracked. */
  tracked(): void;
  /** It read something not loaded yet: it runs again once it is. */
  waiting(): void;
  end(failed?: { error: unknown }): void;
}

export interface QueryHook {
  run(query: object, name: string | undefined, args: readonly unknown[], retried: boolean): QueryRun;
  /** The last reader of the query left. */
  released(query: object): void;
  read(query: object, name: string | undefined, args: readonly unknown[]): void;
  changed(query: object): void;
}

export const devtools = (): QueryHook | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("@reactivly/core/devtools")] as QueryHook | undefined;
