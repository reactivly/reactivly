import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemo, createRoot, createSignal } from "@solidjs/signals";
import { pgSchema, text } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { enableDevtools, type Devtools, type DevtoolsOptions, type RunEvent } from "../src/devtools/index.js";
import type { RunHook } from "../src/core/devtools.js";
import { watchFile } from "../src/fs/index.js";
import { createLiveQuery, createLiveTask, createReactivly, type LiveTask } from "../src/index.js";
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
  const events: RunEvent[] = [];
  devtools = enableDevtools({ log: (event) => events.push(event), ...options });
  return { events, why: () => events.map((e) => `${e.name} ${e.run} <- ${e.causes.join(", ")}`) };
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
    expect(events[0]!.name).toMatch(/^ranking\(\{"ids":\["abc",.{60,70}…\)$/);
  });

  it("names what has no name by its file and line", async () => {
    const { events } = enable({});
    const line = Number(/devtools\.test\.ts:(\d+):/.exec(new Error().stack!)![1]);
    const query = createLiveQuery(async (id: number) => id);
    const ofApp = createReactivly().createLiveQuery(async () => 1);
    const tasks = [createLiveTask(() => 1, () => {}), createReactivly().createLiveTask(() => 1, () => {})];
    for (const task of tasks) cleanups.push(() => task.stop());
    await follow(() => query(7)).next();
    await follow(() => ofApp()).next();
    await settle();
    expect(events.map((e) => e.name).sort()).toEqual([
      `devtools.test.ts:${line + 1}(7)`,
      `devtools.test.ts:${line + 2}()`,
      `devtools.test.ts:${line + 3}`,
      `devtools.test.ts:${line + 3}`,
    ]);
  });

  it.each([
    ["a Windows path with spaces", "    at C:\\my app (1)\\src\\queries.ts:12:5", "queries.ts:12()"],
    ["a URL, with the query of a dev server", "    at async load (file:///app/(home)/queries.ts?t=17:12:5)", "queries.ts:12()"],
    ["a bundle, where all is in one folder", "    at main (file:///lib/core/server.js:12:5)", "query()"],
    ["no stack", undefined, "query()"],
  ])("reads a place from %s", async (_, frame, name) => {
    enable();
    const error = new Error();
    error.stack = frame && `Error\n    at createLiveQuery (file:///lib/core/query.js:1:1)\n    at Object.createLiveQuery (file:///lib/core/reactivly.js:1:1)\n${frame}`;
    const hook = (globalThis as Record<symbol, unknown>)[Symbol.for("@reactivly/core/devtools")] as RunHook;
    hook.run({ kind: "query", name: error, args: [] });
    expect(devtools!.inspect()[0]!.name).toBe(name);
  });

  it("a source no longer read is not a cause of the next runs", async () => {
    const { why } = enable();
    const source = createTestSource();
    follow(() => source.table("after")()); // observed by another reader
    let which = "before";
    const query = createLiveQuery(
      async () => {
        source.table(which)();
        if (which === "after") source.change("before"); // during the run that stops reading it
      },
      { name: "query" }
    );
    follow(() => query());
    await until(() => why().length === 1);
    which = "after";
    source.change("before");
    await until(() => why().length === 2);
    await settle(20);
    source.change("after");
    await until(() => why().length === 3);
    expect(why().slice(1)).toEqual(["query() 2 <- before", "query() 3 <- after"]);
  });

  it("a query read again with the same content is not a cause", async () => {
    const { why } = enable();
    const source = createTestSource();
    const inner = createLiveQuery(async () => (source.table("items")(), [1]), { name: "inner" });
    const outer = createLiveQuery(async () => (source.table("other")(), inner()), { name: "outer" });
    await follow(() => outer()).next();
    await settle();
    expect(why()).toContainEqual(expect.stringMatching(/^outer.* <- inner\(\) \(loaded\)$/));
    source.change("items");
    await until(() => why().at(-1) === "inner() 2 <- items");
    source.change("other");
    await until(() => why().at(-1)!.startsWith("outer"));
    expect(why().at(-1)).toMatch(/^outer\(\) \d <- other$/);
  });

  it("keeps the name of a query of createReactivly", async () => {
    const { events } = enable();
    const app = createReactivly({ query: { retry: true } });
    const query = app.createLiveQuery(async () => 1, { name: "items" });
    await follow(() => query()).next();
    expect(events[0]!.name).toBe("items()");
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

  it("a log or a listener that rejects does not stop the process", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    enable({ log: () => Promise.reject(new Error("log")) });
    devtools!.onChange(() => Promise.reject(new Error("listener")));
    const query = createLiveQuery(async () => 1);
    expect(await follow(() => query()).next()).toBe(1);
    await settle(10); // an unhandled rejection fails the tests
    expect(error.mock.calls.map(([e]) => (e as Error).message)).toEqual(expect.arrayContaining(["log", "listener"]));
  });

  it.each([
    ["returns the frames", (_: Error, frames: unknown) => frames],
    ["fails", () => { throw new Error("prepareStackTrace"); }],
  ])("an Error.prepareStackTrace that %s changes nothing for the readers", async (_, prepare) => {
    const { events } = enable();
    const query = createLiveQuery(async () => 1);
    const previous = Error.prepareStackTrace;
    Error.prepareStackTrace = prepare;
    let read;
    try {
      read = follow(() => query()).next();
    } finally {
      Error.prepareStackTrace = previous;
    }
    expect(await read).toBe(1);
    expect(events[0]!.name).toBe("query()");
  });

  it("names a table of a schema, as PostgreSQL does", async () => {
    enable();
    const source = createTestSource();
    const messages = pgSchema("chat").table("messages", { owner: text() });
    const query = createLiveQuery(async () => void [source.table(messages)(), source.table(messages, { by: messages.owner, value: "a" })()]);
    await follow(() => query()).next();
    expect(devtools!.inspect()[0]!.sources.map((s) => s.name)).toEqual(["chat.messages", "chat.messages[owner=a]"]);
  });

  it("a failing log changes nothing for the readers", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    enable({ log: () => { throw new Error("log"); } });
    const query = createLiveQuery(async () => 1);
    expect(await follow(() => query()).next()).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("the tasks", () => {
  const add = (task: LiveTask) => (cleanups.push(() => task.stop()), task);

  it("tells why each run took place", async () => {
    const { why, events } = enable();
    const source = createTestSource();
    const [n, setN] = createSignal(0);
    const steps: (() => unknown)[] = [
      () => {},
      () => { throw new Error("down"); }, // jobs
      () => ({ again: 1 }), // retry
      () => {}, // again
    ];
    const task = add(
      createLiveTask(
        () => (n(), source.table("jobs")()),
        async () => {
          source.table("read by the action")(); // not followed
          return steps.shift()?.();
        },
        { name: "outbox", retry: { minDelay: 5 }, onError: () => {} }
      )
    );
    await until(() => why().length === 1);
    source.change("jobs");
    await until(() => why().length === 4);
    setN(1);
    await until(() => why().length === 5);
    source.fail(new Error("lost"));
    await settle();
    source.recover();
    await until(() => why().length === 6);
    expect(why()).toEqual([
      "outbox 1 <- first run",
      "outbox 2 <- jobs",
      "outbox 3 <- retry",
      "outbox 4 <- again",
      "outbox 5 <- signal",
      "outbox 6 <- jobs (reconnected)",
    ]);
    expect(events.map((e) => e.error)).toEqual([undefined, new Error("down"), undefined, undefined, undefined, undefined]);
    expect(devtools!.inspect()).toEqual([
      { kind: "task", name: "outbox", status: "ready", runs: 6, errors: 1, duration: expect.any(Number), sources: [{ name: "jobs", changes: 1 }] },
    ]);
    await task.stop();
    await settle();
    expect(devtools!.inspect()).toEqual([]);
  });

  it("a source that changed is the cause, even if it is not read any more", async () => {
    const { why } = enable();
    const source = createTestSource();
    const [which, setWhich] = createSignal("before");
    add(createLiveTask(() => source.table(which())(), () => {}, { name: "task" }));
    await until(() => why().length === 1);
    setWhich("after");
    source.change("before");
    await until(() => why().length === 2);
    source.change("after");
    await until(() => why().length === 3);
    expect(why().slice(1)).toEqual(["task 2 <- before", "task 3 <- after"]);
    expect(devtools!.inspect()[0]!.sources).toEqual([{ name: "after", changes: 1 }]);
  });

  it("a change before the next attempt is the cause, not the retry", async () => {
    const { why } = enable();
    const source = createTestSource();
    let runs = 0;
    const action = () => {
      if (++runs === 1) throw new Error("down");
    };
    add(createLiveTask(source.table("jobs"), action, { retry: { minDelay: 60_000 }, onError: () => {} }));
    await until(() => why().length === 1);
    source.change("jobs");
    await until(() => why().length === 2);
    expect(why()[1]).toBe("action 2 <- jobs");
  });

  it("shows one that waits, one that runs until its end, and one interrupted without an error", async () => {
    const { events } = enable();
    const waiting = createRoot(() => createMemo(() => new Promise<number>(() => {})));
    add(createLiveTask(waiting, () => {}, { name: "waits" }));
    let end!: () => void;
    const task = createLiveTask(
      () => 1,
      ({ signal }) => new Promise<void>((resolve) => (end = resolve)).then(() => signal.throwIfAborted()),
      { name: "runs" }
    );
    await settle();
    const status = () => devtools!.inspect().map((t) => `${t.name}: ${t.status}`);
    expect(status()).toEqual(["waits: waiting", "runs: running"]);
    const stopped = task.stop();
    await settle();
    expect(status()).toHaveLength(2);
    end();
    await stopped;
    await settle();
    expect(status()).toEqual(["waits: waiting"]);
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty("error");
  });

  it("a live query is one of its sources", async () => {
    const { why } = enable();
    const source = createTestSource();
    let result = 0;
    const due = createLiveQuery(async () => (source.table("jobs")(), ++result), { name: "due" });
    add(createLiveTask(() => due(), () => {}, { name: "send" }));
    await until(() => why().includes("send 1 <- first run"));
    source.change("jobs");
    await until(() => why().includes("send 2 <- due()"));
    expect(devtools!.inspect().find((t) => t.name === "send")!.sources).toEqual([{ name: "due()", changes: 1 }]);
  });
});

describe("onChange()", () => {
  it("tells a run, a change of a source and a query released, grouped; not after it is stopped", async () => {
    enable({ log: false });
    const source = createTestSource();
    const query = createLiveQuery(async () => (source.table("items")(), 1), { name: "items" });
    const seen: string[] = [];
    const off = devtools!.onChange(() => seen.push(devtools!.inspect().map((q) => `${q.runs} ${q.sources[0]?.changes}`).join()));
    const watched = follow(() => query());
    await watched.next();
    await settle(10);
    expect(seen.at(-1)).toBe("1 0");
    seen.length = 0;
    for (let i = 0; i < 50; i++) source.change("items");
    await until(() => seen.at(-1)?.endsWith(" 50") === true);
    expect(seen.length).toBeLessThan(10);
    await watched.stop();
    await until(() => seen.at(-1) === ""); // released
    const { length } = seen;
    off();
    const again = follow(() => query());
    await again.next();
    await settle(10);
    expect(seen).toHaveLength(length);
  });

  it("says nothing when nothing happens, nor once the devtools are stopped", async () => {
    enable({ log: false });
    const source = createTestSource();
    const query = createLiveQuery(async () => (source.table("items")(), 1));
    const listener = vi.fn();
    devtools!.onChange(listener);
    await settle(10);
    expect(listener).not.toHaveBeenCalled();
    await follow(() => query()).next();
    await settle(10);
    listener.mockClear();
    source.change("items");
    devtools!.stop(); // the call is waiting
    await settle(10);
    expect(listener).not.toHaveBeenCalled();
  });

  it("a listener that fails changes nothing for the others", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    enable({ log: false });
    const listener = vi.fn();
    devtools!.onChange(() => { throw new Error("listener"); });
    devtools!.onChange(listener);
    const query = createLiveQuery(async () => 1);
    expect(await follow(() => query()).next()).toBe(1);
    await settle();
    expect(listener).toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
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
    const structured = createLiveQuery(
      async (value: string) => (listener.table("messages", { by: "owner_id", value })(), count("messages")),
      { name: "structured" }
    );
    await Promise.all([follow(() => structured("[1]")).next(), follow(() => structured("[2]")).next()]);
    const sources = devtools!.inspect().flatMap((q) => q.sources);
    expect(sources.filter((s) => s.name === "messages[*]")).toHaveLength(2); // they run together
    expect(sources).toContainEqual({ name: "messages[owner_id=alice]", changes: 1 });
    expect(sources).toContainEqual({ name: "messages[owner_id=bob]", changes: 0 });
    expect(sources).toContainEqual({ name: "forgotten", changes: 0 });
  }, 15_000);
});
