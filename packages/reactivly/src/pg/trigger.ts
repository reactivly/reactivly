// The trigger of a table, and what its notifications say: which values the written rows hold.
//
// One trigger serves every column. A notification carries a short hash of each value, before and
// after the write, and the listener keeps the readers of these values: following another column
// needs no migration. When that does not fit in a notification, it says "the table changed", and
// every reader runs again: sometimes too many, never too few.
import { createHash } from "node:crypto";
import { quoteIdent, quoteLiteral, tableName, tableSchema, type TableRef } from "../shared/tables.js";

/** A column: its name in the database, or a Drizzle column. */
export type ColumnRef = string | { readonly name: string };

/** A value of the column, compared as `to_jsonb` writes it. */
export type ColumnValue = string | number | bigint | boolean;

/** PostgreSQL cuts identifiers, and refuses to notify on channels, longer than this (in bytes). */
const MAX_NAME = 63;
/** Beyond, a statement does not tell its values: `NOTIFY` takes less than 8000 bytes. */
const MAX_ROWS = 100;
const MAX_PAYLOAD = 7999;
/** Longer values (in characters) are not hashed at each write: their readers run at each one. */
const MAX_VALUE = 200;
// The text of a value is not the same everywhere: `to_jsonb` writes "T" in a timestamp, and pads
// a `char(n)`. Both sides hash it without its last spaces, and with "T" for the others.

/** Hexadecimal characters of a hash. Two values with the same one only cost a run. */
const HASH = 8;
/** Starts a payload holding hashes. Any other payload (none, one of another trigger) says nothing. */
const HASHES = "#";

const md5 = (text: string) => createHash("md5").update(text).digest("hex");

/** `name`, or a hash of it when it is too long. */
const fit = (name: string) => (Buffer.byteLength(name) <= MAX_NAME ? name : `reactivly:${md5(name)}`);

const columnName = (column: ColumnRef): string => {
  const name = typeof column === "string" ? column : column?.name;
  if (typeof name !== "string" || !name) throw new TypeError("Expected a column name or a Drizzle column");
  return name;
};

const fullName = (table: TableRef) => {
  const schema = tableSchema(table);
  return `${schema === undefined ? "" : `${schema}.`}${tableName(table)}_changes`;
};

/** The channel the trigger of a table notifies. */
export const channelFor = (table: TableRef): string => fit(fullName(table));

// The readers of a value have a name of their own in the listener, made of the channel to LISTEN to
// and of the hash. PostgreSQL has no null character: never the name of a real channel.
const SEPARATOR = "\0";
const valueName = (channel: string, hash: string) => SEPARATOR + channel + SEPARATOR + hash;
const LONG = "long";

/** The name of the readers of one value of a column. */
export function valueReaders(table: TableRef, column: ColumnRef, value: ColumnValue): string {
  const name = columnName(column);
  if (!["string", "number", "bigint", "boolean"].includes(typeof value))
    throw new TypeError(`Expected a value of ${name}: a string, a number, a bigint or a boolean`);
  const text = String(value).replace(/ +$/, "").replaceAll(" ", "T");
  // PostgreSQL cannot store it: no row has this value.
  if (text.includes("\0")) throw new TypeError(`Invalid value of ${name}: it holds a null character`);
  const length = (s: string) => [...s].length; // in characters, as PostgreSQL counts
  const hash =
    // The null of a JSON column looks like no value in the row: its readers run at each write too.
    length(text) > MAX_VALUE || text === "null" || (typeof value === "number" && text.includes("e"))
      ? LONG
      : md5(`${length(name)}:${name}${text}`).slice(0, HASH);
  return valueName(channelFor(table), hash);
}

/** The channel to LISTEN to for a name of readers. */
export const listenedChannel = (name: string) => (name.startsWith(SEPARATOR) ? name.split(SEPARATOR)[1]! : name);

/** Calls `notify` for the readers concerned by a notification. `active`: all their names. */
export function dispatch(channel: string, payload: string | undefined, active: () => string[], notify: (name: string) => void) {
  notify(channel);
  if (!payload?.startsWith(HASHES)) {
    const values = valueName(channel, "");
    for (const name of active()) if (name.startsWith(values)) notify(name);
    return;
  }
  for (let i = HASHES.length; i < payload.length; i += HASH) notify(valueName(channel, payload.slice(i, i + HASH)));
  notify(valueName(channel, LONG));
}

/**
 * SQL creating the triggers that tell the listener what each statement writes: insert, update,
 * delete or truncate. Run it once per table, in a migration: whatever the queries follow later
 * (`listener.table(table, { by, value })`), and whatever the columns become, it stays the same.
 *
 * It replaces the triggers of the previous versions.
 */
export function notifyTriggerSql(table: TableRef): string {
  const schema = tableSchema(table);
  const inSchema = (name: string) => `${schema === undefined ? "" : `${quoteIdent(schema)}.`}${quoteIdent(name)}`;
  const on = inSchema(tableName(table));
  const channel = channelFor(table);
  const base = fullName(table);
  const fn = inSchema(fit(`${base}_notify`));
  const OLD = "reactivly_old";
  const NEW = "reactivly_new";

  /** Tells the values of `rows`; the statement wrote as many rows as `counted` has. */
  const tell = (
    counted: string,
    rows: string
  ) => `SELECT count(*) INTO written FROM (SELECT 1 FROM ${counted} LIMIT ${MAX_ROWS + 1}) AS rows_written;
      IF written = 0 THEN
        RETURN NULL;
      ELSIF written <= ${MAX_ROWS} THEN
        SELECT '${HASHES}' || coalesce(string_agg(DISTINCT left(md5(convert_to(length(e.key) || ':' || e.key || replace(rtrim(e.value, ' '), ' ', 'T'), 'UTF8')), ${HASH}), ''), '')
          INTO payload FROM (${rows}) AS r, jsonb_each_text(r.content) AS e WHERE length(rtrim(e.value, ' ')) <= ${MAX_VALUE};
      END IF;`;
  // `r.*`: a column may be named `r`.
  const content = (from: string) => `SELECT to_jsonb(r.*) AS content FROM ${from} AS r`;

  const body = `
DECLARE
  written int;
  payload text := '';
BEGIN
  BEGIN
    IF TG_NARGS > 0 THEN
      payload := ''; -- a foreign table: see its triggers
    ELSIF TG_OP = 'INSERT' THEN
      ${tell(NEW, content(NEW))}
    ELSIF TG_OP = 'UPDATE' THEN
      ${tell(NEW, `${content(OLD)} UNION ALL ${content(NEW)}`)}
    ELSIF TG_OP = 'DELETE' THEN
      ${tell(OLD, content(OLD))}
    END IF;
  EXCEPTION WHEN OTHERS THEN
    payload := ''; -- a value that cannot be read must not refuse the write
  END;
  PERFORM pg_catalog.pg_notify(${quoteLiteral(channel)}, CASE WHEN octet_length(payload) <= ${MAX_PAYLOAD} THEN payload ELSE '' END);
  RETURN NULL;
END;
`;
  // Up to 0.7, `by` had its own triggers, named after the table and the column.
  const previous = `
DECLARE
  old record;
BEGIN
  FOR old IN
    SELECT t.tgname, p.oid::regprocedure AS fn FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
    WHERE t.tgrelid = ${quoteLiteral(on)}::regclass AND NOT t.tgisinternal
      AND (starts_with(p.proname::text, ${quoteLiteral(`${tableName(table).replace(/[%:=]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}_changes:`)}) OR p.proname ~ '^reactivly:[0-9a-f]{32}$')
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %s', old.tgname, ${quoteLiteral(on)}::regclass);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgfoid = old.fn::oid) THEN
      EXECUTE format('DROP FUNCTION %s', old.fn);
    END IF;
  END LOOP;
END;
`;
  const trigger = (operation: string) => quoteIdent(fit(`${base}_${operation.toLowerCase()}`));
  const drop = (operation: string) => `DROP TRIGGER IF EXISTS ${trigger(operation)} ON ${on};`;
  const create = (operation: string) => `CREATE TRIGGER ${trigger(operation)} AFTER ${operation} ON ${on} `;
  const call = (argument = "") => `FOR EACH STATEMENT EXECUTE FUNCTION ${fn}(${argument})`;
  // PostgreSQL refuses REFERENCING on a foreign table: its trigger cannot read the rows, and tells
  // every reader. The argument says so to the function, which must not look for the rows: a table of
  // the user could have their name.
  const execute = (operation: string, referencing: string) =>
    `  EXECUTE ${quoteLiteral(create(operation))} || CASE WHEN is_foreign THEN ${quoteLiteral(call("'foreign'"))} ELSE ${quoteLiteral(referencing + call())} END;`;
  const triggers = `
DECLARE
  is_foreign boolean := (SELECT relkind = 'f' FROM pg_catalog.pg_class WHERE oid = ${quoteLiteral(on)}::regclass);
BEGIN
${execute("INSERT", `REFERENCING NEW TABLE AS ${NEW} `)}
${execute("UPDATE", `REFERENCING OLD TABLE AS ${OLD} NEW TABLE AS ${NEW} `)}
${execute("DELETE", `REFERENCING OLD TABLE AS ${OLD} `)}
END;
`;
  return `DO ${dollar(previous)};
DROP TRIGGER IF EXISTS ${quoteIdent(`${tableName(table)}_changes_trigger`)} ON ${on};
CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS ${dollar(body)} LANGUAGE plpgsql;
${["INSERT", "UPDATE", "DELETE", "TRUNCATE"].map(drop).join("\n")}
DO ${dollar(triggers)};
${create("TRUNCATE")}${call()};`;
}

/** `text`, dollar-quoted. */
function dollar(text: string): string {
  let quote = "$reactivly$";
  while (text.includes(quote)) quote = quote.replace(/.$/, "_$$"); // in the name of a table
  return `${quote}${text}${quote}`;
}
