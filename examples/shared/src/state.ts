// Server state, written with Solid primitives only. Reactivly adds the pg and fs sources.
import { createMemo, createProjection, createRoot, createSignal, onCleanup } from "@solidjs/signals";
import { asc, count, eq, sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { watchFile } from "@reactivly/core/fs";
import { createPgListener } from "@reactivly/core/pg";
import { createSessions } from "@reactivly/core";
import { DATABASE_URL, db, items, type Item } from "./db.js";

/* ---------- Global: module level, shared by every client ---------- */

export const [counter, setCounter] = createSignal(0);

export const fileContent = watchFile(fileURLToPath(new URL("../data.txt", import.meta.url)));

const listener = createPgListener({ connectionString: DATABASE_URL });
/** The table; reading it re-runs the reader on every INSERT/UPDATE/DELETE. */
const items$ = listener.table(items);

/** Computed once for all clients, only while someone reads it. */
export const itemCount = createMemo(
  async () => {
    const table = items$();
    const [row] = await db.select({ n: count() }).from(table);
    return row?.n ?? 0;
  },
  { lazy: true }
);

export const addItem = (name: string) => db.insert(items).values({ name });
export const deleteItem = (id: number) => db.delete(items).where(eq(items.id, id));

/* ---------- Session: one Solid root per connection ---------- */

export function createSession() {
  return createRoot((dispose) => {
    const [user, setUser] = createSignal<string | null>(null);
    const [minLength, setMinLength] = createSignal(0);

    /** Items of at least `minLength` characters, reconciled by id. */
    const posts = createProjection<Item[]>(
      async () => {
        // Tracked reads first: reads after an `await` are not tracked.
        const min = minLength();
        const table = items$();
        // Debounce: a newer run aborts this one while it waits.
        const ctrl = new AbortController();
        onCleanup(() => ctrl.abort());
        await sleep(150, undefined, { signal: ctrl.signal });
        return db
          .select()
          .from(table)
          .where(sql`length(${table.name}) >= ${min}`)
          .orderBy(asc(table.id));
      },
      [],
      { key: "id" }
    );

    return { user, setUser, minLength, setMinLength, posts, dispose };
  });
}

export type Session = ReturnType<typeof createSession>;

/* ---------- Sessions identified by a cookie ---------- */

/**
 * One session per cookie, not per connection: it survives reconnections and is shared by
 * every request of a client (SSE subscriptions, HTTP mutations). Disposed 30 s after its
 * last request ends.
 */
export const sessions = createSessions(() => createSession(), { ttl: 30_000 });
