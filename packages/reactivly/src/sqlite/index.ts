import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { Accessor } from "@solidjs/signals";
import { createCounters } from "../shared/counters.js";
import {
  createChannels,
  quoteIdent,
  quoteLiteral,
  tableAccessor,
  tableName,
  type TableRef,
} from "../shared/tables.js";

export type { TableRef };

/** Table holding one change counter per table, written by {@link changesTriggerSql}'s triggers. */
export const CHANGES_TABLE = "_reactivly_changes";

/**
 * How changes are detected.
 * - `"triggers"` (default): triggers count the changes of each table; only the changed tables
 *   re-run their readers. Run {@link changesTriggerSql} once per table, in a migration.
 * - `"data_version"`: no trigger, no schema change, no write cost; every commit re-runs the
 *   readers of every watched table.
 */
export type SqliteListenerMode = "triggers" | "data_version";

export interface SqliteListenerConfig {
  /** Path of the database file. Its folder is watched to notice commits quickly. */
  path: string;
  /**
   * Runs a statement and returns its rows, on a connection dedicated to the listener:
   * SQLite only reports to a connection the commits of *other* connections.
   *
   * ```ts
   * const watcher = new DatabaseSync("app.db"); // node:sqlite; better-sqlite3 works the same
   * createSqliteListener({ path: "app.db", query: (sql) => watcher.prepare(sql).all() });
   * ```
   */
  query(sql: string): unknown[] | Promise<unknown[]>;
  /** Defaults to `"triggers"`. */
  mode?: SqliteListenerMode;
  /**
   * Checks for commits at least this often, in ms, in case file events are missed. Defaults to
   * 1000. A failed check (database locked, file replaced…) reaches the readers with their last
   * value, and the checks go on: the first one that succeeds re-runs every reader.
   */
  interval?: number;
  /** Groups the file events of a burst of commits into one check, in ms. Defaults to 10. */
  debounce?: number;
}

export interface SqliteListener {
  /**
   * The table, as a lazy Solid accessor that changes when the table does.
   * Reading it inside a memo re-runs the memo after each commit that changed the table.
   */
  table<T extends TableRef>(table: T): Accessor<T>;
  /** The tables observed now, and how many times the source came back after a failure. */
  stats(): { channels: number; reconnects: number };
  /** Stops watching. The `query` connection stays yours to close. */
  close(): void;
}

/**
 * SQL creating the change counter of a table and the triggers that bump it after every
 * insert, update or delete. Idempotent: run it once, in a migration. Only needed in
 * `"triggers"` mode.
 *
 * SQLite triggers run for each row: bulk writes on the table cost about two to three times
 * more, and `DELETE` without `WHERE` loses its fast path.
 */
export function changesTriggerSql(table: TableRef): string {
  const name = tableName(table);
  const changes = quoteIdent(CHANGES_TABLE);
  const bump = `UPDATE ${changes} SET version = version + 1 WHERE tbl = ${quoteLiteral(name)};`;
  const trigger = (op: "INSERT" | "UPDATE" | "DELETE") => {
    const id = quoteIdent(`${CHANGES_TABLE}_${name}_${op.toLowerCase()}`);
    return `DROP TRIGGER IF EXISTS ${id};
CREATE TRIGGER ${id} AFTER ${op} ON ${quoteIdent(name)} BEGIN ${bump} END;`;
  };
  return `CREATE TABLE IF NOT EXISTS ${changes} (tbl TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
INSERT OR IGNORE INTO ${changes} (tbl) VALUES (${quoteLiteral(name)});
${trigger("INSERT")}
${trigger("UPDATE")}
${trigger("DELETE")}`;
}

const firstValue = (row: unknown) => Object.values(row as Record<string, unknown>)[0];

/**
 * Watches a SQLite database while something reads one of its tables. A commit is noticed
 * through `PRAGMA data_version` (a few µs), checked on file events and every `interval` ms.
 */
export function createSqliteListener(config: SqliteListenerConfig): SqliteListener {
  const { path, query, mode = "triggers", interval = 1000, debounce = 10 } = config;
  const file = basename(path);

  let watcher: FSWatcher | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dataVersion: unknown;
  /** Checks run one at a time; a request during a check runs one more afterwards. */
  let checking: Promise<void> | undefined;
  let again = false;

  const check = async (current: () => boolean) => {
    if (!poll) return; // stopped: nothing to check, nothing to watch
    if (!watcher) armWatcher(); // lost with an error: watch again
    const version = firstValue((await query("PRAGMA data_version"))[0]);
    if (!current() || (version === dataVersion && !counters.failed)) return;
    dataVersion = version;
    if (mode === "triggers") return counters.compare();
    if (counters.failed) return counters.recover();
    channels.active().forEach((table) => channels.notify(table));
  };

  const requestCheck = () => {
    if (checking) {
      again = true;
      return;
    }
    checking = counters.checking(check).finally(() => {
      checking = undefined;
      if (again) {
        again = false;
        requestCheck();
      }
    });
  };

  const armWatcher = () => {
    // The folder, not the file: the -wal file comes and goes with checkpoints.
    const w = watch(dirname(path), (_event, name) => {
      if (name !== null && !String(name).startsWith(file)) return;
      clearTimeout(timer);
      timer = setTimeout(requestCheck, debounce);
    });
    w.on("error", (err) => {
      // Polling goes on; the next check watches again.
      w.close();
      if (watcher === w) watcher = undefined;
      counters.fail(err);
    });
    watcher = w;
  };

  const startWatching = () => {
    poll = setInterval(requestCheck, interval);
    (poll as { unref?: () => void }).unref?.();
  };

  const stopWatching = () => {
    watcher?.close();
    watcher = undefined;
    clearInterval(poll);
    poll = undefined;
    clearTimeout(timer);
    again = false;
    dataVersion = undefined;
    counters.reset();
  };

  const channels = createChannels({
    async start(table) {
      if (!poll) startWatching();
      await counters.starting(async (current) => {
        if (!watcher) armWatcher();
        if (dataVersion === undefined) {
          const version = firstValue((await query("PRAGMA data_version"))[0]);
          if (!current()) return;
          dataVersion ??= version;
        }
        if (mode === "triggers") await counters.baseline(table);
      });
    },
    stop(table) {
      counters.forget(table);
      if (channels.active().length === 0) stopWatching();
    },
  });
  const counters = createCounters(
    channels,
    async () => (await query(`SELECT tbl, version FROM ${quoteIdent(CHANGES_TABLE)}`)) as { tbl: string; version: unknown }[]
  );

  return {
    table: (table) => tableAccessor(table, channels.channel(tableName(table))),
    stats: channels.stats,
    close() {
      channels.clear();
      stopWatching();
    },
  };
}
