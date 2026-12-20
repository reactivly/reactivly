// Internal: shared by the database sub-paths (pg, and sqlite/mysql to come). Not an export entry.
// Only depends on Solid: no Node built-ins, no driver.
import { createMemo, from, type Accessor } from "@solidjs/signals";

/** A table name, or a Drizzle table. */
export type TableRef = string | object;

const drizzleName = Symbol.for("drizzle:Name");

/** The name of a table given as a string or as a Drizzle table (any dialect). */
export function tableName(table: TableRef): string {
  if (typeof table === "string") return table;
  const name = (table as Record<symbol, unknown>)[drizzleName];
  if (typeof name !== "string") throw new TypeError("Expected a table name or a Drizzle table");
  return name;
}

/** SQL identifier and string literal quoting, valid for PostgreSQL and SQLite. */
export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** What a change source does when a channel gains its first reader, and loses its last. */
export interface ChannelHooks {
  start(name: string): void | Promise<unknown>;
  stop(name: string): void | Promise<unknown>;
}

export interface ChannelsOptions {
  /**
   * Groups notifications: the first one opens a window of this many ms, and each channel
   * notified during it re-runs its readers once, at the end. The window does not move, so a
   * steady stream still flushes every `batch` ms. 0 (the default) notifies immediately.
   */
  batch?: number;
}

export interface Channels {
  /** A lazy accessor counting the changes on `name`; observed only while read. */
  channel(name: string): Accessor<number>;
  /** Records a change on `name`: its readers re-run (after the batch window). Ignored when nobody reads it. */
  notify(name: string): void;
  /** Sends an error to every reader. */
  fail(err: unknown): void;
  /** The channels read right now. */
  active(): string[];
  /** Forgets every reader (the source is closing). */
  clear(): void;
}

/**
 * Named change counters as lazy Solid accessors. Solid counts the readers: `start` runs
 * when a channel gets its first reader, `stop` after the last one leaves.
 */
export function createChannels(hooks: ChannelHooks, options: ChannelsOptions = {}): Channels {
  const { batch = 0 } = options;
  const sinks = new Map<string, { bump(): void; fail(err: unknown): void }>();
  const accessors = new Map<string, Accessor<number>>();
  const pending = new Set<string>();
  let window: ReturnType<typeof setTimeout> | undefined;

  const flushPending = () => {
    window = undefined;
    const names = [...pending];
    pending.clear();
    for (const name of names) sinks.get(name)?.bump();
  };

  const notify = (name: string) => {
    if (!sinks.has(name)) return;
    if (batch <= 0) return sinks.get(name)!.bump();
    pending.add(name);
    window ??= setTimeout(flushPending, batch);
  };

  const channel = (name: string): Accessor<number> => {
    let accessor = accessors.get(name);
    if (!accessor) {
      accessor = createMemo(
        () =>
          from<number>((next, error) => {
            let version = 0;
            next(version);
            const sink = { bump: () => next(++version), fail: error };
            sinks.set(name, sink);
            Promise.resolve()
              .then(() => hooks.start(name))
              .catch((err: unknown) => sink.fail(err));
            return () => {
              if (sinks.get(name) !== sink) return;
              sinks.delete(name);
              Promise.resolve()
                .then(() => hooks.stop(name))
                .catch(() => {});
            };
          }),
        { lazy: true }
      );
      accessors.set(name, accessor);
    }
    return accessor;
  };

  return {
    channel,
    notify,
    fail: (err) => sinks.forEach((sink) => sink.fail(err)),
    active: () => [...sinks.keys()],
    clear: () => {
      clearTimeout(window);
      window = undefined;
      pending.clear();
      sinks.clear();
    },
  };
}

/** The table itself, as an accessor that changes whenever `changes` does. */
export function tableAccessor<T extends TableRef>(table: T, changes: Accessor<number>): Accessor<T> {
  return () => {
    changes();
    return table;
  };
}
