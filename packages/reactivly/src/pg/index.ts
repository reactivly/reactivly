import pg from "pg";
import type { Accessor } from "@solidjs/signals";
import {
  channelFor,
  columnName,
  dispatch,
  displayName,
  installSql,
  listenedChannel,
  notifyTriggerSql,
  tableReaders,
  triggersSql,
  valueReaders,
  type ColumnRef,
  type ColumnValue,
  type Triggers,
} from "./trigger.js";
import {
  createChannels,
  quoteIdent,
  tableAccessor,
  type ListenerStats,
  type TableRef,
} from "../shared/tables.js";
import { heartbeatDelays, inTime, NoAnswer, type HeartbeatOptions } from "../shared/heartbeat.js";
import { createRetry, type ReconnectOptions } from "../shared/retry.js";

export type { HeartbeatOptions, ReconnectOptions, TableRef };

/** The subset of `pg.Client` the listener needs. */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<{ rows: unknown[] }>;
  on(event: "notification", listener: (msg: { channel: string; payload?: string | undefined }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  // An "end" event, as pg.Client emits when the server closes the connection, is listened to
  // when the client has one; "error" alone is enough.
  end(): Promise<void>;
}

export type PgListenerConfig = (
  | { connectionString: string }
  /**
   * A dedicated client: LISTEN holds the connection, do not take it from a pool. Pass a function
   * creating one to reconnect: a client that lost its connection cannot connect again.
   */
  | { client: ListenClient | (() => ListenClient) }
) & {
  /**
   * Groups notifications, in ms: a burst of NOTIFY on a channel (one per statement) re-runs its
   * readers once. The window opens on the first notification and does not move. Defaults to 10;
   * 0 re-runs on every notification.
   */
  batch?: number;
  /**
   * When the connection is lost, readers get the error with their last value, and the listener
   * reconnects while someone reads: LISTEN again, then every reader re-runs (notifications sent
   * while disconnected are lost). Delays between attempts: 250 ms, doubling up to 10 s by
   * default. `false` gives up at the first loss. Needs `connectionString` or a client function.
   */
  reconnect?: ReconnectOptions | false;
  /**
   * Detects a connection that died without a word (network cut, firewall dropping idle
   * connections): nothing tells it from a database without writes. While someone reads, a
   * `SELECT 1` is sent every `interval`; a connection that does not answer within `timeout` is
   * lost, as above. `false` trusts the connection.
   */
  heartbeat?: HeartbeatOptions | false;
  /**
   * Creates the triggers of a table (those of {@link notifyTriggerSql}) when its first reader
   * finds them missing or older than this version: no migration to write. They are never dropped.
   * The role of the connection needs the rights to do so: `TRIGGER` on the table, `CREATE` on its
   * schema, and to own the function of the triggers to replace an older version. Without this option, the readers of a table without its triggers get an error. Either
   * way the listener looks again until the triggers are there.
   */
  install?: boolean;
};

export type { ColumnRef, ColumnValue, ListenerStats };

export { channelFor, notifyTriggerSql };

export interface PgListener {
  /**
   * The table, as a lazy Solid accessor that changes on every notification: a Drizzle table, or a
   * name, `"table"` or `"schema.table"` (as in Kysely).
   * Reading it inside a memo re-runs the memo when the table changes:
   *
   * ```ts
   * const items$ = listener.table(items);
   * const list = createMemo(() => db.select().from(items$()));
   * ```
   */
  table<T extends TableRef>(table: T): Accessor<T>;
  /**
   * The same, changing only when a row whose column `by` holds `value` changes (or held it, for an
   * update). Needs nothing more than `notifyTriggerSql(table)`, for any column.
   *
   * ```ts
   * const inbox = createLiveQuery((user: string) => {
   *   const table = listener.table(messages, { by: messages.ownerId, value: user })();
   *   return db.select().from(table).where(eq(table.ownerId, user));
   * });
   * ```
   */
  table<T extends TableRef>(table: T, options: { by: ColumnRef; value: ColumnValue }): Accessor<T>;
  /** A raw channel, as a lazy accessor counting notifications. */
  channel(name: string): Accessor<number>;
  /** The channels observed now, and the reconnections so far. */
  stats(): ListenerStats;
  /** Closes the connection. */
  close(): Promise<void>;
}

/**
 * One dedicated connection, shared by every channel; LISTEN only while observed. Reconnects when
 * the connection is lost (see {@link PgListenerConfig.reconnect}).
 */
export function createPgListener(config: PgListenerConfig): PgListener {
  const given = "client" in config ? config.client : undefined;
  const makeClient = (): ListenClient =>
    typeof given === "function"
      ? given()
      : (given ?? new pg.Client({ connectionString: (config as { connectionString: string }).connectionString }));
  // A client instance cannot connect twice: without a way to create one, a lost connection is final.
  const canReconnect = config.reconnect !== false && typeof given !== "object";

  let client: ListenClient | undefined;
  let connecting: Promise<ListenClient> | undefined;
  let lostFor: unknown; // the error that ended the connection for good
  let closed = false;

  const heartbeat = heartbeatDelays(config.heartbeat);
  /**
   * How long an installation waits for a lock, in ms, holding up the writes that come after it:
   * well within the time the connection has to answer (0 would wait forever).
   */
  const lockTimeout = Math.max(1, Math.min(1000, Math.floor((heartbeat?.timeout ?? Infinity) / 4)));
  let beat: ReturnType<typeof setTimeout> | undefined;

  interface Listening {
    done: Promise<void>;
    active: boolean;
    /** The check of the triggers, for the readers of the table: none when only the channel is read. */
    check?: { done: Promise<void>; over: boolean } | undefined;
  }

  /** Connections whose loss was reported to the readers. */
  const reported = new WeakSet<ListenClient>();
  /** Answers each connection still owes. */
  const waiting = new WeakMap<ListenClient, number>();
  /** The channels each connection LISTENs to: `active` once PostgreSQL has answered. */
  const listening = new WeakMap<ListenClient, Map<string, Listening>>();

  const inHeartbeat = <T>(answer: Promise<T>) =>
    inTime(answer, heartbeat?.timeout, "The PostgreSQL listener connection does not answer");

  const answered = async <T>(c: ListenClient, answer: Promise<T>): Promise<T> => {
    waiting.set(c, (waiting.get(c) ?? 0) + 1);
    try {
      return await inHeartbeat(answer);
    } finally {
      waiting.set(c, waiting.get(c)! - 1);
    }
  };

  /** The end of the last query of each connection. */
  const turns = new WeakMap<ListenClient, Promise<unknown>>();

  /**
   * Sends a query on the connection, which is lost if it does not answer. One at a time, as
   * PostgreSQL runs them: the time to answer must not count the wait for the previous ones.
   */
  const ask = (c: ListenClient, sql: string) => {
    const send = async () => {
      if (closed || reported.has(c)) throw lostFor ?? new Error("The PostgreSQL listener connection is closed");
      try {
        return await answered(c, c.query(sql));
      } catch (err) {
        if (err instanceof NoAnswer) lost(c, err);
        throw err;
      }
    };
    const previous = turns.get(c);
    const answer = previous ? previous.then(send) : send();
    const turn: Promise<unknown> = answer
      .catch(() => {})
      .then(() => {
        if (turns.get(c) === turn) turns.delete(c);
      });
    turns.set(c, turn);
    return answer;
  };

  const scheduleBeat = (c: ListenClient) => {
    if (!heartbeat || client !== c) return;
    clearTimeout(beat);
    beat = setTimeout(async () => {
      // Any failure counts: the driver may give up before us (`query_timeout` of pg). Without
      // readers, a sleeping database is left alone: the LISTEN of the next reader checks it.
      if (channels.active().length > 0) await ask(c, "SELECT 1").catch((err: unknown) => lost(c, err));
      scheduleBeat(c);
    }, heartbeat.interval);
  };

  /** Closes the socket of a pg.Client: in pipeline mode, `end` alone waits for the pending queries. */
  const destroySocket = (c: ListenClient) =>
    (c as { connection?: { stream?: { destroy?(): unknown } } }).connection?.stream?.destroy?.();

  /** Closes a connection that is of no use any more, without waiting for its pending queries. */
  const drop = (c: ListenClient) => {
    destroySocket(c);
    c.end().catch(() => {});
  };

  const lost = (c: ListenClient, err: unknown) => {
    if (closed || client !== c) return;
    clearTimeout(beat);
    client = undefined;
    connecting = undefined;
    drop(c);
    reported.add(c);
    channels.fail(err);
    if (canReconnect) {
      if (channels.active().length > 0) retry.schedule();
    } else lostFor = err;
  };

  const connect = (): Promise<ListenClient> => {
    if (connecting) return connecting;
    const attempt: Promise<ListenClient> = (async () => {
      if (closed) throw new Error("The PostgreSQL listener is closed");
      if (lostFor !== undefined) throw lostFor;
      const c = makeClient();
      c.on("notification", (msg) => {
        if (client !== c) return;
        // Without all its triggers, a table that tells one write may be silent on the next: its readers keep the error.
        const kept = untold.has(msg.channel) ? readersOf(msg.channel) : () => false;
        dispatch(msg.channel, msg.payload, channels.active, (name) => kept(name) || channels.notify(name));
      });
      c.on("error", (err) => lost(c, err));
      try {
        (c.on as (event: string, listener: () => void) => unknown).call(c, "end", () =>
          lost(c, new Error("The PostgreSQL listener connection ended"))
        );
      } catch {
        // a client without an "end" event reports the loss through "error"
      }
      client = c;
      try {
        await answered(c, c.connect());
      } catch (err) {
        if (client === c) client = undefined; // a late rejection must not clear a newer client
        drop(c);
        throw err;
      }
      scheduleBeat(c);
      return c;
    })().catch((err: unknown) => {
      if (connecting === attempt) connecting = undefined;
      throw err;
    });
    return (connecting = attempt);
  };

  const isRead = (channel: string) => channels.active().some((name) => listenedChannel(name) === channel);

  /** The table of each channel asked through `table`. */
  const tables = new Map<string, TableRef>();
  /** The channels read whose table does not have its triggers, and why. */
  const untold = new Map<string, unknown>();
  /** Chooses the readers of the table of a channel, not those of the channel itself. */
  const readersOf = (channel: string) => (name: string) => name !== channel && listenedChannel(name) === channel;
  const isTableRead = (channel: string) => channels.active().some(readersOf(channel));

  /** Checks that the table of a channel has its triggers, or installs them. */
  const checkTriggers = async (c: ListenClient, channel: string) => {
    const table = tables.get(channel)!;
    const [triggers] = (await ask(c, triggersSql(table))).rows as [Triggers];
    if (triggers.complete && (triggers.current || !config.install)) return;
    const name = displayName(table);
    if (!triggers.found) throw new Error(`No table "${name}" for the PostgreSQL listener: is its schema in the search_path?`);
    if (!config.install)
      throw new Error(
        `No notify triggers on "${name}": run notifyTriggerSql("${name}") once, in a migration, or give the listener \`install: true\``
      );
    await ask(c, installSql(table, lockTimeout));
  };

  /**
   * The same, once for all the readers of a table, whose channel is LISTENed to: only the loss of
   * the connection is an error here.
   */
  const ensureTriggers = (c: ListenClient, channel: string): Promise<void> => {
    const entry = listening.get(c)?.get(channel);
    if (!entry) return Promise.resolve(); // its last reader left
    if (entry.check) return entry.check.done;
    const check = { over: false, done: Promise.resolve() };
    entry.check = check;
    check.done = (async () => {
      let missing: { err: unknown } | undefined;
      try {
        await checkTriggers(c, channel);
      } catch (err) {
        if (client !== c) throw err;
        missing = { err };
      }
      // Of a connection replaced meanwhile, or for readers that left: says nothing of the present.
      if (client !== c || entry.check !== check) return;
      check.over = true;
      if (!missing) return void untold.delete(channel);
      untold.set(channel, missing.err);
      // Now: a notification already batched for these readers must not clear the error later.
      channels.fail(missing.err, readersOf(channel));
      repair.schedule();
    })();
    return check.done;
  };

  /** Looks again at the tables without their triggers. The other tables are not concerned. */
  const repair = createRetry(async () => {
    for (const channel of [...untold.keys()]) {
      const c = client;
      if (!c) return; // the reconnection checks them all
      const check = listening.get(c)?.get(channel)?.check;
      /** The readers it is done for are still there, not others that came after them. */
      const isCurrent = () => client === c && untold.has(channel) && listening.get(c)?.get(channel)?.check === check;
      try {
        await checkTriggers(c, channel);
      } catch (err) {
        if (isCurrent()) untold.set(channel, err);
        continue;
      }
      if (!isCurrent()) continue;
      untold.delete(channel);
      channels.recover(readersOf(channel));
    }
    if (untold.size > 0) throw new Error("Tables still have no triggers");
  }, config.reconnect || {});

  /**
   * LISTENs to a channel, once for all the values followed on it, unless its last reader left
   * meanwhile (its UNLISTEN may have run first).
   */
  const listen = (c: ListenClient, channel: string): Promise<void> => {
    let all = listening.get(c);
    if (!all) listening.set(c, (all = new Map()));
    const known = all.get(channel);
    if (known) return known.done;
    const forget = () => {
      if (all.get(channel) === entry) all.delete(channel);
    };
    const entry: Listening = { active: false, done: Promise.resolve() };
    all.set(channel, entry);
    entry.done = (async () => {
      try {
        await ask(c, `LISTEN ${quoteIdent(channel)}`);
      } catch (err) {
        forget();
        throw err;
      }
      entry.active = true;
      if (isRead(channel)) return;
      forget();
      await ask(c, `UNLISTEN ${quoteIdent(channel)}`);
    })();
    return entry.done;
  };

  /** Reconnects, listens to every channel read now, then re-runs every reader. */
  const retry = createRetry(async () => {
    if (closed || channels.active().length === 0) return;
    const c = await connect();
    // Every channel read when the readers re-run, including those of readers that came meanwhile.
    const listened = new Set<string>();
    for (;;) {
      const todo = [...new Set(channels.active().map(listenedChannel))].filter((name) => !listened.has(name));
      if (todo.length === 0) break;
      for (const name of todo) {
        await listen(c, name);
        if (isTableRead(name)) await ensureTriggers(c, name);
        listened.add(name);
      }
    }
    // Lost again meanwhile: the readers keep the error, and the next attempt waits longer.
    if (client !== c) throw new Error("The PostgreSQL listener connection was lost again");
    // The readers of a table without its triggers have just been told.
    channels.recover((name) => !untold.has(listenedChannel(name)) || listenedChannel(name) === name);
  }, config.reconnect || {});

  const channels = createChannels(
    {
      start(name) {
        const channel = listenedChannel(name);
        const ofTable = name !== channel;
        const known = client && listening.get(client)?.get(channel);
        // Already heard, for another value: nothing was missed, the readers need not run again.
        if (known?.active && (!ofTable || known.check?.over)) {
          if (ofTable && untold.has(channel)) throw untold.get(channel);
          return;
        }
        return (async () => {
          let c: ListenClient | undefined;
          try {
            const connected = connect();
            c = client; // set at once: known even if it is lost before it is connected
            c = await connected;
            await listen(c, channel);
            if (ofTable) await ensureTriggers(c, channel);
          } catch (err) {
            // Lost meanwhile: the readers were told then, and the reconnection LISTENs to this
            // channel too. A late answer of the old connection must not fail them again.
            if (c && reported.has(c) && canReconnect && !closed) return;
            if (canReconnect && !closed) retry.schedule(); // the error reaches the readers meanwhile
            throw err;
          }
        })();
      },
      async stop(name) {
        if (channels.active().length === 0) retry.cancel();
        const channel = listenedChannel(name);
        const entry = client && listening.get(client)?.get(channel);
        if (!isTableRead(channel)) {
          if (entry) entry.check = undefined; // for the next readers to come
          untold.delete(channel);
          if (untold.size === 0) repair.cancel();
        }
        if (!client || isRead(channel)) return;
        listening.get(client)?.delete(channel);
        await ask(client, `UNLISTEN ${quoteIdent(channel)}`);
      },
    },
    { batch: config.batch ?? 10 }
  );

  return {
    table<T extends TableRef>(table: T, options?: { by: ColumnRef; value: ColumnValue }) {
      const channel = channelFor(table);
      const name = options ? valueReaders(table, options.by, options.value) : tableReaders(table);
      tables.set(channel, table);
      const label = options ? `[${columnName(options.by)}=${String(options.value)}]` : "";
      return tableAccessor(table, channels.channel(name, displayName(table) + label));
    },
    channel: (name) => channels.channel(name),
    stats: channels.stats,
    async close() {
      closed = true;
      clearTimeout(beat);
      retry.cancel();
      repair.cancel();
      channels.clear();
      const c = client ?? (await connecting?.catch(() => undefined));
      client = undefined;
      connecting = undefined;
      if (!c) return;
      const ended = c.end();
      // Still waiting for an answer: nothing more to say, and `end` might wait for it forever.
      if (waiting.get(c)) destroySocket(c);
      await inHeartbeat(ended).catch((err: unknown) => {
        if (!(err instanceof NoAnswer)) throw err;
        destroySocket(c);
      });
    },
  };
}
