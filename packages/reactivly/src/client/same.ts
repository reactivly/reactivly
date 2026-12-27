// Comparing values by content.

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

/**
 * Same content, for plain values and dates. Anything else is only equal to itself. Close to `equal` of
 * the core, on purpose: the client imports no code from it, only types.
 */
function sameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!isObject(a) || !isObject(b)) return false;
  const proto = Object.getPrototypeOf(a) as unknown;
  if (proto !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown as unknown[]).length && a.findIndex((v, i) => !sameContent(v, b[i])) < 0; // sees holes
  if (a instanceof Date) return a.getTime() === (b as unknown as Date).getTime();
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameContent(a[k], b[k]));
}

/** Same content, for what the server sends: a new object with the same content is not a change. */
export function same(a: unknown, b: unknown): boolean {
  try {
    return sameContent(a, b);
  } catch {
    return false; // a value that contains itself
  }
}
