// The wire format of `live()`: plain types, no import, shared by the server and the client
// sub-paths (which may only import types from the core).

/** Serializable error sent to the client. */
export interface LiveError {
  message: string;
}

/** What a live subscription emits. */
export type LiveState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; refreshing: boolean }
  | { status: "error"; error: LiveError; value?: T };

/** The key of a row in a patched list: a string or a number, as JSON keeps it. */
export type LiveKey = string | number;

/** The rows of a list type. */
export type LiveRow<T> = NonNullable<T> extends readonly (infer R)[] ? R : never;

/** The properties of a row that can key a patched list. */
export type LiveKeyOf<T> = Extract<keyof LiveRow<T>, string>;

/**
 * What changed inside a row: its key, the properties to set (each with its whole new value,
 * nested data included), and the names of the properties to delete.
 */
export type LiveRowChange<Row> = [key: LiveKey, set: Partial<Row>, unset?: string[]];

/**
 * The changes from the list the client has to the new one. Rows are found by `row[key]`.
 *
 * Applied in this order: drop `removed`, replace `updated` and edit `changed` in place, then either rebuild the
 * list in `order` (when kept rows moved), or insert `added` at their indexes, in ascending order.
 */
export interface LivePatch<Row> {
  /** The property holding each row's key. */
  key: string;
  /** Keys of the rows that are gone. */
  removed?: LiveKey[];
  /** Rows whose content changed, with the same key. */
  updated?: Row[];
  /** Rows of which only some properties changed. Only with the `partial` option of `live`. */
  changed?: LiveRowChange<Row>[];
  /** New rows, with their index in the new list, by ascending index. */
  added?: [index: number, row: Row][];
  /** Only when kept rows changed order: the keys of the whole new list. */
  order?: LiveKey[];
}

/**
 * What `live(fn, { key })` emits: a {@link LiveState}, or a patch of the list the client
 * already has. Turn it back into a `LiveState` with `applyLiveUpdate` from
 * `@reactivly/core/client`.
 */
export type LiveUpdate<T> =
  | LiveState<T>
  | { status: "patch"; patch: LivePatch<LiveRow<T>>; refreshing: boolean };
