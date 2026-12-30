// `@reactivly/core/testing`: tests of live queries without a database, on any test runner.
import type { Accessor } from "@solidjs/signals";
import { applyLiveUpdate } from "../client/index.js";
import { liveStream, type LiveState, type LiveUpdate } from "../index.js";
import { createChannels, tableAccessor, tableName, tableSchema, type TableRef } from "../shared/tables.js";

/** A column and a value, as given to `listener.table(table, { by, value })`. */
export interface TestSourceTarget {
  by: string | { readonly name: string };
  value: string | number | bigint | boolean;
}

export interface TestSource {
  /** As `table()` of a listener. */
  table<T extends TableRef>(table: T, options?: TestSourceTarget): Accessor<T>;
  /** As `channel()` of `createPgListener`. */
  channel(name: string): Accessor<number>;
  stats(): { channels: number; reconnects: number };
  close(): Promise<void>;

  /**
   * A write on the table: its readers run again. With `{ by, value }`, on a row holding this
   * value: only the readers of the whole table and of this value do.
   */
  change(table: TableRef, target?: TestSourceTarget): void;
  /** A notification on a channel of `channel(name)`. */
  notify(name: string): void;
  /** The source is down: readers get the error, with their last value. */
  fail(error: unknown): void;
  /** The source is back: every reader runs again. */
  recover(): void;
}

const CHANNEL = "channel";
const TABLE = "table";
const fullName = (table: TableRef) => [tableSchema(table), tableName(table)].filter((s) => s !== undefined).join(".");
const nameOf = (table: TableRef, target?: TestSourceTarget) =>
  JSON.stringify(
    target
      ? [TABLE, fullName(table), typeof target.by === "string" ? target.by : target.by.name, String(target.value)]
      : [TABLE, fullName(table)]
  );

/**
 * A listener without a database, triggered by hand. Give it to the code under test in place of
 * `createPgListener`, `createMysqlListener` or `createSqliteListener`.
 *
 * ```ts
 * const source = createTestSource();
 * const items$ = source.table(items);
 * source.change(items); // what reads items$() runs again
 * ```
 */
export function createTestSource(): TestSource {
  /** Set while the source is down: what is read meanwhile fails too, as with a real listener. */
  let down: { error: unknown } | undefined;
  const channels = createChannels({
    start(_, fail) {
      if (down) fail(down.error); // at once: thrown, it would come after a recover() done meanwhile
    },
    stop() {},
  });
  return {
    table: (table, target) => {
      const by = target && (typeof target.by === "string" ? target.by : target.by.name);
      const label = by === undefined ? "" : `[${by}=${target!.value}]`;
      return tableAccessor(table, channels.channel(nameOf(table, target), tableName(table) + label));
    },
    channel: (name) => channels.channel(JSON.stringify([CHANNEL, name]), name),
    stats: channels.stats,
    async close() {
      channels.clear();
    },
    change(table, target) {
      const name = fullName(table);
      for (const active of channels.active()) {
        const [kind, of, column] = JSON.parse(active) as string[];
        if (kind !== TABLE || of !== name) continue;
        if (!target || column === undefined || active === nameOf(table, target)) channels.notify(active);
      }
    },
    notify: (name) => channels.notify(JSON.stringify([CHANNEL, name])),
    fail(error) {
      down = { error };
      channels.fail(error);
    },
    recover() {
      down = undefined;
      channels.recover();
    },
  };
}

export interface WatchLiveOptions {
  /** The longest wait of `next()` and `nextState()`, in ms. Defaults to 1000. */
  timeout?: number;
}

export interface LiveWatch<T> {
  /** Every state received, patches applied. */
  readonly states: readonly LiveState<T>[];
  /** The last one. */
  readonly state: LiveState<T> | undefined;
  /**
   * The next value: the first one `next()` has not given yet, among those `match` accepts. Loading
   * and refreshing states are skipped. Rejects on an error state, at the end of the stream, or
   * after `timeout`.
   */
  next(match?: (value: T) => boolean, timeout?: number): Promise<T>;
  /** The same for states: loading, errors… */
  nextState(match?: (state: LiveState<T>) => boolean, timeout?: number): Promise<LiveState<T>>;
  /** Stops reading. */
  stop(): Promise<void>;
}

/**
 * Follows a reactive read, or the stream of a live procedure (a tRPC caller, an oRPC client),
 * and waits for its values.
 *
 * ```ts
 * const posts = watchLive(() => postsByLength(5));
 * expect(await posts.next()).toEqual([]);
 * source.change(items);
 * expect(await posts.next()).toHaveLength(1);
 * await posts.stop();
 * ```
 */
export function watchLive<T>(
  source: (() => T) | AsyncIterable<LiveUpdate<T>>,
  options: WatchLiveOptions = {}
): LiveWatch<T> {
  const { timeout: longest = 1000 } = options;
  const ctrl = new AbortController();
  const stream: AsyncIterable<LiveUpdate<T>> =
    typeof source === "function" ? liveStream(source, { signal: ctrl.signal, formatError: messageOf }) : source;
  const iterator = stream[Symbol.asyncIterator]();
  const states: LiveState<T>[] = [];
  let taken = 0;
  let ended: { error?: unknown } | undefined;
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const resolve of waiting) resolve();
    waiting.clear();
  };

  const done = (async () => {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done || ctrl.signal.aborted) break;
        states.push(applyLiveUpdate(states.at(-1), next.value));
        wake();
      }
      ended = {};
    } catch (error) {
      ended = { error };
    }
    wake();
  })();

  /** The first state not taken yet for which `pick` returns something. */
  const take = async <R>(pick: (state: LiveState<T>) => { result: R } | undefined, what: string, timeout: number) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      wake();
    }, timeout);
    try {
      for (;;) {
        while (taken < states.length) {
          const picked = pick(states[taken++]!);
          if (picked) return picked.result;
        }
        if (ended) {
          if ("error" in ended) throw ended.error;
          throw new Error(`The live stream ended while waiting for ${what}`);
        }
        if (late) throw new Error(`No ${what} after ${timeout} ms (last state: ${describe(states.at(-1))})`);
        await new Promise<void>((resolve) => waiting.add(resolve));
      }
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    states,
    get state() {
      return states.at(-1);
    },
    next: (match, timeout = longest) =>
      take(
        (state) => {
          if (state.status === "error") throw new Error(`Live error while waiting for a value: ${state.error.message}`);
          if (state.status !== "ready" || state.refreshing) return undefined;
          return !match || match(state.value) ? { result: state.value } : undefined;
        },
        "new value",
        timeout
      ),
    nextState: (match, timeout = longest) =>
      take((state) => (!match || match(state) ? { result: state } : undefined), "new state", timeout),
    async stop() {
      ctrl.abort();
      if (typeof source === "function") return done;
      // Not awaited: a generator waiting for its next value only stops after it.
      void (async () => iterator.return?.())().catch(() => {});
    },
  };
}

/** The real message: a test must say why it failed. */
const messageOf = (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) });

function describe(state: unknown): string {
  try {
    const text = JSON.stringify(state) ?? "none";
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return String(state);
  }
}
