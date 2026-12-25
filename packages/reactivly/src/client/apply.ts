// Applying what `live()` emits: whole states and patches.
import type { LiveKey, LivePatch, LiveState, LiveUpdate } from "../core/protocol.js";

/**
 * Applies a patch to the value it was computed for. Never mutates `value`: gives a new object, in
 * which all that did not change keeps its reference. An empty patch gives `value` itself.
 */
export function applyPatch<T>(value: T, patch: LivePatch): T {
  if (patch.key === undefined && !patch.set && !patch.unset && !patch.in) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value) !== (patch.key !== undefined))
    throw new Error(`Live patch: no ${patch.key === undefined ? "object" : "list"} to apply it to`);

  if (patch.key === undefined) {
    const old = value as Record<string, unknown>;
    // `fromEntries` and spreads keep a `__proto__` property as data.
    const inside = Object.entries(patch.in ?? {}).map(([name, change]) => [name, applyPatch(old[name], change)]);
    const result: Record<string, unknown> = { ...old, ...patch.set, ...Object.fromEntries(inside) };
    for (const name of patch.unset ?? []) delete result[name];
    return result as T;
  }

  const { key } = patch;
  const keyOf = (row: unknown) => (row as Record<string, unknown>)[key] as LiveKey;
  const removed = new Set(patch.removed);
  const updated = new Map(patch.updated?.map((row) => [keyOf(row), row]));
  const inside = new Map(patch.in);
  const result: unknown[] = [];
  for (const row of value as unknown[]) {
    const k = keyOf(row);
    if (removed.has(k)) continue;
    const change = inside.get(k);
    result.push(change ? applyPatch(row, change) : (updated.get(k) ?? row));
  }
  if (patch.order) {
    const rows = new Map(result.map((row) => [keyOf(row), row]));
    for (const [, row] of patch.added ?? []) rows.set(keyOf(row), row);
    return patch.order.map((k) => {
      const row = rows.get(k);
      if (row === undefined) throw new Error(`Live patch: no row for key ${JSON.stringify(k)}`);
      return row;
    }) as T;
  }
  for (const [index, row] of patch.added ?? []) result.splice(index, 0, row);
  return result as T;
}

/**
 * The state after `update`, from the previous one: a reducer for what `live(fn, { patch })`
 * emits. A patch applies to the last value received (ready, or kept by an error); every other
 * update replaces the state. Returns new objects, never mutates `prev`.
 *
 * ```ts
 * let state: LiveState<Post[]> | undefined;
 * subscription.subscribe({ onData: (update) => (state = applyLiveUpdate(state, update)) });
 * ```
 */
export function applyLiveUpdate<T>(prev: LiveState<T> | undefined, update: LiveUpdate<T>): LiveState<T> {
  if (update.status !== "patch") return update;
  if (!prev || prev.status === "loading" || (prev.status === "error" && !("value" in prev)))
    throw new Error("Live patch received without a value to apply it to");
  return { status: "ready", value: applyPatch(prev.value as T, update.patch), refreshing: update.refreshing };
}

/**
 * Turns a stream of updates into a stream of whole states, e.g. the async iterator an oRPC
 * client returns. Stopping the result stops `updates`.
 *
 * ```ts
 * for await (const state of liveStates(await client.posts())) render(state);
 * ```
 */
export async function* liveStates<T>(
  updates: AsyncIterable<LiveUpdate<T>>
): AsyncGenerator<LiveState<T>, void, undefined> {
  let state: LiveState<T> | undefined;
  for await (const update of updates) yield (state = applyLiveUpdate(state, update));
}
