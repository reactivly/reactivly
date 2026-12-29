// A task run by the notifications of a real PostgreSQL: an outbox.
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createLiveTask, type LiveTask } from "../src/index.js";
import { createPgListener, notifyTriggerSql, type PgListener } from "../src/pg/index.js";
import { startPostgres } from "./helpers/postgres.js";
import { settle, until } from "./helpers/time.js";

let server: Awaited<ReturnType<typeof startPostgres>>;
let listener: PgListener;
let task: LiveTask;
let runs = 0;
let ended = 0;
const sent: string[] = [];
const errors: unknown[] = [];
const query = (sql: string, values?: unknown[]) => server.db.query(sql, values);

beforeAll(async () => {
  server = await startPostgres();
  await query("CREATE TABLE outbox (id serial PRIMARY KEY, body text, sent_at timestamptz)");
  await query(notifyTriggerSql("outbox"));
  await query("INSERT INTO outbox (body) VALUES ('before')");
  listener = createPgListener({ connectionString: server.connectionString, reconnect: { minDelay: 2000 } });
  task = createLiveTask(
    listener.table("outbox"),
    async () => {
      runs++;
      const { rows } = await query("SELECT id, body FROM outbox WHERE sent_at IS NULL ORDER BY id");
      for (const { id, body } of rows as { id: number; body: string }[]) {
        sent.push(body);
        await query("UPDATE outbox SET sent_at = now() WHERE id = $1", [id]);
      }
      ended++;
    },
    { retry: true, onError: (error) => errors.push(error) }
  );
}, 60_000);
afterAll(async () => {
  await task?.stop();
  await listener?.close();
  await server?.stop();
}, 30_000);

/** Every run is over, and none starts for a while. */
const quiet = async () => {
  for (let before = -1; before !== runs; ) {
    await until(() => ended > 0 && ended === runs, "the end of the runs");
    before = runs;
    await settle(100);
  }
};
beforeEach(async () => {
  await quiet();
  sent.length = 0;
});

it("sends what was there, then what a NOTIFY tells", async () => {
  expect((await query("SELECT count(*)::int AS n FROM outbox WHERE sent_at IS NULL")).rows).toEqual([{ n: 0 }]);
  await query("INSERT INTO outbox (body) VALUES ('a'), ('b')");
  await until(() => sent.length === 2, "the rows");
  await quiet();
  expect(sent).toEqual(["a", "b"]);
});

it("a notification sent during a cut is not lost", async () => {
  await query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query ~ 'LISTEN|pg_trigger'");
  await until(() => errors.length > 0, "the cut");
  await quiet();
  const before = runs;
  await query("INSERT INTO outbox (body) VALUES ('during')");
  expect(listener.stats().reconnects).toBe(0); // nobody listens
  expect([sent, runs]).toEqual([[], before]);
  await until(() => sent.length === 1, "the return");
  expect(sent).toEqual(["during"]);
  expect(listener.stats().reconnects).toBe(1);
});
