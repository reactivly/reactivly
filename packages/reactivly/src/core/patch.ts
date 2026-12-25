// Computes the patch from the value a client has to the new one (`live(fn, { patch })`).
import type { LiveKey, LiveListPatch, LiveObjectPatch, LivePatch } from "./protocol.js";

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
 * in common. A common object may have been changed in place since, which cannot be seen here. A
 * result that cannot be compared (a getter that throws) is a new one.
 */
export function sameResult(previous: unknown, next: unknown): boolean {
  try {
    if (!equal(previous, next)) return false;
    const objects = new Set<object>();
    someObject(previous, (object) => (objects.add(object), false));
    return !someObject(next, (object) => objects.has(object));
  } catch {
    return false;
  }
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

/** Beyond this, the size of a value no longer matters. Also ends the count on cycles, with the depth. */
const MAX_SIZE = 10_000;

/** How many values `value` holds, nested ones included, counted up to `max`. */
function sizeOf(value: unknown, max = MAX_SIZE, depth = 0): number {
  if (typeof value !== "object" || value === null || depth > 100) return 1;
  let size = 0;
  if (Array.isArray(value)) {
    for (const item of value) if ((size += sizeOf(item, max - size, depth + 1)) >= max) return size;
  } else if (isPlain(value)) {
    for (const k of Object.keys(value))
      if ((size += sizeOf((value as Record<string, unknown>)[k], max - size, depth + 1)) >= max) return size;
  }
  return size || 1;
}

/** The key of the rows of a list, and what follows inside them, from the `patch` option. */
function rowsOf(keys: unknown): { key: string; rows?: unknown } | undefined {
  if (typeof keys === "string") return { key: keys };
  const key = (keys as { key?: unknown } | undefined)?.key;
  return typeof key === "string" ? (keys as { key: string }) : undefined;
}

/** The keys of the rows, in order; `undefined` if a row is not an object with a unique key. */
function keysOf(list: readonly unknown[], key: string): Set<LiveKey> | undefined {
  const keys = new Set<LiveKey>();
  for (const row of list) {
    if (typeof row !== "object" || row === null) return undefined;
    const k = (row as Record<string, unknown>)[key];
    if (!isKey(k)) return undefined;
    keys.add(k);
  }
  return keys.size === list.length ? keys : undefined; // else a key found twice
}

const warned = new Set<string>();

function warnKey(path: string, key: string) {
  const list = path ? `the list "${path}"` : "the list";
  const message = `[reactivly] live({ patch }): the rows of ${list} have no unique "${key}": it is sent whole.`;
  if (process.env.NODE_ENV === "production" || warned.has(message)) return;
  warned.add(message);
  console.warn(message);
}

/**
 * From this depth, the pairs of objects compared are remembered: shared objects are then compared
 * once, and cycles end. Not before: it would cost a third more on a usual list, for nothing.
 */
const REMEMBER_FROM = 4;

/** The two values have the same content. */
const SAME = Symbol("same");
/** The new value is to be sent whole. */
const WHOLE = Symbol("whole");
type Change = typeof SAME | typeof WHOLE | LivePatch;

/** A pair of objects already met, for shared objects (compared once) and cycles (`change` not known yet). */
interface Met {
  prev: object;
  change?: Change;
  cost: number;
  base: unknown;
  /** On the first pair of a new object: its other pairs, by previous object. Rare, so created then. */
  others?: Map<object, Met>;
}

/**
 * Compares what a client has with the new value. `patch` is what to send, `{}` for the same
 * content, or `undefined` when the new value should be sent whole: another kind of value, or a
 * patch that would carry as many values as the value itself. `base` is a copy of `next`, for the
 * next comparison: it takes from `prev` all that did not change.
 *
 * Objects are compared property by property, at any depth; a property set to `undefined` counts
 * as absent, as in JSON. A list whose rows have a key in `keys` (the `patch` option of `live`) is
 * compared row by row, any other is sent whole as soon as it changes.
 *
 * `prev` is never the value given to `live`, but the copy made by the previous comparison: a value
 * changed in place is still seen as changed. Throws on what has no copy.
 */
export function diff(prev: unknown, next: unknown, keys: unknown): { patch: LivePatch | undefined; base: unknown } {
  const copies = new Map<object, unknown>();
  const met = new Map<object, Met>();
  // Besides its change, each comparison gives these two, to read at once.
  let cost = 0; // the values its change carries
  let base: unknown;

  const same = (value: unknown): Change => ((cost = 0), (base = value), SAME);
  const whole = (value: unknown): Change => ((cost = sizeOf(value)), (base = copy(value, copies)), WHOLE);

  /** `overhead`: what a patch costs its parent, and a whole value does not (the key of a row). */
  function compare(a: unknown, b: unknown, keys: unknown, path: string, depth: number, overhead: number): Change {
    if (a === b) return same(a);
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return whole(b);
    const list = Array.isArray(a) && Array.isArray(b);
    if (!list && !(isPlain(a) && isPlain(b))) return equal(a, b) ? same(a) : whole(b);

    const change = () =>
      list
        ? compareLists(a, b as unknown[], keys, path, depth, overhead)
        : compareObjects(a as Record<string, unknown>, b as Record<string, unknown>, keys, path, depth, overhead);
    if (depth < REMEMBER_FROM) return change();

    const first = met.get(b);
    let pair = first?.prev === a ? first : first?.others?.get(a);
    if (!pair) {
      pair = { prev: a, cost: 0, base: undefined };
      if (first) (first.others ??= new Map()).set(a, pair);
      else met.set(b, pair);
      pair.change = change();
    } else if (pair.change === undefined) {
      pair.change = equal(a, b) ? same(a) : whole(b); // inside itself: a patch cannot say so
    } else {
      cost = pair.cost;
      base = pair.base;
    }
    pair.cost = cost;
    pair.base = base;
    return pair.change;
  }

  function compareObjects(
    a: Record<string, unknown>,
    b: Record<string, unknown>,
    keys: unknown,
    path: string,
    depth: number,
    overhead: number
  ): Change {
    const patch: LiveObjectPatch = {};
    let changed: Map<string, unknown> | undefined; // the new base of what changed
    let carried = 0;
    const names = Object.keys(b);
    let sameNames = true; // every property of `b` is in `a`, none is undefined
    for (const name of names) {
      const value = b[name];
      if (value === undefined) {
        sameNames = false;
        continue;
      }
      const has = Object.hasOwn(a, name);
      if (!has) sameNames = false;
      const old = has ? a[name] : undefined;
      if (old === value) continue;
      let change: Change;
      if (typeof value !== "object" || value === null) {
        change = WHOLE;
        cost = 1;
        base = copy(value, copies); // throws on a function
      } else {
        const inside = typeof keys === "object" && keys !== null && Object.hasOwn(keys, name);
        const nested = inside ? (keys as Record<string, unknown>)[name] : undefined;
        change = compare(old, value, nested, nested === undefined ? "" : path ? `${path}.${name}` : name, depth + 1, 0);
      }
      if (change === SAME) continue;
      carried += cost;
      (changed ??= new Map()).set(name, base);
      if (change === WHOLE) assign((patch.set ??= {}), name, value);
      else assign((patch.in ??= {}), name, change);
    }
    const oldNames = Object.keys(a);
    if (!sameNames || oldNames.length !== names.length)
      for (const name of oldNames)
        if (a[name] !== undefined && (!Object.hasOwn(b, name) || b[name] === undefined))
          carried += (patch.unset ??= []).push(name) && 1;
    if (!changed && !patch.unset) return same(a);

    const next: Record<string, unknown> = {};
    for (const name of names)
      if (b[name] !== undefined) assign(next, name, changed?.has(name) ? changed.get(name) : a[name]);
    return patchOrWhole(patch, carried, b, next, overhead);
  }

  function compareLists(
    a: readonly unknown[],
    b: readonly unknown[],
    keys: unknown,
    path: string,
    depth: number,
    overhead: number
  ): Change {
    const by = rowsOf(keys);
    const nextKeys = by && keysOf(b, by.key);
    if (by && !nextKeys) warnKey(path, by.key);
    const prevKeys = nextKeys && keysOf(a, by!.key);
    if (!nextKeys || !prevKeys) return equal(a, b) ? same(a) : whole(b);

    const { key, rows } = by!;
    const before = new Map<LiveKey, unknown>();
    let index = 0;
    for (const k of prevKeys) before.set(k, a[index++]);
    const patch: LiveListPatch = { key };
    const next: unknown[] = new Array(b.length);
    const kept: LiveKey[] = [];
    let carried = 0;
    let changed = a.length !== b.length;
    index = 0;
    for (const k of nextKeys) {
      const i = index++;
      const row = b[i];
      if (!before.has(k)) {
        (patch.added ??= []).push([i, row]);
        next[i] = copy(row, copies);
        carried += sizeOf(row);
        continue;
      }
      kept.push(k);
      const change = compare(before.get(k), row, rows, path, depth + 1, 1);
      next[i] = base;
      if (change === SAME) continue;
      if (change === WHOLE) {
        (patch.updated ??= []).push(row);
        carried += cost;
      } else {
        (patch.in ??= []).push([k, change]);
        carried += 1 + cost;
      }
    }
    index = 0;
    let moved = false;
    for (const k of prevKeys) {
      if (!nextKeys.has(k)) carried += (patch.removed ??= []).push(k) && 1;
      else if (kept[index++] !== k) moved = true;
    }
    if (moved) {
      patch.order = [...nextKeys];
      carried += b.length;
    }
    changed ||= !!(patch.added ?? patch.updated ?? patch.in ?? patch.order);
    return changed ? patchOrWhole(patch, carried, b, next, overhead) : same(a);
  }

  function patchOrWhole(patch: LivePatch, carried: number, value: object, next: unknown, overhead: number): Change {
    // Counted only until it is more than the patch carries: usually a few values.
    const isWhole = carried + overhead >= sizeOf(value, Math.min(MAX_SIZE, carried + overhead + 1));
    cost = isWhole ? sizeOf(value) : carried;
    base = next;
    return isWhole ? WHOLE : patch;
  }

  const change = compare(prev, next, keys, "", 0, 0);
  return { patch: change === SAME ? {} : change === WHOLE ? undefined : change, base };
}
