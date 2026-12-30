import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemo, createRoot, createSignal } from "@solidjs/signals";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { enableDevtools, type Devtools, type DevtoolsOptions, type QueryRunEvent } from "../src/devtools/index.js";
import { watchFile } from "../src/fs/index.js";
import { createLiveQuery, createReactivly } from "../src/index.js";
import { createPgListener, notifyTriggerSql } from "../src/pg/index.js";
import { createTestSource, watchLive } from "../src/testing/index.js";
import { startPostgres } from "./helpers/postgres.js";
import { settle, tick, until } from "./helpers/time.js";

let devtools: Devtools | undefined;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  devtools?.stop();
  devtools = undefined;
  vi.restoreAllMocks();
});

function enable(options?: DevtoolsOptions) {
  const events: QueryRunEvent[] = [];
  devtools = enableDevtools({ log: (event) => events.push(event), ...options });
  return { events, why: () => events.map((e) => `${e.query} ${e.run} <- ${e.causes.join(", ")}`) };
}
function follow<T>(read: () => T) {
  const watched = watchLive(read, { timeout: 4000 });
  cleanups.push(() => watched.stop());
  return watched;
}

describe("enableDevtools", () => {
  it("tells why each query ran", async () => {
    const { why, events } = enable();
    const source = createTestSource();
    const [filter, setFilter] = createSignal("a");
    let result = 0;
    const inbox = createLiveQuery(
      async (user: string) => {
        source.table("messages", { by: "owner_id", value: user })();
        source.table("users")();
        filter();
        await tick(5);
        source.table("late")(); // after the await: not tracked, so not listed
        return `${user} ${++result}`; // a new value each time: readers get it
      },
      { name: "inbox" }
    );
    const alice = follow(() => inbox("alice"));
    const bob = follow(() => inbox("bob"));
    await Promise.all([alice.next(), bob.next()]);
    source.change("messages", { by: "owner_id", value: "alice" });
    await alice.next();
    source.change("users");
    await Promise.all([alice.next(), bob.next()]);
    setFilter("b");
    await Promise.all([alice.next(), bob.next()]);
    expect(why().sort()).toEqual([
      'inbox("alice") 1 <- first read',
      'inbox("alice") 2 <- messages[owner_id=alice]',
      'inbox("alice") 3 <- users',
      'inbox("alice") 4 <- signal',
      'inbox("bob") 1 <- first read',
      'inbox("bob") 2 <- users',
      'inbox("bob") 3 <- signal',
    ]);
    expect(events[0]!.duration).toBeGreaterThan(1);
    expect(devtools!.inspect().map(({ name, status, runs, errors, sources }) => ({ name, status, runs, errors, sources }))).toEqual([
      {
        name: 'inbox("alice")',
        status: "ready",
        runs: 4,
        errors: 0,
        sources: [{ name: "messages[owner_id=alice]", changes: 1 }, { name: "users", changes: 1 }],
      },
      {
        name: 'inbox("bob")',
        status: "ready",
        runs: 3,
        errors: 0,
        sources: [{ name: "messages[owner_id=bob]", changes: 0 }, { name: "users", changes: 1 }],
      },
    ]);
    await alice.stop();
    await settle();
    expect(devtools!.inspect().map((q) => q.name)).toEqual(['inbox("bob")']);
  });

  it("a change during a run is the cause of the next one", async () => {
    const { why } = enable();
    const source = createTestSource();
    const slow = createLiveQuery(async () => (source.table("items")(), await tick(40), 1), { name: "slow" });
    follow(() => slow());
    await tick(5);
    source.change("items");
    await until(() => why().length === 2);
    expect(why()[1]).toBe("slow() 2 <- items");
  });

  it("a query read by another one is one of its sources", async () => {
    const { why } = enable();
    const source = createTestSource();
    let result = 0;
    const inner = createLiveQuery(async () => (source.table("items")(), ++result), { name: "inner" });
    const outer = createLiveQuery(() => inner(), { name: "outer" });
    const watched = follow(() => outer());
    await watched.next();
    await settle();
    const before = why().length;
    source.change("items");
    await until(() => why().length >= before + 2);
    expect(why().slice(before)).toEqual([
      expect.stringMatching(/^inner\(\) \d+ <- items$/),
      expect.stringMatching(/^outer\(\) \d+ <- inner\(\)$/),
    ]);
    expect(devtools!.inspect().find((q) => q.name === "outer()")!.sources.map((s) => s.name)).toEqual(["inner()"]);
  });

  it("reports errors, retries, and a source that fails then comes back", async () => {
    const { why, events } = enable();
    const source = createTestSource();
    let runs = 0;
    const flaky = createLiveQuery(
      async () => {
        source.table("items")();
        if (++runs === 1) throw new Error("down");
        return runs;
      },
      { name: "flaky", retry: { minDelay: 5 } }
    );
    await follow(() => flaky()).next();
    expect(why()).toEqual(["flaky() 1 <- first read", "flaky() 2 <- retry"]);
    expect(events[0]!.error).toEqual(new Error("down"));
    expect(events[1]).not.toHaveProperty("error");
    source.fail(new Error("lost"));
    await until(() => why().includes("flaky() 3 <- items (failed)"));
    source.recover();
    await until(() => why().at(-1)!.endsWith("<- items (reconnected)"));
    expect(devtools!.inspect()[0]!.sources).toEqual([{ name: "items", changes: 0 }]);
  });

  it("names a file by its path", async () => {
    const { why } = enable();
    const dir = await mkdtemp(join(tmpdir(), "reactivly-devtools-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "a.txt");
    await writeFile(path, "a");
    const file = watchFile(path);
    const config = createLiveQuery(async () => file(), { name: "config" });
    const watched = follow(() => config());
    await watched.nextState((s) => s.status === "ready" && s.value === "a");
    expect(why()).toEqual([expect.stringMatching(/^config\(\) 2 <- .*a\.txt \(loaded\)$/)]);
    await appendFile(path, "b");
    await watched.nextState((s) => s.status === "ready" && s.value === "ab");
    expect(why().at(-1)).toMatch(/<- .*a\.txt$/);
  });

  it("tells a query that waits for the first value of a source", async () => {
    const { why } = enable();
    let give!: (value: string) => void;
    const slow = createRoot(() => createMemo(() => new Promise<string>((resolve) => (give = resolve))));
    const query = createLiveQuery(async () => slow(), { name: "query" });
    const watched = follow(() => query());
    await settle(10);
    expect(devtools!.inspect()[0]).toMatchObject({ status: "waiting", errors: 0 });
    expect(why()).toEqual([]);
    give("here");
    expect(await watched.next()).toBe("here");
    expect(devtools!.inspect()[0]!.status).toBe("ready");
  });

  it("names a query by its function, and cuts long arguments", async () => {
    const { events } = enable();
    async function ranking(filter: { ids: string[]; big: bigint }) {
      return filter.ids.length;
    }
    const query = createLiveQuery(ranking);
    await follow(() => query({ ids: Array(50).fill("abc"), big: 1n })).next();
    expect(events[0]!.query).toMatch(/^ranking\(\{"ids":\["abc",.{60,70}…\)$/);
  });

  it("keeps the name of a query of createReactivly", async () => {
    const { events } = enable();
    const app = createReactivly({ query: { retry: true } });
    const query = app.createLiveQuery(async () => 1, { name: "items" });
    await follow(() => query()).next();
    expect(events[0]!.query).toBe("items()");
  });

  it("a run that ends after stop() is not told", async () => {
    const { events } = enable();
    let end!: (value: number) => void;
    const query = createLiveQuery(() => new Promise<number>((resolve) => (end = resolve)));
    const watched = follow(() => query());
    await settle();
    devtools!.stop();
    end(1);
    expect(await watched.next()).toBe(1);
    expect(events).toEqual([]);
  });

  it("prints one line per run by default, nothing once stopped, and is enabled once", async () => {
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    enable({ log: undefined });
    expect(() => enableDevtools()).toThrow(/already enabled/);
    const source = createTestSource();
    const items = createLiveQuery(async () => (source.table("items")(), 1), { name: "items" });
    const watched = follow(() => items());
    await watched.next();
    expect(print.mock.calls).toEqual([[expect.stringMatching(/^\[reactivly\] items\(\) {2}run 1, \d+ ms {2}<- first read$/)]]);
    devtools!.stop();
    source.change("items");
    await watched.next().catch(() => {});
    expect(print).toHaveBeenCalledTimes(1);
    enable({ log: false }); // again
  });

  it("a failing log changes nothing for the readers", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    enable({ log: () => { throw new Error("log"); } });
    const query = createLiveQuery(async () => 1);
    expect(await follow(() => query()).next()).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("enableDevtools, with PostgreSQL", () => {
  let server: Awaited<ReturnType<typeof startPostgres>>;
  beforeAll(async () => {
    server = await startPostgres();
    await server.db.query("CREATE TABLE messages (id serial, owner_id text); CREATE TABLE forgotten (id serial)");
    await server.db.query(notifyTriggerSql("messages"));
  }, 30_000);
  afterAll(() => server.stop());

  it("names tables and targeted rows, and tells a table without its triggers", async () => {
    const { why } = enable();
    const listener = createPgListener({ connectionString: server.connectionString });
    cleanups.push(() => listener.close());
    const count = (table: string) => server.db.query(`SELECT count(*)::int AS n FROM ${table}`).then((r) => r.rows[0].n as number);
    const inbox = createLiveQuery(
      async (user: string) => (listener.table("messages", { by: "owner_id", value: user })(), count("messages")),
      { name: "inbox" }
    );
    const all = createLiveQuery(async () => (listener.table("messages")(), count("messages")), { name: "all" });
    const forgotten = createLiveQuery(async () => (listener.table("forgotten")(), count("forgotten")), { name: "forgotten" });
    follow(() => inbox("alice"));
    follow(() => inbox("bob"));
    follow(() => all());
    cleanups.push(watchLive(() => forgotten(), { timeout: 4000 }).stop);
    // LISTEN is on for each of them: they run once more, for what was missed before.
    for (const name of ['inbox("alice")', 'inbox("bob")', "all()"])
      await until(() => why().some((w) => w.startsWith(name) && w.includes("now observed")), name);
    await until(() => why().some((w) => /^forgotten.*<- forgotten \(failed\)$/.test(w)), "forgotten");
    await settle(50);
    const before = why().length;
    await server.db.query("INSERT INTO forgotten DEFAULT VALUES");
    await server.db.query("INSERT INTO messages (owner_id) VALUES ('alice')");
    await until(() => why().length >= before + 2);
    await settle(50);
    expect(why().slice(before).map((w) => w.replace(/ \d+ /, " ")).sort()).toEqual([
      "all() <- messages",
      'inbox("alice") <- messages[owner_id=alice]',
    ]);
    const sources = devtools!.inspect().flatMap((q) => q.sources);
    expect(sources).toContainEqual({ name: "messages[owner_id=alice]", changes: 1 });
    expect(sources).toContainEqual({ name: "messages[owner_id=bob]", changes: 0 });
    expect(sources).toContainEqual({ name: "forgotten", changes: 0 });
  }, 15_000);
});
