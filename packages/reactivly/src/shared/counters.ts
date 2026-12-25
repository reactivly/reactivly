// Internal: tables watched through change counters that triggers bump (sqlite, mysql).
import type { Channels } from "./tables.js";

export interface Counters {
  /** The source failed: the readers have the error, the next successful check re-runs them. */
  readonly failed: boolean;
  /** Runs what a first reader needs. If it fails, the next successful check re-runs this reader. */
  starting(step: (current: () => boolean) => Promise<void>): Promise<void>;
  /** Runs a check, whose failure goes to the readers. `current()`: they did not all leave since. */
  checking(step: (current: () => boolean) => Promise<void>): Promise<void>;
  /** Reads the counter of a table that has a first reader: only changes from now on count. */
  baseline(table: string): Promise<void>;
  /** Notifies the tables whose counter changed. After a failure, re-runs every reader instead. */
  compare(): Promise<void>;
  /** The source is down. */
  fail(err: unknown): void;
  /** The source is back: re-runs every reader. */
  recover(): void;
  /** The last reader of a table left. */
  forget(table: string): void;
  /** The last reader of all left: what is still running no longer matters. */
  reset(): void;
}

/** `read` gives the counters of these tables, and maybe of others. */
export function createCounters(
  channels: Channels,
  read: (tables: string[]) => Promise<{ tbl: string; version: unknown }[]>
): Counters {
  /** Last counter seen per table; none while its baseline is being read. */
  const seen = new Map<string, string>();
  let failed = false;
  let generation = 0;

  /** Whether the readers of now are still there, later. */
  const sameReaders = () => {
    const mine = generation;
    return () => mine === generation;
  };

  const versionsOf = async (tables: string[]) => {
    const versions = new Map((await read(tables)).map((row) => [row.tbl, String(row.version)]));
    for (const table of tables)
      if (!versions.has(table))
        throw new Error(`No change triggers on "${table}": run changesTriggerSql("${table}") once, in a migration`);
    return versions;
  };

  const fail = (err: unknown) => {
    failed = true;
    channels.fail(err);
  };
  const recover = () => {
    failed = false;
    channels.recover();
  };

  return {
    get failed() {
      return failed;
    },
    async starting(step) {
      const current = sameReaders();
      try {
        await step(current);
      } catch (err) {
        if (current()) failed = true;
        throw err;
      }
    },
    async checking(step) {
      const current = sameReaders();
      try {
        await step(current);
      } catch (err) {
        if (current()) fail(err);
      }
    },
    async baseline(table) {
      const current = sameReaders();
      const version = (await versionsOf([table])).get(table)!;
      if (current() && channels.active().includes(table)) seen.set(table, version);
    },
    async compare() {
      const current = sameReaders();
      const tables = channels.active();
      const versions = await versionsOf(tables);
      if (!current()) return;
      if (failed) {
        // Changes made while failing were not seen: new baselines, and every reader re-runs.
        for (const table of tables) seen.set(table, versions.get(table)!);
        // A table read since this check began has no baseline yet: recover on a later check.
        if (channels.active().every((table) => seen.has(table))) recover();
        return;
      }
      for (const table of tables) {
        const version = versions.get(table)!;
        if (!seen.has(table) || seen.get(table) === version) continue;
        seen.set(table, version);
        channels.notify(table);
      }
    },
    fail,
    recover,
    forget: (table) => void seen.delete(table),
    reset() {
      generation++;
      seen.clear();
      failed = false;
    },
  };
}
