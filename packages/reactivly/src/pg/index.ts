import pg from "pg";
import { createMemo, from, type Accessor } from "@solidjs/signals";

/** The subset of `pg.Client` the listener needs. */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  on(event: "notification", listener: (msg: { channel: string }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  end(): Promise<void>;
}

export type PgListenerConfig =
  | { connectionString: string }
  /** A dedicated client: LISTEN holds the connection, do not take it from a pool. */
  | { client: ListenClient };

/** A table name, or a Drizzle table. */
export type TableRef = string | object;

const drizzleName = Symbol.for("drizzle:Name");

function tableName(table: TableRef): string {
  if (typeof table === "string") return table;
  const name = (table as Record<symbol, unknown>)[drizzleName];
  if (typeof name !== "string") throw new TypeError("Expected a table name or a Drizzle table");
  return name;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const quoteLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Channel a table notifies on, as used by {@link notifyTriggerSql}. */
export const channelFor = (table: TableRef) => `${tableName(table)}_changes`;

/**
 * SQL creating a trigger that runs `NOTIFY <table>_changes` after every
 * insert, update, delete or truncate on the table. Run it once, in a migration.
 */
export function notifyTriggerSql(table: TableRef): string {
  const name = tableName(table);
  const channel = channelFor(table);
  const fn = quoteIdent(`${channel}_notify`);
  return `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(${quoteLiteral(channel)}, TG_OP);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ${quoteIdent(`${channel}_trigger`)} ON ${quoteIdent(name)};
CREATE TRIGGER ${quoteIdent(`${channel}_trigger`)}
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${quoteIdent(name)}
FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();`;
}

export interface PgListener {
  /**
   * The table, as a lazy Solid accessor that changes on every notification.
   * Reading it inside a memo re-runs the memo when the table changes:
   *
   * ```ts
   * const items$ = listener.table(items);
   * const list = createMemo(() => db.select().from(items$()));
   * ```
   */
  table<T extends TableRef>(table: T): Accessor<T>;
  /** A raw channel, as a lazy accessor counting notifications. */
  channel(name: string): Accessor<number>;
  /** Closes the connection. */
  close(): Promise<void>;
}

/** One dedicated connection, shared by every channel; LISTEN only while observed. */
export function createPgListener(config: PgListenerConfig): PgListener {
  const client: ListenClient =
    "client" in config ? config.client : new pg.Client({ connectionString: config.connectionString });
  const listeners = new Map<string, Set<{ notify(): void; fail(err: unknown): void }>>();
  const accessors = new Map<string, Accessor<number>>();
  let connecting: Promise<unknown> | undefined;

  const ensureConnected = () => {
    connecting ??= client.connect().then(() => {
      client.on("notification", (msg) => listeners.get(msg.channel)?.forEach((l) => l.notify()));
      client.on("error", (err) => listeners.forEach((set) => set.forEach((l) => l.fail(err))));
    });
    return connecting;
  };

  const subscribe = (channel: string, listener: { notify(): void; fail(err: unknown): void }) => {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
      ensureConnected()
        .then(() => client.query(`LISTEN ${quoteIdent(channel)}`))
        .catch((err: unknown) => listener.fail(err));
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && listeners.get(channel) === set) {
        listeners.delete(channel);
        ensureConnected()
          .then(() => client.query(`UNLISTEN ${quoteIdent(channel)}`))
          .catch(() => {});
      }
    };
  };

  const channel = (name: string): Accessor<number> => {
    let accessor = accessors.get(name);
    if (!accessor) {
      accessor = createMemo(
        () =>
          from<number>((next, error) => {
            let version = 0;
            next(version);
            return subscribe(name, { notify: () => next(++version), fail: error });
          }),
        { lazy: true }
      );
      accessors.set(name, accessor);
    }
    return accessor;
  };

  return {
    table<T extends TableRef>(table: T): Accessor<T> {
      const changes = channel(channelFor(table));
      return () => {
        changes();
        return table;
      };
    },
    channel,
    async close() {
      listeners.clear();
      if (connecting) await client.end();
    },
  };
}
