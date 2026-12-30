// Internal: shared by the database sub-paths (pg, sqlite, mysql). Not an export entry.
// Only depends on Solid: no Node built-ins, no driver.
import { createMemo, from, runWithOwner, type Accessor } from "@solidjs/signals";
import { devtools } from "./devtools.js";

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

const drizzleSchema = Symbol.for("drizzle:Schema");

/** The schema of a Drizzle table declared in one (`pgSchema("chat").table(…)`). */
export function tableSchema(table: TableRef): string | undefined {
  const schema = typeof table === "string" ? undefined : (table as Record<symbol, unknown>)[drizzleSchema];
  return typeof schema === "string" ? schema : undefined;
}

/** SQL identifier and string literal quoting, valid for PostgreSQL and SQLite. */
export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** What a change source does when a channel gains its first reader, and loses its last. */
export interface ChannelHooks {
  /**
   * Returns a promise when observing takes time: the readers re-run once it resolves, since
   * they read their data before, and a change made in between was not notified. `fail` gives
   * them an error at once; a throw or a rejection does it a moment later.
   */
  start(name: string, fail: (err: unknown) => void): void | Promise<unknown>;
  stop(name: string): void | Promise<unknown>;
}

/** What a database listener is doing. */
export interface ListenerStats {
  /** Tables and channels observed now. */
  channels: number;
  /** Times the source came back after a failure, since the listener was created. */
  reconnects: number;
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
  /** A lazy accessor counting the changes on `name`, observed only while read. The devtools show `label`. */
  channel(name: string, label?: string): Accessor<number>;
  /** Records a change on `name`: its readers re-run (after the batch window). Ignored when nobody reads it. */
  notify(name: string): void;
  /**
   * Sends an error to every reader (the source is down). Readers keep their last value and
   * recover on the next notification or {@link Channels.recover}. `only`: those of some channels.
   */
  fail(err: unknown, only?: (name: string) => boolean): void;
  /**
   * The source is back: clears the errors and re-runs every reader, since changes made while it
   * was down were not notified. `only`: those of some channels.
   */
  recover(only?: (name: string) => boolean): void;
  /** The channels read right now. */
  active(): string[];
  stats(): ListenerStats;
  /** Channels kept in memory: those of `active()`. */
  readonly size: number;
  /** Forgets every reader (the source is closing). */
  clear(): void;
}

/**
 * Named change counters as lazy Solid accessors. Solid counts the readers: `start` runs
 * when a channel gets its first reader, `stop` after the last one leaves.
 */
export function createChannels(hooks: ChannelHooks, options: ChannelsOptions = {}): Channels {
  const { batch = 0 } = options;
  const sinks = new Map<string, { bump(why?: string): void; fail(err: unknown): void }>();
  /** A channel's value: its change count, and the error of a source that is down. */
  type State = { version: number; error?: { value: unknown } };
  const accessors = new Map<string, Accessor<number>>();
  /** With the reason for the devtools, when no data changed. */
  const pending = new Map<string, string | undefined>();
  const inspect = (name: string, why?: string) => {
    const accessor = accessors.get(name);
    if (accessor) devtools()?.changed(accessor, why);
  };
  let window: ReturnType<typeof setTimeout> | undefined;
  let reconnects = 0;
  /** The source failed, and nothing worked since. */
  let down = false;
  const cameBack = () => {
    if (down) reconnects++;
    down = false;
  };

  /** The readers of the channels chosen, whose batched notifications are forgotten. */
  const take = (only: (name: string) => boolean) => {
    const chosen = [...sinks].filter(([name]) => only(name));
    for (const [name] of chosen) pending.delete(name);
    return chosen.map(([, sink]) => sink);
  };

  const flushPending = () => {
    window = undefined;
    const changes = [...pending];
    pending.clear();
    for (const [name, why] of changes) sinks.get(name)?.bump(why);
  };

  const notify = (name: string, why?: string) => {
    if (!sinks.has(name)) return;
    if (batch <= 0) return sinks.get(name)!.bump(why);
    if (!why || !pending.has(name)) pending.set(name, why);
    window ??= setTimeout(flushPending, batch);
  };

  /** Owned by nobody: a channel outlives the query or the session that reads it first. */
  const create = (name: string): Accessor<number> =>
    runWithOwner(null, () => {
      // An error is a state, not the end of the stream (`from` stops after an error): the channel
      // recovers when the source does.
      const source = createMemo(
        () =>
          from<State>((next) => {
            let state: State = { version: 0 };
            next(state);
            const sink = {
              bump: (why?: string) => {
                inspect(name, why);
                next((state = { version: state.version + 1 }));
              },
              fail: (err: unknown) => {
                if (sinks.get(name) !== sink) return; // its readers left: it says nothing of the source now
                down = true;
                inspect(name, "failed");
                next((state = { version: state.version, error: { value: err } }));
              },
            };
            sinks.set(name, sink);
            Promise.resolve()
              .then(async () => {
                const starting = hooks.start(name, sink.fail);
                if (!starting) return;
                await starting;
                // Not after a failure meanwhile: the readers keep the error until the source recovers.
                if (sinks.get(name) !== sink || state.error) return;
                cameBack(); // by itself, when the readers of the failure all left
                notify(name, "now observed");
              })
              .catch((err: unknown) => sink.fail(err));
            return () => {
              if (sinks.get(name) !== sink) return;
              sinks.delete(name);
              // Forgotten with its last reader: there can be a channel per user.
              accessors.delete(name);
              pending.delete(name); // for these readers: the next ones read fresh data
              Promise.resolve()
                .then(() => hooks.stop(name))
                .catch(() => {});
            };
          }),
        { lazy: true }
      );
      return createMemo(
        () => {
          const state = source();
          if (state.error) throw state.error.value;
          return state.version;
        },
        { lazy: true }
      );
    });

  // Found again at each read: an accessor may be kept longer than its channel has readers.
  const channel = (name: string, label = name): Accessor<number> => () => {
    let accessor = accessors.get(name);
    if (!accessor) accessors.set(name, (accessor = create(name)));
    devtools()?.read(accessor, label);
    return accessor();
  };

  return {
    channel,
    notify: (name) => notify(name),
    fail: (err, only = () => true) => {
      down = true;
      // Notifications batched before the failure must not clear it: only later ones, or recover().
      for (const sink of take(only)) sink.fail(err);
    },
    recover: (only = () => true) => {
      cameBack();
      // Pending batched notifications are covered by this re-run.
      for (const sink of take(only)) sink.bump("reconnected");
    },
    active: () => [...sinks.keys()],
    stats: () => ({ channels: sinks.size, reconnects }),
    get size() {
      return accessors.size;
    },
    clear: () => {
      clearTimeout(window);
      window = undefined;
      pending.clear();
      sinks.clear();
      accessors.clear();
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
