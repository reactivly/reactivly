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
/**
 * The version of the triggers, written in their function. To raise with each change of their SQL:
 * the `install` of the listener replaces an older version, never a newer one (servers of two
 * versions may run together during a deployment).
 */
const VERSION = 1;
const VERSION_MARK = "reactivly trigger, version ";

const OPERATIONS = ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;
type Operation = (typeof OPERATIONS)[number];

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

/** A table, given as "table", as "schema.table" or as a Drizzle table. */
const parse = (table: TableRef): { schema: string | undefined; name: string } => {
  if (typeof table !== "string") return { schema: tableSchema(table), name: tableName(table) };
  const parts = table.split(".");
  if (parts.length > 2 || parts.includes("")) throw new TypeError(`Invalid table name "${table}": expected "table" or "schema.table"`);
  return { schema: parts.length > 1 ? parts[0] : undefined, name: parts.at(-1)! };
};

/** The table as the user names it: "table" or "schema.table". */
export const displayName = (table: TableRef) => {
  const { schema, name } = parse(table);
  return schema === undefined ? name : `${schema}.${name}`;
};

const fullName = (table: TableRef) => `${displayName(table)}_changes`;

/** The channel the trigger of a table notifies. */
export const channelFor = (table: TableRef): string => fit(fullName(table));

// The readers of a value have a name of their own in the listener, made of the channel to LISTEN to
// and of the hash. PostgreSQL has no null character: never the name of a real channel.
const SEPARATOR = "\0";
const valueName = (channel: string, hash: string) => SEPARATOR + channel + SEPARATOR + hash;
const LONG = "long";
const TABLE = "table";

/** The name of the readers of a whole table: not its channel, which may also be read as such. */
export const tableReaders = (table: TableRef) => valueName(channelFor(table), TABLE);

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
    // So do those of an array, a composite or JSON: `to_jsonb` does not write them as a query does.
    length(text) > MAX_VALUE || text === "null" || /^\s*[{[("]/.test(String(value)) || (typeof value === "number" && text.includes("e"))
      ? LONG
      : md5(`${length(name)}:${name}${text}`).slice(0, HASH);
  return valueName(channelFor(table), hash);
}

/** How the devtools show the readers of a value. Those of long and structured values are together. */
export const valueLabel = (table: TableRef, column: ColumnRef, value: ColumnValue) =>
  valueReaders(table, column, value) === valueName(channelFor(table), LONG)
    ? `${displayName(table)}[*]`
    : `${displayName(table)}[${columnName(column)}=${String(value)}]`;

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
  notify(valueName(channel, TABLE));
}

/** The table and the function, quoted for SQL, and the name of the trigger of an operation. */
function names(table: TableRef) {
  const { schema, name } = parse(table);
  const base = fullName(table);
  const inSchema = (other: string) => `${schema === undefined ? "" : `${quoteIdent(schema)}.`}${quoteIdent(other)}`;
  return {
    on: inSchema(name),
    fn: inSchema(fit(`${base}_notify`)),
    trigger: (operation: Operation) => fit(`${base}_${operation.toLowerCase()}`),
  };
}

/** What {@link triggersSql} answers. */
export interface Triggers {
  /** The table exists, in the `search_path` of the connection when it is named without a schema. */
  found: boolean;
  /** Every operation has its trigger, enabled. */
  complete: boolean;
  /** Their function is the one of this version, or of a newer one. */
  current: boolean;
  /** The version of the function, whatever the triggers: `null` when there is none. */
  version: number | null;
}

/** SQL reading which triggers of {@link notifyTriggerSql} a table has: one row of {@link Triggers}. */
export function triggersSql(table: TableRef): string {
  const { on, fn, trigger } = names(table);
  const version = `coalesce(substring(p.prosrc FROM '${VERSION_MARK}([0-9]+)')::int, 0)`;
  const relation = `pg_catalog.to_regclass(${quoteLiteral(on)})`;
  return `SELECT ${relation} IS NOT NULL AS found, count(*) = ${OPERATIONS.length} AS complete,
  coalesce(min(${version}), 0) >= ${VERSION} AS current,
  (SELECT ${version} FROM pg_catalog.pg_proc AS p WHERE p.oid = pg_catalog.to_regprocedure(${quoteLiteral(`${fn}()`)})) AS version
FROM pg_catalog.pg_trigger AS t JOIN pg_catalog.pg_proc AS p ON p.oid = t.tgfoid
WHERE t.tgrelid = ${relation} AND t.tgenabled IN ('O', 'A') AND t.tgname IN (${OPERATIONS.map((o) => quoteLiteral(trigger(o))).join(", ")})`;
}

/**
 * SQL running {@link notifyTriggerSql} from a running server, in one transaction. Creating a
 * trigger waits for the writes in progress, and the next ones queue behind it: it gives up after
 * `lockTimeout` ms. Servers starting together take turns, and look again at what the previous one
 * left. A function of this version stays: only its owner may replace it. The triggers of a newer
 * version are not repaired: only that version knows what they are.
 */
export function installSql(table: TableRef, lockTimeout: number): string {
  const { createFunction, createTriggers } = statements(table);
  return `SELECT pg_catalog.set_config('lock_timeout', '${lockTimeout}', true);
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('reactivly'), pg_catalog.hashtext(${quoteLiteral(fullName(table))}));
DO ${dollar(`
DECLARE
  installed record;
BEGIN
  ${triggersSql(table).replace("SELECT ", "SELECT INTO installed ")};
  IF installed.complete AND installed.current THEN
    RETURN;
  ELSIF installed.version > ${VERSION} THEN
    RAISE EXCEPTION USING MESSAGE = ${quoteLiteral(
      `The notify triggers on "${displayName(table)}" are those of a newer version of reactivly, and one is missing or disabled: run the notifyTriggerSql of that version`
    )};
  END IF;
  IF installed.version IS DISTINCT FROM ${VERSION} THEN
    EXECUTE ${quoteLiteral(createFunction)};
  END IF;
  EXECUTE ${quoteLiteral(createTriggers)};
END;
`)};`;
}

/**
 * SQL creating the triggers that tell the listener what each statement writes: insert, update,
 * delete or truncate. Run it once per table, in a migration: whatever the queries follow later
 * (`listener.table(table, { by, value })`), and whatever the columns become, it stays the same.
 * Running it again replaces them, without blocking the reads. Needs PostgreSQL 14.
 */
export function notifyTriggerSql(table: TableRef): string {
  const { createFunction, createTriggers } = statements(table);
  return `${createFunction}\n${createTriggers}`;
}

function statements(table: TableRef) {
  const { on, fn, trigger } = names(table);
  const channel = channelFor(table);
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
-- ${VERSION_MARK}${VERSION}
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
  const create = (operation: Operation) => `CREATE OR REPLACE TRIGGER ${quoteIdent(trigger(operation))} AFTER ${operation} ON ${on} `;
  const call = (argument = "") => `FOR EACH STATEMENT EXECUTE FUNCTION ${fn}(${argument})`;
  // PostgreSQL refuses REFERENCING on a foreign table: its trigger cannot read the rows, and tells
  // every reader. The argument says so to the function, which must not look for the rows: a table of
  // the user could have their name.
  const execute = (operation: Operation, referencing: string) =>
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
  return {
    createFunction: `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS ${dollar(body)} LANGUAGE plpgsql;`,
    createTriggers: `DO ${dollar(triggers)};
${create("TRUNCATE")}${call()};`,
  };
}

/** `text`, dollar-quoted. */
function dollar(text: string): string {
  let quote = "$reactivly$";
  while (text.includes(quote)) quote = quote.replace(/.$/, "_$$"); // in the name of a table
  return `${quote}${text}${quote}`;
}
