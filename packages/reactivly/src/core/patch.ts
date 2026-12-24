// Computes the patch from the list a client has to the new one (`live(fn, { key })`).
import type { LiveKey, LivePatch, LiveRowChange } from "./protocol.js";

const isKey = (k: unknown): k is LiveKey =>
  typeof k === "string" || (typeof k === "number" && Number.isFinite(k));

/** Plain objects, with or without a prototype (rows of `node:sqlite` have none). */
const isPlain = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Same JSON content: plain objects, arrays, dates and primitives. `compared` has the pairs of
 * objects already met, for cycles and shared objects: such a pair is equal so far, as the first
 * difference ends the whole comparison. Created for nested values only: most rows are flat.
 */
export function equal(a: unknown, b: unknown, compared?: Map<object, Set<object>>): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  // `structuredClone` gives a prototype to objects that have none: both are plain.
  const plain = isPlain(a);
  if (plain ? !isPlain(b) : Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return a.getTime() === (b as Date).getTime();
  const list = Array.isArray(a);
  if (!plain && !list) return false; // other classes: by reference
  if (compared) {
    const others = compared.get(a);
    if (others?.has(b)) return true;
    if (others) others.add(b);
    else compared.set(a, new Set([b]));
  }
  if (list) {
    const other = b as unknown[];
    if (a.length !== other.length) return false;
    for (let i = 0; i < a.length; i++)
      if (a[i] !== other[i] && !equal(a[i], other[i], (compared ??= new Map()))) return false;
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k)) return false;
    const x = (a as Record<string, unknown>)[k];
    const y = (b as Record<string, unknown>)[k];
    if (x !== y && !equal(x, y, (compared ??= new Map()))) return false;
  }
  return true;
}

/** Calls `visit` with each object of `value` once, until it returns true; whether it did. */
function someObject(value: unknown, visit: (object: object) => boolean): boolean {
  if (typeof value !== "object" || value === null) return false;
  const seen = new Set<object>([value]);
  for (const object of seen) {
    if (visit(object)) return true;
    if (!Array.isArray(object) && !isPlain(object)) continue;
    for (const item of Object.values(object) as unknown[])
      if (typeof item === "object" && item !== null) seen.add(item);
  }
  return false;
}

/**
 * Whether a new result of a query can be dropped for the previous one: same content, and no object
 * in common. A common object may have been changed in place since, which cannot be seen here.
 */
export function sameResult(previous: unknown, next: unknown): boolean {
  if (!equal(previous, next)) return false;
  const objects = new Set<object>();
  someObject(previous, (object) => (objects.add(object), false));
  return !someObject(next, (object) => objects.has(object));
}

/**
 * A deep copy of plain data, about twice as fast as `structuredClone`, which copies the
 * rest (class instances, maps...) and throws on what has no copy (functions, symbols). An object
 * found several times is copied once, as `structuredClone` does: `copies` has the copy of each
 * object already met, registered before its content for cycles. Pass the same map to copy
 * several rows of a list.
 */
export function copy<T>(value: T, copies?: Map<object, unknown>): T;
export function copy(value: unknown, copies = new Map<object, unknown>()): unknown {
  if (typeof value === "function" || typeof value === "symbol") return structuredClone(value);
  if (typeof value !== "object" || value === null) return value;
  const known = copies.get(value);
  if (known) return known;
  if (Array.isArray(value)) {
    const list: unknown[] = new Array(value.length);
    copies.set(value, list);
    value.forEach((item, i) => (list[i] = copy(item, copies)));
    return list;
  }
  if (!isPlain(value)) {
    const clone = structuredClone(value);
    copies.set(value, clone);
    return clone;
  }
  const out: Record<string, unknown> = {};
  copies.set(value, out);
  for (const k of Object.keys(value)) assign(out, k, copy((value as Record<string, unknown>)[k], copies));
  return out;
}

/** `target[k] = value`, also for `__proto__` (a key `JSON.parse` can create). */
export function assign(target: Record<string, unknown>, k: string, value: unknown) {
  if (k === "__proto__")
    Object.defineProperty(target, k, { value, enumerable: true, configurable: true, writable: true });
  else target[k] = value;
}

/**
 * What changed from `old` to `row`, property by property; `undefined` if nothing did.
 * A property set to `undefined` counts as absent, as in JSON.
 */
function changeOf(
  old: Record<string, unknown>,
  row: Record<string, unknown>,
  k: LiveKey
): LiveRowChange<Record<string, unknown>> | undefined {
  let set: Record<string, unknown> | undefined;
  let unset: string[] | undefined;
  const names = Object.keys(row);
  let sameNames = true; // every property of `row` is in `old`, none is undefined
  for (const name of names) {
    const value = row[name];
    if (value === undefined) sameNames = false;
    else if (!Object.hasOwn(old, name)) {
      sameNames = false;
      assign((set ??= {}), name, value);
    } else if (!equal(old[name], value)) assign((set ??= {}), name, value);
  }
  const oldNames = Object.keys(old);
  if (!sameNames || oldNames.length !== names.length)
    for (const name of oldNames)
      if (old[name] !== undefined && (!Object.hasOwn(row, name) || row[name] === undefined))
        (unset ??= []).push(name);
  if (!set && !unset) return undefined;
  return unset ? [k, set ?? {}, unset] : [k, set!];
}

const sizeOf = (row: unknown) => Object.keys(row as object).length;

/** Keys of a list, in order; `undefined` if a row is not an object with a unique key. */
function keysOf(list: readonly unknown[], key: string): LiveKey[] | undefined {
  const keys: LiveKey[] = [];
  const seen = new Set<LiveKey>();
  for (const row of list) {
    if (typeof row !== "object" || row === null) return undefined;
    const k = (row as Record<string, unknown>)[key];
    if (!isKey(k) || seen.has(k)) return undefined;
    seen.add(k);
    keys.push(k);
  }
  return keys;
}

/**
 * The patch from `prev` to `next`, or `undefined` when the full value should be sent: not two
 * lists, a row without a unique string or number key, or a patch that would carry as many rows
 * as the list itself.
 *
 * With `partial`, a row of which only some properties changed goes in `changed`, with these
 * properties only. The full value is then sent when the patch would carry as many properties
 * as the list, so a patch is still worth it when every row changed a little.
 *
 * Rows are compared by content (a same reference is equal at once). `live` keeps a copy of
 * what it sent as `prev`, so a row mutated in place is still seen as changed.
 *
 * `same` receives, at the index of each unchanged row in `next`, the equal row of `prev`:
 * the next copy reuses it instead of copying the row again.
 */
export function diffList<Row>(
  prev: unknown,
  next: unknown,
  key: string,
  same?: unknown[],
  partial = false
): LivePatch<Row> | undefined {
  if (!Array.isArray(prev) || !Array.isArray(next)) return undefined;
  const prevKeys = keysOf(prev, key);
  const nextKeys = keysOf(next, key);
  if (!prevKeys || !nextKeys) return undefined;

  const before = new Map<LiveKey, unknown>();
  prevKeys.forEach((k, i) => before.set(k, prev[i]));
  const after = new Set(nextKeys);

  const updated: Row[] = [];
  const changed: LiveRowChange<Row>[] = [];
  // How much the patch carries: rows, or properties with `partial`.
  const size = (row: unknown) => (partial ? sizeOf(row) : 1);
  let carried = 0;
  const added: [number, Row][] = [];
  const kept: LiveKey[] = [];
  nextKeys.forEach((k, i) => {
    const row = next[i] as Row;
    if (!before.has(k)) {
      carried += size(row);
      return void added.push([i, row]);
    }
    kept.push(k);
    const old = before.get(k);
    if (partial && isPlain(old as object) && isPlain(row as object)) {
      const change = changeOf(old as Record<string, unknown>, row as Record<string, unknown>, k);
      if (change) {
        const changeSize = 1 + sizeOf(change[1]) + (change[2]?.length ?? 0);
        const rowSize = size(row);
        carried += Math.min(changeSize, rowSize);
        if (changeSize < rowSize) changed.push(change as LiveRowChange<Row>);
        else updated.push(row); // nearly everything changed: the row itself is as small
        return;
      }
    } else if (old !== row && !equal(old, row)) {
      carried += size(row);
      return void updated.push(row);
    }
    if (same) same[i] = old;
  });
  // Counts the list only until it carries more than the patch: usually a few rows.
  let total = 0;
  for (let i = 0; i < next.length && total <= carried; i++) total += size(next[i]);
  if (carried >= total) return undefined;

  const removed = prevKeys.filter((k) => !after.has(k));
  let moved = false;
  for (let i = 0, j = 0; i < prevKeys.length && !moved; i++) {
    const k = prevKeys[i]!;
    if (after.has(k)) moved = kept[j++] !== k;
  }

  const patch: LivePatch<Row> = { key };
  if (removed.length) patch.removed = removed;
  if (updated.length) patch.updated = updated;
  if (changed.length) patch.changed = changed;
  if (added.length) patch.added = added;
  if (moved) patch.order = nextKeys;
  return patch;
}
