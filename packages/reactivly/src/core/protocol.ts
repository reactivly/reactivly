// The wire format of `live()`: plain types, no import, shared by the server and the client
// sub-paths (which may only import types from the core).

/** Serializable error sent to the client. */
export interface LiveError {
  message: string;
  /**
   * Set by the client, never sent: the subscription itself failed or was lost, and is started again. The
   * others come from what the procedure reads.
   */
  lost?: true;
}

/** What a live subscription emits. */
export type LiveState<T> =
  | { status: "loading" }
  | { status: "ready"; value: T; refreshing: boolean }
  | { status: "error"; error: LiveError; value?: T };

/** The key of a row in a patched list: a string or a number, as JSON keeps it. */
export type LiveKey = string | number;

/**
 * The changes from the value the client has to the new one, as a tree that follows the shape of the
 * value: a patch of an object or of a list, with the patches of what they hold. `{}` changes nothing.
 */
export type LivePatch = LiveObjectPatch | LiveListPatch;

/** The changes of an object, by property. The three parts never name the same property. */
export interface LiveObjectPatch {
  key?: undefined;
  /** Properties to set, each with its whole new value. */
  set?: Record<string, unknown>;
  /** Names of the properties to delete. */
  unset?: string[];
  /** Properties holding an object or a list that changed inside. */
  in?: Record<string, LivePatch>;
}

/**
 * The changes of a list. Rows are found by `row[key]`.
 *
 * Applied in this order: drop `removed`, replace `updated` and patch `in` in place, then either rebuild
 * the list in `order` (when kept rows moved), or insert `added` at their indexes, in ascending order.
 */
export interface LiveListPatch {
  /** The property holding each row's key. */
  key: string;
  /** Keys of the rows that are gone. */
  removed?: LiveKey[];
  /** Rows to replace, with the same key. */
  updated?: unknown[];
  /** Rows that changed inside, by key. */
  in?: [key: LiveKey, patch: LivePatch][];
  /** New rows, with their index in the new list, by ascending index. */
  added?: [index: number, row: unknown][];
  /** Only when kept rows changed order: the keys of the whole new list. */
  order?: LiveKey[];
}

/**
 * What `live(fn, { patch })` emits: a {@link LiveState}, or a patch of the value the client
 * already has. Turn it back into a `LiveState` with `applyLiveUpdate` from
 * `@reactivly/core/client`.
 */
export type LiveUpdate<T> = LiveState<T> | { status: "patch"; patch: LivePatch; refreshing: boolean };

/** What is sent and compared as one value, never followed inside. */
type Leaf = string | number | bigint | boolean | symbol | null | undefined | Date | ((...args: never[]) => unknown);

/** The properties of a row that may key its list. */
type RowKey<Row> = { [K in keyof Row & string]-?: Row[K] extends LiveKey ? K : never }[keyof Row & string];

/** The object, or the rows of the list, held by a property. Shallow: recursive types would never end. */
type Holds<T> = Exclude<T, Leaf> extends infer U
  ? [U] extends [never]
    ? never
    : U extends readonly (infer Row)[]
      ? Exclude<Row, Leaf>
      : U
  : never;

type ObjectKeys<T> = { [K in keyof T as [Holds<T[K]>] extends [never] ? never : K]?: LivePatchKeys<T[K]> };

type KeysIn<T> = [T] extends [never]
  ? never
  : T extends readonly (infer Row)[]
    ? RowKey<Exclude<Row, Leaf>> | { key: RowKey<Exclude<Row, Leaf>>; rows?: ObjectKeys<Exclude<Row, Leaf>> }
    : ObjectKeys<T>;

/**
 * How to recognize the rows of the lists in a value of type `T`, in the shape of `T`: the name of
 * the property that keys the rows, for a list; the same for its properties, for an object.
 * `{ key, rows }` also gives the keys of the lists inside the rows.
 */
export type LivePatchKeys<T> = 0 extends 1 & T ? string | object : KeysIn<Exclude<T, Leaf>>;
