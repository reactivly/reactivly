// The write load, in its own process so that it does not count in the server's CPU and memory.
// Inserts `rate` rows per second for `seconds`, each stamped with the time it was sent, on rows
// spread over `owners` owners. Prints the number of rows written.
import pg from "pg";

const [url, rate, seconds, owners] = [
  process.argv[2]!,
  ...process.argv.slice(3, 6).map(Number),
] as [string, number, number, number];

const client = new pg.Client({ connectionString: url });
await client.connect();
process.send?.("start"); // the measure window opens now, not at process start

const start = performance.now();
let written = 0;
// Catch up on the schedule rather than rely on timers (about 15 ms on Windows).
while (performance.now() - start < seconds * 1000) {
  const due = Math.floor(((performance.now() - start) / 1000) * rate);
  while (written < due) {
    await client.query("INSERT INTO items (owner, ts) VALUES ($1, $2)", [
      Math.floor(Math.random() * owners),
      // The machine's monotonic clock, shared by the processes (Date.now() of two processes can
      // differ by tens of ms on Windows).
      Number(process.hrtime.bigint() / 1_000_000n),
    ]);
    written++;
  }
  await new Promise((r) => setTimeout(r, 1));
}

await client.end();
console.log(
  JSON.stringify({ written, seconds: (performance.now() - start) / 1000 }),
);
