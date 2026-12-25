// Internal: what becomes of an error nobody handles.
import type { LiveError } from "./protocol.js";

const isObject = (value: unknown): value is object =>
  (typeof value === "object" && value !== null) || typeof value === "function";

/**
 * The error that was thrown. Reading what failed (a source that is down, another live query) throws
 * Solid's own error around it, of a class it does not export: the same message, the real error as
 * its `cause`, and a node of its graph as its `source`.
 */
export function originalError(error: unknown): unknown {
  while (error instanceof Error && Object.hasOwn(error, "cause") && Object.hasOwn(error, "source")) {
    const { cause, source, message } = error as Error & { source: unknown };
    if (!isObject(source) || message !== (cause instanceof Error ? cause.message : String(cause))) break;
    error = cause;
  }
  return error;
}

/** Errors already told, to an `onError` or in the console. */
const told = new WeakSet<object>();

/** Gives an error to an `onError`, whose own failure must not stop the query, nor the process. */
export function tell(onError: (error: unknown) => unknown, error: unknown): void {
  if (isObject(error)) told.add(error);
  void (async () => onError(error))().catch((failure: unknown) =>
    console.error("[reactivly] `onError` failed:", failure)
  );
}

/**
 * The default `formatError`. The message of an error can hold what a client must not see (SQL, a
 * host, a path): it goes to the console of the server instead, once for all the subscribers. Except
 * for a thrown string or number: nothing tells one failure from the next, so each subscriber writes it.
 */
export function hideError(error: unknown): LiveError {
  if (!isObject(error) || !told.has(error)) {
    if (isObject(error)) told.add(error);
    console.error("[reactivly] live: an error, sent to the client as \"Internal error\" (see `formatError`):", error);
  }
  return { message: "Internal error" };
}
