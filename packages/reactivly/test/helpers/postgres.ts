import { execFile, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** A real, throwaway PostgreSQL (no Docker): its connection string, and a connected client. */
export async function startPostgres() {
  const dir = await mkdtemp(join(tmpdir(), "reactivly-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"),
    user: "postgres",
    password: "postgres",
    port,
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C", "--no-sync"],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  const connectionString = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  const db = new pg.Client({ connectionString });
  await db.connect();
  return {
    connectionString,
    db,
    async stop() {
      await db.end();
      // Asked to PostgreSQL itself: on Windows, embedded-postgres kills its processes one by one,
      // and the server replaces them meanwhile, leaving some behind.
      const child = (server as unknown as { process: ChildProcess }).process;
      const exited = new Promise((r) => child.once("exit", r));
      const pgCtl = join(dirname(child.spawnfile), "pg_ctl");
      const asked = await promisify(execFile)(pgCtl, ["stop", "-D", join(dir, "data"), "-m", "immediate", "-w"]).then(
        () => true,
        () => false
      );
      if (asked) await exited;
      else await server.stop();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
