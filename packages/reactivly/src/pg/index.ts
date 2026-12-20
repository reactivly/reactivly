import pg from "pg";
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

/** The subset of `pg.Client` the listener needs. */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  on(event: "notification", listener: (msg: { channel: string }) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  end(): Promise<void>;
}

export type PgListenerConfig = (
  | { connectionString: string }
  /** A dedicated client: LISTEN holds the connection, do not take it from a pool. */
  | { client: ListenClient }
) & {
  /**
   * Groups notifications, in ms: a burst of NOTIFY on a channel (one per statement) re-runs its
   * readers once. The window opens on the first notification and does not move. Defaults to 10;
   * 0 re-runs on every notification.
   */
  batch?: number;
};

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
  let connecting: Promise<unknown> | undefined;

  const ensureConnected = () => {
    connecting ??= client.connect().then(() => {
      client.on("notification", (msg) => channels.notify(msg.channel));
      client.on("error", (err) => channels.fail(err));
    });
    return connecting;
  };

  const channels = createChannels(
    {
      start: (name) => ensureConnected().then(() => client.query(`LISTEN ${quoteIdent(name)}`)),
      stop: (name) => ensureConnected().then(() => client.query(`UNLISTEN ${quoteIdent(name)}`)),
    },
    { batch: config.batch ?? 10 }
  );

  return {
    table: (table) => tableAccessor(table, channels.channel(channelFor(table))),
    channel: channels.channel,
    async close() {
      channels.clear();
      if (connecting) await client.end();
    },
  };
}
