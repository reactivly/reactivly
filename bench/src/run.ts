// Load test of the database → server part. Starts a throwaway Postgres (no Docker), then runs
// each scenario in a fresh process and prints a table.
//
//   pnpm --filter @reactivly/bench load                       # the default matrix
//   pnpm --filter @reactivly/bench load shared 1000,10000 10,100 15 20
//     → scenario(s), clients, writes per second, seconds per run, distinct parameter values
//       (default: one per client). Scenarios: shared, per-client, keyed, and the prototypes
//       grouped, gated, grouped-gated (see scenario.ts).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { notifyTriggerSql } from "@reactivly/core/pg";
import type { ScenarioConfig } from "./scenario.ts";

const list = <T>(
  arg: string | undefined,
  fallback: T[],
  map: (s: string) => T,
) => (arg ? arg.split(",").map(map) : fallback);
const [scenarioArg, clientsArg, writesArg, secondsArg, groupsArg] =
  process.argv.slice(2);
const scenarios = list(
  scenarioArg,
  ["shared", "per-client", "sync", "sync-grouped"] as const,
  (s) => s as ScenarioConfig["scenario"],
);
const clientCounts = list(clientsArg, [100, 1_000, 10_000], Number);
const writeRates = list(writesArg, [10, 100], Number);
const seconds = Number(secondsArg ?? 15);
const groupsFor = (clients: number) =>
  groupsArg ? Math.min(Number(groupsArg), clients) : clients;

// A free port: a server left over by an interrupted run must not make the next one fail.
const port = await new Promise<number>((resolve, reject) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
  probe.on("error", reject);
});
const url = `postgres://postgres:postgres@localhost:${port}/bench`;
const dir = mkdtempSync(join(tmpdir(), "reactivly-bench-"));
const server = new EmbeddedPostgres({
  databaseDir: dir,
  port,
  user: "postgres",
  password: "postgres",
  persistent: false,
  onLog: () => {},
});
await server.initialise();
await server.start();
await server.createDatabase("bench");

const results: Record<string, unknown>[] = [];
const admin = new pg.Client({ connectionString: url });
try {
  await admin.connect();
  await admin.query(
    "CREATE TABLE items (id serial PRIMARY KEY, owner int NOT NULL, ts bigint NOT NULL)",
  );
  await admin.query("CREATE INDEX items_owner ON items (owner, id DESC)");
  await admin.query(notifyTriggerSql("items"));
  // "keyed" scenario: one channel per owner, notified for each row (created only for that scenario).
  await admin.query(`CREATE FUNCTION items_owner_notify() RETURNS trigger AS $$
  BEGIN
    PERFORM pg_notify('items_' || COALESCE(NEW.owner, OLD.owner), '');
    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql`);

  for (const scenario of scenarios)
    for (const clients of clientCounts)
      for (const writes of writeRates) {
        await admin.query("TRUNCATE items RESTART IDENTITY");
        // A few rows per owner, so that every client's query returns data.
        await admin.query(
          "INSERT INTO items (owner, ts) SELECT g % $1, 0 FROM generate_series(1, $2) g",
          [groupsFor(clients), Math.max(clients * 5, 1000)],
        );
        await admin.query("ANALYZE items");
        await admin.query("DROP TRIGGER IF EXISTS items_owner ON items");
        if (scenario === "keyed")
          await admin.query(
            "CREATE TRIGGER items_owner AFTER INSERT OR UPDATE OR DELETE ON items FOR EACH ROW EXECUTE FUNCTION items_owner_notify()",
          );
        const config: ScenarioConfig = {
          url,
          scenario,
          clients,
          groups: groupsFor(clients),
          writes,
          seconds,
        };
        process.stderr.write(
          `${scenario} × ${clients} clients × ${writes} writes/s… `,
        );
        try {
          const out = execFileSync(
            process.execPath,
            [
              "--expose-gc",
              "--max-old-space-size=4096",
              "--import",
              "tsx",
              "src/scenario.ts",
              JSON.stringify(config),
            ],
            {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              timeout: (seconds + 200) * 1000,
            },
          );
          results.push(
            JSON.parse(out.trim().split("\n").at(-1)!) as Record<
              string,
              unknown
            >,
          );
          process.stderr.write("done\n");
        } catch (err) {
          // Saturation (out of memory, timeout) is a result too.
          const e = err as {
            signal?: string;
            stderr?: string;
            message: string;
          };
          const reason =
            e.signal === "SIGTERM"
              ? "timed out"
              : (e.stderr?.match(/heap out of memory|Error: [^\n]*/)?.[0] ??
                e.message.split("\n")[0]);
          results.push({ scenario, clients, writes, failed: reason });
          process.stderr.write(`failed: ${reason}\n`);
        }
      }
} finally {
  await admin.end().catch(() => {});
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
}

type R = Record<string, any>;
const rows = results.map((r: R) =>
  r.failed
    ? [
        r.scenario,
        r.clients,
        `${r.writes}/s`,
        `**failed: ${r.failed}**`,
        ...Array(13).fill(""),
      ]
    : [
        r.scenario,
        r.groups < r.clients ? `${r.clients} (${r.groups} groups)` : r.clients,
        `${r.writesPerSec}/s`,
        `${r.connectMs} ms`,
        r.queriesPerSec,
        r.queriesPerWrite,
        r.updatesPerSec,
        `${r.servedPercent}%`,
        `${r.latency.p50} / ${r.latency.p95} / ${r.latency.p99} ms`,
        `${r.drainMs} ms`,
        `${r.cpuPercent}%`,
        `${r.eventLoopP99Ms} ms`,
        r.poolMaxWaiting,
        `${r.memoryMB.connectedHeap} / ${r.memoryMB.loadedHeap} MB`,
        `${r.memoryMB.loadedRss} MB`,
        `${r.heapPerClientKB} KB`,
        r.errors,
      ],
);
const header = [
  "scenario",
  "clients",
  "writes",
  "connect",
  "queries/s",
  "queries/write",
  "updates/s",
  "served",
  "latency p50 / p95 / p99",
  "drain",
  "CPU",
  "loop p99",
  "pool wait",
  "heap (connected / loaded)",
  "RSS",
  "heap/client",
  "errors",
];
const table = [header, header.map(() => "---"), ...rows]
  .map((r) => `| ${r.join(" | ")} |`)
  .join("\n");
const machine = `${cpus()[0]?.model.trim()} × ${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.version}, ${process.platform}`;
console.log(`\n${machine}\n\n${table}`);
writeFileSync(
  new URL("../results.json", import.meta.url),
  JSON.stringify({ machine, results }, null, 2) + "\n",
);
// A handle of the stopped server can keep the process alive on Windows.
process.exit(0);
