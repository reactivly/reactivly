// Computes the patch from the list a client has to the new one (`live(fn, { key })`).
import type { LiveKey, LivePatch } from "./protocol.js";

const isKey = (k: unknown): k is LiveKey =>
  typeof k === "string" || (typeof k === "number" && Number.isFinite(k));

/** Plain objects, with or without a prototype (rows of `node:sqlite` have none). */
const isPlain = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Same JSON content: plain objects, arrays, dates and primitives. */
export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  // `structuredClone` gives a prototype to objects that have none: both are plain.
  const plain = isPlain(a);
  if (plain ? !isPlain(b) : Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    if (a.length !== other.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal(a[i], other[i])) return false;
    return true;
  }
  if (a instanceof Date) return a.getTime() === (b as Date).getTime();
  if (!plain) return false; // other classes: by reference
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.hasOwn(b, k)) return false;
    if (!equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/**
 * A deep copy of plain data, several times faster than `structuredClone`, which copies the
 * rest (class instances, maps...) and throws on what has no copy (functions, symbols).
 */
export function copy<T>(value: T): T;
export function copy(value: unknown): unknown {
  if (typeof value === "function" || typeof value === "symbol") return structuredClone(value);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => copy(item));
  if (!isPlain(value)) return structuredClone(value);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value)) {
    const v = copy((value as Record<string, unknown>)[k]);
    // Assigning `__proto__` (a key `JSON.parse` can create) would set the prototype.
    if (k === "__proto__")
      Object.defineProperty(out, k, { value: v, enumerable: true, configurable: true, writable: true });
    else out[k] = v;
  }
  return out;
}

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
  same?: unknown[]
): LivePatch<Row> | undefined {
  if (!Array.isArray(prev) || !Array.isArray(next)) return undefined;
  const prevKeys = keysOf(prev, key);
  const nextKeys = keysOf(next, key);
  if (!prevKeys || !nextKeys) return undefined;

  const before = new Map<LiveKey, unknown>();
  prevKeys.forEach((k, i) => before.set(k, prev[i]));
  const after = new Set(nextKeys);

  const updated: Row[] = [];
  const added: [number, Row][] = [];
  const kept: LiveKey[] = [];
  nextKeys.forEach((k, i) => {
    const row = next[i] as Row;
    if (!before.has(k)) return void added.push([i, row]);
    kept.push(k);
    const old = before.get(k);
    if (old !== row && !equal(old, row)) updated.push(row);
    else if (same) same[i] = old;
  });
  if (updated.length + added.length >= next.length) return undefined;

  const removed = prevKeys.filter((k) => !after.has(k));
  let moved = false;
  for (let i = 0, j = 0; i < prevKeys.length && !moved; i++) {
    const k = prevKeys[i]!;
    if (after.has(k)) moved = kept[j++] !== k;
  }

  const patch: LivePatch<Row> = { key };
  if (removed.length) patch.removed = removed;
  if (updated.length) patch.updated = updated;
  if (added.length) patch.added = added;
  if (moved) patch.order = nextKeys;
  return patch;
}
