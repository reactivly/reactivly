// Starts a throwaway Postgres for the examples (no Docker needed), creates the
// table and its NOTIFY trigger, then keeps running until Ctrl+C.
import EmbeddedPostgres from "embedded-postgres";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { notifyTriggerSql } from "@reactivly/core/pg";

const pgServer = new EmbeddedPostgres({
  databaseDir: fileURLToPath(new URL("../.pgdata", import.meta.url)),
  user: "postgres",
  password: "postgres",
  port: 5433,
  persistent: true,
  onLog: () => {},
});

const fresh = await pgServer
  .initialise()
  .then(() => true)
  .catch(() => false); // already initialised
await pgServer.start();
if (fresh) await pgServer.createDatabase("reactivly");

const client = new pg.Client({ connectionString: "postgres://postgres:postgres@localhost:5433/reactivly" });
await client.connect();
await client.query(`CREATE TABLE IF NOT EXISTS items (id serial PRIMARY KEY, name text NOT NULL)`);
await client.query(notifyTriggerSql("items"));
await client.end();

console.log("Postgres ready on postgres://postgres:postgres@localhost:5433/reactivly");

const stop = async () => {
  await pgServer.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
