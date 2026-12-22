// `@reactivly/core/client`: the client side of `live()`, for any runtime (browser, Node, Deno…)
// and any transport. No dependency; only types come from the core.
import type { LiveKey, LivePatch, LiveRowChange, LiveState, LiveUpdate } from "../core/protocol.js";

export type {
  LiveError,
  LiveKey,
  LiveKeyOf,
  LivePatch,
  LiveRow,
  LiveRowChange,
  LiveState,
  LiveUpdate,
} from "../core/protocol.js";

/** The row with its changed properties; a new object, unchanged values keep their reference. */
function applyChange<Row>(row: Row, [, set, unset]: LiveRowChange<Row>): Row {
  const result = { ...row, ...set };
  for (const name of unset ?? []) delete (result as Record<string, unknown>)[name];
  return result;
}

/** Applies a patch to a list. Never mutates `list`; unchanged rows keep their reference. */
export function applyPatch<Row>(list: readonly Row[], patch: LivePatch<Row>): Row[] {
  const { key } = patch;
  const keyOf = (row: Row) => (row as Record<string, unknown>)[key] as LiveKey;
  const removed = new Set(patch.removed);
  const updated = new Map(patch.updated?.map((row) => [keyOf(row), row]));
  const changed = new Map(patch.changed?.map((change) => [change[0], change]));
  const result: Row[] = [];
  for (const row of list) {
    const k = keyOf(row);
    if (removed.has(k)) continue;
    const change = changed.get(k);
    result.push(change ? applyChange(row, change) : (updated.get(k) ?? row));
  }
  if (patch.order) {
    const rows = new Map(result.map((row) => [keyOf(row), row]));
    for (const [, row] of patch.added ?? []) rows.set(keyOf(row), row);
    return patch.order.map((k) => {
      const row = rows.get(k);
      if (row === undefined) throw new Error(`Live patch: no row for key ${JSON.stringify(k)}`);
      return row;
    });
  }
  for (const [index, row] of patch.added ?? []) result.splice(index, 0, row);
  return result;
}

/**
 * The state after `update`, from the previous one: a reducer for what `live(fn, { key })`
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
  const base = prev && prev.status !== "loading" ? prev.value : undefined;
  if (!Array.isArray(base)) throw new Error("Live patch received without a list to apply it to");
  return { status: "ready", value: applyPatch(base, update.patch) as T, refreshing: update.refreshing };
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
