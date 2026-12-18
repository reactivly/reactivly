import { drizzle } from "drizzle-orm/node-postgres";
import { pgTable, serial, text } from "drizzle-orm/pg-core";
import pg from "pg";

/** Default: the embedded Postgres started by `pnpm --filter @examples/shared db`. */
export const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/reactivly";

export const items = pgTable("items", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
});
export type Item = typeof items.$inferSelect;

export const db = drizzle(new pg.Pool({ connectionString: DATABASE_URL }));
