// Internal: what the sources tell `@reactivly/core/devtools`, when it is on. Through a global, so
// that no entry imports another: the devtools cost nothing to those who do not import them.
export interface SourceHook {
  /** `source` identifies what is read, under the name shown to the developer. */
  read(source: object, label: string): void;
  /** `why`: when it is not a change of the data (observed from now on, reconnected, failed). */
  changed(source: object, why?: string): void;
}

export const devtools = (): SourceHook | undefined =>
  (globalThis as Record<symbol, unknown>)[Symbol.for("@reactivly/core/devtools")] as SourceHook | undefined;
