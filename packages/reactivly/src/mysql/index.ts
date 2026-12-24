import type { Accessor } from "@solidjs/signals";
import { createChannels, tableAccessor, tableName, type TableRef } from "../shared/tables.js";
import { heartbeatDelays, inTime, NoAnswer, type HeartbeatOptions } from "../shared/heartbeat.js";
import { createRetry, type ReconnectOptions } from "../shared/retry.js";

export type { HeartbeatOptions, ReconnectOptions, TableRef };

/** Table holding the change counters written by {@link changesTriggerSql}'s triggers. */
export const CHANGES_TABLE = "_reactivly_changes";

/**
 * Counter rows per table. Each connection bumps the row `CONNECTION_ID() % SHARDS`: concurrent
 * writers rarely wait on the same row lock, which a single counter row would serialize.
 */
export const SHARDS = 16;

/** Connection options of the binlog client, passed to `@vlasky/zongji` (mysql2 options). */
export interface BinlogConnection {
  host?: string;
  port?: number;
  user: string;
  password?: string;
  [option: string]: unknown;
}

interface CommonConfig {
  /**
   * Groups changes, in ms: the changes of a burst of commits re-run each table's readers once.
   * The window opens on the first change and does not move. Defaults to 10; 0 re-runs on every
   * change.
   */
  batch?: number;
  /**
   * Detects a connection that died without a word (network cut, firewall dropping idle
   * connections): nothing tells it from a database without writes. In binlog mode, the server
   * sends a sign of life after `interval` without events, and a stream silent for `interval` +
   * `timeout` is lost: readers get the error, and a new one opens. In triggers mode, only
   * `timeout` counts: the longest wait for `query`. `false` trusts the connection.
   */
  heartbeat?: HeartbeatOptions | false;
}

/**
 * Reads the binary log, like a replica: a commit is seen within milliseconds, with no trigger,
 * no schema change and no polling. Needs `@vlasky/zongji`, `binlog_format=ROW` (the default),
 * and a user with `REPLICATION SLAVE`, `REPLICATION CLIENT` and `SELECT`.
 */
export interface MysqlBinlogConfig extends CommonConfig {
  mode?: "binlog";
  /** The binlog connection. A dedicated connection, opened while a table is read. */
  connection: BinlogConnection;
  /** The database (schema) holding the tables. */
  database: string;
  /**
   * The replica id of this listener, unique among the server's replicas and binlog readers:
   * the server drops a connection when another one opens with the same id. Defaults to a
   * random id.
   */
  serverId?: number;
  /**
   * When the binlog stream fails, readers get the error with their last value, and the listener
   * opens a new stream while someone reads, then re-runs every reader (the changes made
   * meanwhile were not read). Delays between attempts: 250 ms, doubling up to 10 s by default.
   * `false` waits for the next reader instead.
   */
  reconnect?: ReconnectOptions | false;
}

/**
 * Triggers count the changes of each table; the listener reads the counters every `interval`
 * ms. For servers where the binlog is off or not reachable. Run {@link changesTriggerSql} once
 * per table, in a migration.
 */
export interface MysqlTriggersConfig extends CommonConfig {
  mode: "triggers";
  /**
   * Runs a statement and returns its rows. Use an autocommit connection or a pool, not a
   * connection inside a transaction: a REPEATABLE READ snapshot would hide new commits.
   *
   * ```ts
   * const pool = mysql.createPool(url); // mysql2/promise
   * createMysqlListener({ mode: "triggers", query: async (sql) => (await pool.query(sql))[0] as unknown[] });
   * ```
   */
  query(sql: string): Promise<unknown[]>;
  /**
   * Reads the counters this often, in ms. Defaults to 500. A failed read reaches the readers
   * with their last value, and the reads go on: the first one that succeeds re-runs every reader.
   */
  interval?: number;
}

export type MysqlListenerConfig = MysqlBinlogConfig | MysqlTriggersConfig;

export interface MysqlListener {
  /**
   * The table, as a lazy Solid accessor that changes when the table does.
   * Reading it inside a memo re-runs the memo after each commit that changed the table.
   */
  table<T extends TableRef>(table: T): Accessor<T>;
  /** The tables observed now, and how many times the source came back after a failure. */
  stats(): { channels: number; reconnects: number };
  /** Stops listening and closes the binlog connection. A `query` function stays yours. */
  close(): Promise<void>;
}

const quoteIdent = (name: string) => `\`${name.replace(/`/g, "``")}\``;
const quoteLiteral = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

/**
 * SQL statements creating the change counters of a table and the triggers that bump them after
 * every insert, update or delete. Idempotent: run them once, in a migration, one statement at a
 * time. Only needed in `"triggers"` mode.
 *
 * MySQL triggers run for each row: a statement writing many rows bumps a counter for each.
 * `TRUNCATE` fires no trigger.
 */
export function changesTriggerSql(table: TableRef): string[] {
  const name = tableName(table);
  const changes = quoteIdent(CHANGES_TABLE);
  const shards = Array.from({ length: SHARDS }, (_, shard) => `(${quoteLiteral(name)}, ${shard})`);
  const statements = [
    `CREATE TABLE IF NOT EXISTS ${changes} (tbl VARCHAR(64) NOT NULL, shard TINYINT UNSIGNED NOT NULL, version BIGINT UNSIGNED NOT NULL DEFAULT 0, PRIMARY KEY (tbl, shard))`,
    `INSERT IGNORE INTO ${changes} (tbl, shard) VALUES ${shards.join(", ")}`,
  ];
  for (const op of ["insert", "update", "delete"]) {
    const trigger = `${CHANGES_TABLE}_${name}_${op}`;
    if (trigger.length > 64) throw new Error(`Table name too long for a trigger name: "${name}"`);
    statements.push(
      `DROP TRIGGER IF EXISTS ${quoteIdent(trigger)}`,
      `CREATE TRIGGER ${quoteIdent(trigger)} AFTER ${op.toUpperCase()} ON ${quoteIdent(name)} FOR EACH ROW ` +
        `UPDATE ${changes} SET version = version + 1 WHERE tbl = ${quoteLiteral(name)} AND shard = CONNECTION_ID() % ${SHARDS}`
    );
  }
  return statements;
}

/** Watches MySQL tables while something reads them: through the binlog (default) or triggers. */
export function createMysqlListener(config: MysqlListenerConfig): MysqlListener {
  return config.mode === "triggers" ? triggersListener(config) : binlogListener(config);
}

// ---------------------------------------------------------------------------------------------
// Binlog

/** The part of `@vlasky/zongji` the listener uses. */
interface BinlogReader {
  start(options: Record<string, unknown>): void;
  stop(): void;
  on(event: "binlog", listener: (event: BinlogEvent) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  once(event: "ready", listener: () => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  removeAllListeners(event?: string): unknown;
  /** The mysql2 connection of the stream, created by `start`. */
  connection?: {
    query(sql: string, done: (err: unknown) => void): unknown;
    stream?: { bytesRead?: number };
  } | null;
}

interface BinlogEvent {
  getEventName(): string;
  tableId?: number;
  tableMap?: Record<number, { parentSchema: string; tableName: string }>;
  query?: string;
}

type ZongJiModule = { default: new (connection: BinlogConnection) => BinlogReader };

// The module name in a variable: TypeScript does not resolve it, so the published types do
// not depend on the optional peer.
const zongjiModule = "@vlasky/zongji";

const ROW_EVENTS = new Set(["writerows", "updaterows", "deleterows"]);

function binlogListener(config: MysqlBinlogConfig): MysqlListener {
  const { connection, database, batch = 10 } = config;
  const serverId = config.serverId ?? 0x10000 + Math.floor(Math.random() * 0x7ffe0000);
  /** Tables changed by the transaction being read, notified at its commit. */
  const touched = new Set<string>();
  let reader: Promise<BinlogReader> | undefined;
  /** A stream was lost: the readers have the error, the next stream to start re-runs them all. */
  let lost = false;

  // The binlog sends the row events of every table; zongji decodes only the tables read now.
  const filters = () => ({
    includeEvents: ["tablemap", "writerows", "updaterows", "deleterows", "xid", "query"],
    includeSchema: { [database]: channels.active() },
  });

  const commit = () => {
    touched.forEach((table) => channels.notify(table));
    touched.clear();
  };

  const onEvent = (event: BinlogEvent) => {
    const name = event.getEventName();
    if (ROW_EVENTS.has(name)) {
      const table = event.tableMap?.[event.tableId!];
      if (table?.parentSchema === database) touched.add(table.tableName);
    } else if (name === "xid") {
      commit();
    } else if (name === "query") {
      const query = (event.query ?? "").trim().toUpperCase();
      if (query === "BEGIN") return;
      commit(); // "COMMIT" ends a transaction on a non-transactional table (no xid)
      // Anything else is DDL (TRUNCATE, ALTER, DROP…), logged as a statement: re-run every table.
      if (query !== "COMMIT") channels.active().forEach((table) => channels.notify(table));
    }
  };

  const heartbeat = heartbeatDelays(config.heartbeat);
  const watches = new WeakMap<BinlogReader, ReturnType<typeof setInterval>>();

  /** Asks the server for signs of life; before the stream starts, on the same connection. */
  const askHeartbeat = (z: BinlogReader) => {
    if (!heartbeat) return;
    const period = Math.round(heartbeat.interval * 1e6); // ns; "master" before MySQL 8.4 and on MariaDB
    // An error here is one of the connection, which the reader reports.
    z.connection?.query(`SET @master_heartbeat_period = ${period}, @source_heartbeat_period = ${period}`, () => {});
  };

  /**
   * Calls `dead` when nothing comes any more. Counts bytes, not events: zongji hides the events
   * of other tables. Counts checks, not time: a blocked event loop is not a silent server.
   */
  const watch = (z: BinlogReader, dead: (err: Error) => void) => {
    if (!heartbeat) return;
    const received = () => z.connection?.stream?.bytesRead;
    let last = received();
    if (last === undefined) return;
    let silent = 0;
    const timer = setInterval(() => {
      const now = received();
      silent = now === last ? silent + 1 : 0;
      last = now;
      if (silent < 4) return;
      clearInterval(timer);
      dead(new Error("The MySQL binlog stream does not answer"));
    }, (heartbeat.interval + heartbeat.timeout) / 4);
    watches.set(z, timer);
  };

  const dispose = (z: BinlogReader) => {
    clearInterval(watches.get(z));
    z.removeAllListeners();
    z.on("error", () => {}); // a late socket error must not crash the process
    z.stop();
  };
  const stopReader = (closing: Promise<BinlogReader>) => closing.then(dispose, () => {});

  const open = (): Promise<BinlogReader> => {
    if (reader) return reader;
    const opening: Promise<BinlogReader> = (async () => {
      const { default: ZongJi } = (await import(zongjiModule).catch((err: unknown) => {
        throw new Error('The binlog mode of @reactivly/core/mysql needs "@vlasky/zongji": install it, or use mode "triggers"', { cause: err });
      })) as ZongJiModule;
      const z = new ZongJi(connection);
      try {
        const ready = new Promise<void>((resolve, reject) => {
          z.once("ready", resolve);
          z.on("error", reject);
          z.start({ startAtEnd: true, serverId, ...filters() });
          askHeartbeat(z);
        });
        await inTime(ready, heartbeat?.timeout, "The MySQL server does not answer");
      } catch (err) {
        dispose(z);
        throw err;
      }
      z.removeAllListeners("error");
      z.on("binlog", onEvent);
      const onLost = (err: Error) => {
        // The stream is gone: readers get the error, and a new stream opens (see `reconnect`).
        if (reader) stopReader(reader);
        reader = undefined;
        touched.clear();
        lost = true;
        channels.fail(err);
        if (config.reconnect !== false && !closed && channels.active().length > 0) retry.schedule();
      };
      z.on("error", onLost);
      watch(z, onLost);
      return z;
    })().catch((err: unknown) => {
      if (reader === opening) reader = undefined; // a late failure must not clear a newer stream
      throw err;
    });
    return (reader = opening);
  };

  /**
   * Opens the stream if needed and sets its filters to the tables read now. Re-runs every reader
   * if a stream was lost before, unless this one was retired meanwhile (its last reader left).
   */
  const run = async () => {
    const opening = open();
    const z = await opening;
    if (reader !== opening) return;
    z.start(filters()); // already running: updates the filters
    if (lost) {
      lost = false;
      channels.recover();
    }
  };

  let closed = false;
  /** Opens a new stream for the tables read now, then re-runs every reader. */
  const retry = createRetry(async () => {
    if (closed || channels.active().length === 0) return;
    await run();
  }, config.reconnect || {});

  const channels = createChannels(
    {
      async start() {
        try {
          await run();
        } catch (err) {
          lost = true; // the readers get this error: the stream that opens later re-runs them
          if (config.reconnect !== false && !closed) retry.schedule();
          throw err;
        }
      },
      async stop() {
        if (channels.active().length === 0) retry.cancel();
        if (!reader) return;
        if (channels.active().length > 0) return (await reader).start(filters());
        const closing = reader;
        reader = undefined;
        touched.clear();
        lost = false; // no reader left to recover
        await stopReader(closing);
      },
    },
    { batch }
  );

  return {
    table: (table) => tableAccessor(table, channels.channel(tableName(table))),
    stats: channels.stats,
    async close() {
      closed = true;
      retry.cancel();
      channels.clear();
      touched.clear();
      const closing = reader;
      reader = undefined;
      if (closing) await stopReader(closing);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Triggers

function triggersListener(config: MysqlTriggersConfig): MysqlListener {
  const { query, interval = 500, batch = 10 } = config;
  const timeout = heartbeatDelays(config.heartbeat)?.timeout;
  /** Last counter sum seen per table. */
  const seen = new Map<string, string>();
  let poll: ReturnType<typeof setInterval> | undefined;
  let checking = false;
  let generation = 0;
  /** A check failed: the readers have the error, the next successful check re-runs them. */
  let failed = false;
  /** Reads given up on, whose `query` still holds a connection: they space out the next checks. */
  let abandoned = 0;
  let pausedUntil = 0;
  let answers = 0;
  const noAnswer = "The MySQL server does not answer";
  const paused = () => abandoned > 0 && Date.now() < pausedUntil;

  const readCounters = async (tables: string[]) => {
    const answersBefore = answers;
    const answer = query(
      `SELECT tbl, SUM(version) AS version FROM ${quoteIdent(CHANGES_TABLE)} ` +
        `WHERE tbl IN (${tables.map(quoteLiteral).join(", ")}) GROUP BY tbl`
    );
    // One read without an answer would stop the polling: the next one waits for it.
    const rows = (await inTime(answer, timeout, noAnswer).catch((err: unknown) => {
      if (err instanceof NoAnswer) {
        abandoned++;
        const settled = () => void abandoned--;
        answer.then(settled, settled);
        // One more timeout, then twice longer each time, up to 6: 10 s to 1 minute by default.
        // Not if the server answered another read meanwhile: only this one was lost.
        if (answers === answersBefore) pausedUntil = Date.now() + timeout! * Math.min(6, 2 ** (abandoned - 1));
      }
      throw err;
    })) as { tbl: string; version: unknown }[];
    answers++;
    pausedUntil = 0;
    const versions = new Map(rows.map((row) => [row.tbl, String(row.version)]));
    for (const table of tables)
      if (!versions.has(table))
        throw new Error(`No change triggers on "${table}": run changesTriggerSql("${table}") once, in a migration`);
    return versions;
  };

  const check = async () => {
    const tables = channels.active();
    if (checking || tables.length === 0) return;
    if (paused()) return;
    checking = true;
    const run = generation;
    try {
      const versions = await readCounters(tables);
      if (run !== generation) return;
      if (failed) {
        // Changes made while failing were not seen: new baselines, and every reader re-runs.
        for (const table of tables) seen.set(table, versions.get(table)!);
        // A table read since this check began has no baseline yet: recover on a later check.
        if (channels.active().some((table) => !seen.has(table))) return;
        failed = false;
        return channels.recover();
      }
      for (const table of tables) {
        if (!seen.has(table)) continue; // its baseline is still being read
        const version = versions.get(table)!;
        if (seen.get(table) !== version) {
          seen.set(table, version);
          channels.notify(table);
        }
      }
    } catch (err) {
      if (run !== generation) return; // a check of readers that left
      failed = true;
      channels.fail(err);
    } finally {
      checking = false;
    }
  };

  const stopPolling = () => {
    generation++;
    clearInterval(poll);
    poll = undefined;
    seen.clear();
    failed = false;
  };

  const channels = createChannels(
    {
      async start(table) {
        if (!poll) {
          poll = setInterval(() => void check(), interval);
          (poll as { unref?: () => void }).unref?.();
        }
        // Baseline: changes from now on, not those made before the first reader.
        const run = generation;
        let version: string;
        try {
          if (paused()) throw new NoAnswer(noAnswer); // readers that come and go must not add reads
          version = (await readCounters([table])).get(table)!;
        } catch (err) {
          // The polling retries; its first success re-runs this reader (if it is still there).
          if (run === generation) failed = true;
          throw err;
        }
        if (run === generation && channels.active().includes(table)) seen.set(table, version);
      },
      stop(table) {
        seen.delete(table);
        if (channels.active().length === 0) stopPolling();
      },
    },
    { batch }
  );

  return {
    table: (table) => tableAccessor(table, channels.channel(tableName(table))),
    stats: channels.stats,
    async close() {
      channels.clear();
      stopPolling();
    },
  };
}
