// Targeted notifications: one channel per value of a column the developer names.
import { createHash } from "node:crypto";
import { quoteIdent, quoteLiteral, tableName, type TableRef } from "../shared/tables.js";

/** A column: its name in the database, or a Drizzle column. */
export type ColumnRef = string | { readonly name: string };

/** A value of the column, compared as PostgreSQL writes it (`value::text`). */
export type ColumnValue = string | number | bigint | boolean;

/** PostgreSQL cuts identifiers, and refuses to notify on channels, longer than this (in bytes). */
const MAX_NAME = 63;

/** `name`, or a hash of it when it is too long. {@link byTriggerSql} does the same in SQL. */
const fit = (name: string) =>
  Buffer.byteLength(name) <= MAX_NAME ? name : `reactivly:${createHash("md5").update(name).digest("hex")}`;

const columnName = (column: ColumnRef): string => {
  const name = typeof column === "string" ? column : column?.name;
  if (typeof name !== "string" || !name) throw new TypeError("Expected a column name or a Drizzle column");
  return name;
};

/** The separators below, in a name: two different pairs must not give the same channel or trigger. */
const escape = (name: string) => name.replace(/[%:=]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);

const base = (table: TableRef, column: ColumnRef) => `${escape(tableName(table))}_changes:${escape(columnName(column))}`;

/** Changes that concern every value: TRUNCATE. */
export const anyChannel = (table: TableRef, column: ColumnRef) => fit(base(table, column));

export function valueChannel(table: TableRef, column: ColumnRef, value: ColumnValue): string {
  if (!["string", "number", "bigint", "boolean"].includes(typeof value))
    throw new TypeError(`Expected a value of ${columnName(column)}: a string, a number, a bigint or a boolean`);
  const text = String(value);
  // PostgreSQL cannot store it: no row has this value, and LISTEN would fail.
  if (text.includes("\0")) throw new TypeError(`Invalid value of ${columnName(column)}: it holds a null character`);
  return fit(`${base(table, column)}=${text}`);
}

/**
 * Triggers per statement, with transition tables: a statement touching many rows notifies once
 * per distinct value. One trigger per operation: PostgreSQL asks for it with transition tables.
 */
export function byTriggerSql(table: TableRef, column: ColumnRef): string {
  const on = quoteIdent(tableName(table));
  const name = (suffix: string) => quoteIdent(fit(`${base(table, column)}:${suffix}`));
  // Qualified: the column may have the name of the variable below.
  const values = (rows: string) => `SELECT r.${quoteIdent(columnName(column))}::text AS value FROM ${rows} AS r`;
  const notify = (from: string) => `PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= ${MAX_NAME} THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (${from}) AS changed WHERE value IS NOT NULL;`;
  const trigger = (operation: string, referencing = "") => `
DROP TRIGGER IF EXISTS ${name(operation.toLowerCase())} ON ${on};
CREATE TRIGGER ${name(operation.toLowerCase())} AFTER ${operation} ON ${on}
${referencing}FOR EACH STATEMENT EXECUTE FUNCTION ${name("notify")}();`;
  const before = "OLD TABLE AS reactivly_old";
  const after = "NEW TABLE AS reactivly_new";
  const body = `
DECLARE prefix text := ${quoteLiteral(`${base(table, column)}=`)};
BEGIN
  IF TG_OP = 'INSERT' THEN
    ${notify(`${values("reactivly_new")} GROUP BY 1`)}
  ELSIF TG_OP = 'UPDATE' THEN
    ${notify(`${values("reactivly_old")} UNION ${values("reactivly_new")}`)}
  ELSIF TG_OP = 'DELETE' THEN
    ${notify(`${values("reactivly_old")} GROUP BY 1`)}
  ELSE
    PERFORM pg_catalog.pg_notify(${quoteLiteral(anyChannel(table, column))}, '');
  END IF;
  RETURN NULL;
END;
`;
  let quote = "$reactivly$";
  while (body.includes(quote)) quote = quote.replace(/.$/, "_$$"); // in the name of a column
  return `CREATE OR REPLACE FUNCTION ${name("notify")}() RETURNS trigger AS ${quote}${body}${quote} LANGUAGE plpgsql;
${trigger("INSERT", `REFERENCING ${after} `)}${trigger("UPDATE", `REFERENCING ${before} ${after} `)}${trigger("DELETE", `REFERENCING ${before} `)}${trigger("TRUNCATE")}`;
}
