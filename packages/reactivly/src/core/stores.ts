// Internal: reading what `live()` sends. Solid's `deep` and `snapshot` see a store, not the store
// rows held by a plain array or object, such as `store.list.map((row) => row)`: without this, a
// change of a row was not sent, without an error.
import { $PROXY, deep, snapshot } from "@solidjs/signals";
import { assign } from "./patch.js";

const isObject = (value: unknown): value is object => value !== null && typeof value === "object";

const isStore = (value: object) => $PROXY in value;

/** Arrays and plain objects: what may hold store rows and be sent. */
function isContainer(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Values known to hold no store: one read by thousands of subscribers in an update is searched
 * once. Only for that update, since a value can be changed in place just after.
 */
let without: WeakSet<object> | undefined;

/** To call once the readers of an update have all read, before anything else can run. */
export function updateRead() {
  without = undefined;
}

function holdsStore(root: object, updating: boolean): boolean {
  if (updating && without?.has(root)) return false;
  const seen = new Set<object>([root]);
  for (const container of seen) {
    for (const item of Array.isArray(container) ? container : Object.values(container)) {
      if (!isObject(item) || seen.has(item)) continue;
      if (isStore(item)) return true;
      if (isContainer(item)) seen.add(item);
    }
  }
  if (!updating) return false;
  if (!without) {
    without = new WeakSet();
    queueMicrotask(updateRead); // if no reader got as far as calling it
  }
  without.add(root);
  return false;
}

/** A copy of plain containers with every store replaced by its snapshot; tracks them deeply. */
function copyWithSnapshots(value: unknown, copies: Map<object, unknown>): unknown {
  if (!isObject(value)) return value;
  if (isStore(value)) return snapshot(deep(value));
  if (!isContainer(value)) return value;
  if (copies.has(value)) return copies.get(value);
  const copy: Record<string, unknown> = Array.isArray(value) ? (new Array(value.length) as never) : {};
  copies.set(value, copy);
  for (const [name, item] of Object.entries(value)) assign(copy, name, copyWithSnapshots(item, copies));
  return copy;
}

/**
 * Reads a value; stores and projections are read deeply, so every key is tracked. `updating`: in
 * an update of Solid, whose readers all read before `updateRead()`.
 */
export function track<T>(fn: () => T, updating: boolean): T {
  const value = fn();
  if (!isObject(value)) return value;
  if (!isStore(value) && isContainer(value) && holdsStore(value, updating)) return copyWithSnapshots(value, new Map()) as T;
  return deep(value);
}

/** Tracked read, as a plain value safe to send (stores are snapshotted). */
export function read<T>(fn: () => T, updating: boolean): T {
  const value = track(fn, updating);
  return isObject(value) ? (snapshot(value) as T) : value;
}
