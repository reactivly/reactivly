import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { Accessor } from "@solidjs/signals";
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
  /** Last counter seen per table, in "triggers" mode. */
  const seen = new Map<string, number>();
  /** Checks run one at a time; a request during a check runs one more afterwards. */
  let checking: Promise<void> | undefined;
  let again = false;
  let generation = 0;
  /** A check failed: the readers have the error, the next successful check re-runs them. */
  let failed = false;

  const readCounters = async (tables: string[]) => {
    const rows = (await query(`SELECT tbl, version FROM ${quoteIdent(CHANGES_TABLE)}`)) as {
      tbl: string;
      version: number;
    }[];
    const versions = new Map(rows.map((row) => [row.tbl, Number(row.version)]));
    for (const table of tables)
      if (!versions.has(table))
        throw new Error(`No change triggers on "${table}": run changesTriggerSql("${table}") once, in a migration`);
    return versions;
  };

  const recovered = () => {
    failed = false;
    channels.recover();
  };

  const check = async () => {
    if (!poll) return; // stopped: nothing to check, nothing to watch
    const run = generation;
    if (!watcher) armWatcher(); // lost with an error: watch again
    const version = firstValue((await query("PRAGMA data_version"))[0]);
    if (run !== generation || (version === dataVersion && !failed)) return;
    dataVersion = version;
    const tables = channels.active();
    if (mode === "data_version") {
      if (failed) return recovered();
      return tables.forEach((table) => channels.notify(table));
    }
    const versions = await readCounters(tables);
    if (run !== generation) return;
    if (failed) {
      // Changes made while failing were not seen: new baselines, and every reader re-runs.
      for (const table of tables) seen.set(table, versions.get(table)!);
      // A table read since this check began has no baseline yet: recover on a later check.
      if (channels.active().some((table) => !seen.has(table))) return;
      return recovered();
    }
    for (const table of tables) {
      const v = versions.get(table)!;
      if (seen.get(table) !== v) {
        seen.set(table, v);
        channels.notify(table);
      }
    }
  };

  const requestCheck = () => {
    if (checking) {
      again = true;
      return;
    }
    const run = generation;
    checking = check()
      .catch((err: unknown) => {
        if (run !== generation) return; // a check of readers that left
        failed = true;
        channels.fail(err);
      })
      .finally(() => {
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
      failed = true;
      channels.fail(err);
    });
    watcher = w;
  };

  const startWatching = () => {
    generation++;
    poll = setInterval(requestCheck, interval);
    (poll as { unref?: () => void }).unref?.();
  };

  const stopWatching = () => {
    generation++;
    watcher?.close();
    watcher = undefined;
    clearInterval(poll);
    poll = undefined;
    clearTimeout(timer);
    again = false;
    dataVersion = undefined;
    seen.clear();
    failed = false;
  };

  const channels = createChannels({
    async start(table) {
      if (!poll) startWatching();
      try {
        if (!watcher) armWatcher();
        // Baseline: changes from now on, not those made before the first reader.
        dataVersion ??= firstValue((await query("PRAGMA data_version"))[0]);
        if (mode === "triggers") seen.set(table, (await readCounters([table])).get(table)!);
      } catch (err) {
        failed = true; // the polling retries; its first success re-runs this reader
        throw err;
      }
    },
    stop(table) {
      seen.delete(table);
      if (channels.active().length === 0) stopWatching();
    },
  });

  return {
    table: (table) => tableAccessor(table, channels.channel(tableName(table))),
    stats: channels.stats,
    close() {
      channels.clear();
      stopWatching();
    },
  };
}
