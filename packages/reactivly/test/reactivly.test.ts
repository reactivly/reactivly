// createReactivly: the defaults of an application, given once.
import { createRouterClient, os } from "@orpc/server";
import { createSignal } from "@solidjs/signals";
import { initTRPC } from "@trpc/server";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createLiveQuery,
  createLiveTask,
  createReactivly,
  live,
  liveStats,
  liveStream,
  type LiveQueryRetry,
  type LiveState,
  type LiveTask,
  type LiveUpdate,
  type ReactivlyOptions,
} from "../src/index.js";
import { settle, until } from "./helpers/time.js";

type Row = { id: number; name: string };
type Sent<S> = S extends AsyncIterable<infer U> ? U : never;

afterEach(() => void vi.restoreAllMocks());

/** Reads a stream until a state that fits. */
async function next<U extends { status: string }>(stream: AsyncIterator<U>, status = "ready"): Promise<U> {
  for (;;) {
    const result = await stream.next();
    if (result.done) throw new Error("ended");
    if (result.value.status === status) return result.value;
  }
}

/** How many times a query that always fails runs before its readers get the error. */
async function runsBeforeError(options: ReactivlyOptions, retry?: boolean | LiveQueryRetry) {
  let runs = 0;
  const query = createReactivly(options).createLiveQuery(
    async (): Promise<number> => {
      runs++;
      throw new Error("down");
    },
    { retry }
  );
  const stream = liveStream(() => query(), { formatError: () => ({ message: "" }) });
  await next(stream, "error");
  const count = runs;
  await stream.return();
  return count;
}

describe("the retry of createReactivly", () => {
  const retry = { minDelay: 1, maxDelay: 2, attempts: 3 };

  it("applies when the query says nothing, or `undefined`", async () => {
    expect(await runsBeforeError({ query: { retry } })).toBe(3);
    expect(await runsBeforeError({})).toBe(1);
  });

  it("an object completes it, field by field", async () => {
    expect(await runsBeforeError({ query: { retry } }, { attempts: 2 })).toBe(2);
    expect(await runsBeforeError({ query: { retry } }, { maxDelay: 1 })).toBe(3);
    expect(await runsBeforeError({ query: { retry } }, { attempts: undefined })).toBe(3);
    expect(await runsBeforeError({ query: { retry } }, { when: () => false })).toBe(1);
    expect(await runsBeforeError({ query: { retry: { ...retry, when: () => false } } }, { when: () => true })).toBe(3);
    // Nothing to complete.
    expect(await runsBeforeError({ query: { retry: true } }, retry)).toBe(3);
    expect(await runsBeforeError({ query: { retry: false } }, retry)).toBe(3);
  });

  it("can come from a class, with its own `when`", async () => {
    class Retry {
      minDelay = 1;
      constructor(readonly final: boolean) {}
      when() {
        return !this.final;
      }
    }
    expect(await runsBeforeError({ query: { retry } }, new Retry(true))).toBe(1);
    expect(await runsBeforeError({ query: { retry } }, new Retry(false))).toBe(3);
    expect(await runsBeforeError({ query: { retry: new Retry(true) } }, { attempts: 3 })).toBe(1);
    expect(await runsBeforeError({ query: { retry: new Retry(false) } }, { attempts: 3 })).toBe(3);
  });

  it("`true` turns it on, `false` off", async () => {
    expect(await runsBeforeError({ query: { retry } }, true)).toBe(3);
    expect(await runsBeforeError({ query: { retry } }, false)).toBe(1);
  });

  it("`true` without a default is that of the library", async () => {
    for (const query of [undefined, { retry: false }]) {
      const before = liveStats().retries;
      let runs = 0;
      const flaky = createReactivly({ query }).createLiveQuery(
        async () => {
          if (++runs === 1) throw new Error("down");
          return runs;
        },
        { retry: true }
      );
      const stream = liveStream(() => flaky());
      expect(await next(stream)).toMatchObject({ value: 2 });
      expect(liveStats().retries).toBe(before + 1);
      await stream.return();
    }
  });
});

describe("onError and formatError of createReactivly", () => {
  const fail = async (): Promise<number> => {
    throw new Error("secret");
  };

  it("onError: the default, replaced by that of the query", async () => {
    const app = vi.fn();
    const own = vi.fn();
    const { createLiveQuery, live } = createReactivly({ query: { onError: app } });
    const run = async (query: () => number) => {
      const stream = live(query)({});
      await next(stream, "error");
      await stream.return();
    };
    await run(createLiveQuery(fail));
    await run(createLiveQuery(fail, { onError: undefined }));
    expect(app).toHaveBeenCalledTimes(2);
    await run(createLiveQuery(fail, { onError: own }));
    expect(own).toHaveBeenCalledTimes(1);
    expect(app).toHaveBeenCalledTimes(2);
  });

  it("formatError: for live and liveStream, replaced by that of the call", async () => {
    const app = vi.fn(() => ({ message: "app" }));
    const { live, liveStream } = createReactivly({ live: { formatError: app } });
    const read = (): number => {
      throw new Error("secret");
    };
    const message = async (stream: AsyncGenerator<LiveState<number>, void, undefined>) => {
      const state = await next(stream, "error");
      await stream.return();
      return state.status === "error" && state.error.message;
    };
    expect(await message(live(read)({}))).toBe("app");
    expect(await message(live(read, { formatError: undefined })({}))).toBe("app");
    expect(await message(liveStream(read))).toBe("app");
    app.mockClear();
    const formatError = () => ({ message: "own" });
    expect(await message(live(read, { formatError })({}))).toBe("own");
    expect(await message(liveStream(read, { formatError }))).toBe("own");
    expect(app).not.toHaveBeenCalled();
  });
});

describe("createReactivly", () => {
  it("two of them do not mix, nor change the functions of the library", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = createReactivly({ live: { formatError: () => ({ message: "a" }) } });
    const b = createReactivly({ live: { formatError: () => ({ message: "b" }) } });
    const messages: unknown[] = [];
    for (const f of [a.live, b.live, createReactivly().live, live]) {
      const stream = f((): number => {
        throw new Error("secret");
      })({});
      messages.push(await next(stream, "error"));
      await stream.return();
    }
    expect(messages).toMatchObject(["a", "b", "Internal error", "Internal error"].map((message) => ({ error: { message } })));
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("the defaults of queries do nothing to tasks, which have theirs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const onQuery = vi.fn();
    const onTask = vi.fn();
    const query = { retry: { minDelay: 1, maxDelay: 1 }, onError: onQuery };
    const fail = async (runs: { count: number }) => {
      runs.count++;
      throw new Error("down");
    };

    const alone = { count: 0 };
    const first = createReactivly({ query }).createLiveTask(() => 1, () => fail(alone));
    await settle(30);
    await first.stop();
    expect(alone.count).toBe(1);
    expect(log).toHaveBeenCalledTimes(1); // the default of the library

    const { createLiveTask } = createReactivly({ query, task: { retry: { minDelay: 1, maxDelay: 1 }, onError: onTask } });
    const retried = { count: 0 };
    const second = createLiveTask(() => 1, () => fail(retried));
    await until(() => retried.count > 2);
    await second.stop();
    expect(onTask).toHaveBeenCalledTimes(retried.count);

    const once = { count: 0 };
    const third = createLiveTask(() => 1, () => fail(once), { retry: false });
    await settle(30);
    await third.stop();
    expect(once.count).toBe(1);
    expect(onQuery).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("a query is shared by its readers, and counted", async () => {
    const { createLiveQuery, live } = createReactivly({ query: { retry: true } });
    const before = liveStats();
    const query = createLiveQuery(async (id: number) => id * 2);
    const all = createLiveQuery(async () => "all");
    const streams = [live(() => query(2))({}), live(() => query(2))({})];
    for (const stream of streams) expect(await next(stream)).toMatchObject({ value: 4 });
    const now = liveStats();
    expect([now.queries - before.queries, now.runs - before.runs, now.subscriptions - before.subscriptions]).toEqual([1, 1, 2]);
    for (const stream of streams) await stream.return();
    const given = live(all)({}); // as it is: the call is not its argument
    expect(await next(given)).toMatchObject({ value: "all" });
    await given.return();
    await until(() => liveStats().queries === before.queries);
  });

  it("keeps the `patch` and the `signal` of a call", async () => {
    const { liveStream } = createReactivly({ live: { formatError: () => ({ message: "" }) } });
    const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
    const ctrl = new AbortController();
    const stream = liveStream(rows, { patch: "id", signal: ctrl.signal });
    await next(stream);
    setRows((list) => list.slice(1));
    expect(await next(stream, "patch")).toMatchObject({ patch: { key: "id", removed: [1] } });
    ctrl.abort();
    expect(await stream.next()).toEqual({ done: true, value: undefined });
  });
});

describe("the options of createReactivly", () => {
  it("the action of a task gets `{ value, signal }`", async () => {
    const [n] = createSignal(1);
    const action = vi.fn();
    const task = createReactivly().createLiveTask(n, action);
    await vi.waitFor(() => expect(action).toHaveBeenCalled());
    expect(action.mock.calls).toEqual([[{ value: 1, signal: expect.any(AbortSignal) }]]);
    await task.stop();
  });

  it("a `signal` and a `patch` can come from a class, as that of a Request", async () => {
    const { liveStream } = createReactivly();
    const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
    const ctrl = new AbortController();
    const stream = liveStream(rows, new Request("http://localhost", { signal: ctrl.signal }) as { signal: AbortSignal });
    await next(stream);
    const end = stream.next();
    ctrl.abort();
    expect(await end).toEqual({ done: true, value: undefined });

    class Options {
      get patch() {
        return "id" as const;
      }
    }
    const patches = liveStream(rows, new Options());
    await next(patches);
    setRows((list) => list.slice(1));
    expect(await next(patches, "patch")).toMatchObject({ patch: { removed: [1] } });
    await patches.return();
  });

  it("are read once: changing them later does nothing", async () => {
    const early = vi.fn();
    const late = vi.fn();
    const retry = { minDelay: 1, attempts: 2 };
    const query = { retry, onError: early };
    const { createLiveQuery, liveStream } = createReactivly({ query });
    retry.attempts = 4;
    query.onError = late;
    const failing = createLiveQuery(async (): Promise<number> => {
      throw new Error("down");
    });
    const stream = liveStream(() => failing(), { formatError: () => ({ message: "" }) });
    await next(stream, "error");
    expect(early).toHaveBeenCalledTimes(2);
    expect(late).not.toHaveBeenCalled();
    await stream.return();
  });

  it("but `retry.when` keeps its object: it sees what changes there", async () => {
    class Policy {
      minDelay = 1;
      #open = true;
      close() {
        this.#open = false;
      }
      when() {
        return this.#open;
      }
    }
    const policy = new Policy();
    const { createLiveQuery, liveStream } = createReactivly({ query: { retry: policy, onError: () => {} } });
    const run = vi.fn(async (): Promise<number> => {
      throw new Error("down");
    });
    const failing = createLiveQuery(run);
    policy.close();
    const stream = liveStream(() => failing(), { formatError: () => ({ message: "" }) });
    await next(stream, "error");
    expect(run).toHaveBeenCalledTimes(1);
    await stream.return();
  });
});

describe("the types of createReactivly", () => {
  const app = createReactivly();
  const [rows] = createSignal<Row[]>([{ id: 1, name: "a" }]);

  it("are those of the functions of the library", () => {
    expectTypeOf(app.live).toEqualTypeOf<typeof live>();
    expectTypeOf(app.liveStream).toEqualTypeOf<typeof liveStream>();
    expectTypeOf(app.createLiveQuery).toEqualTypeOf<typeof createLiveQuery>();
    expectTypeOf(app.createLiveTask).toEqualTypeOf<typeof createLiveTask>();
    const task = () =>
      app.createLiveTask(rows, ({ value, signal }) => {
        expectTypeOf(value).toEqualTypeOf<Row[]>();
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
      });
    expectTypeOf(task).returns.toEqualTypeOf<LiveTask>();
    const query = app.createLiveQuery(async (min: number, name?: string) => [{ min, name }]);
    expectTypeOf(query).parameters.toEqualTypeOf<[min: number, name?: string]>();
    expectTypeOf(query).returns.toEqualTypeOf<{ min: number; name: string | undefined }[]>();
  });

  it("refuse what is not common to an application", () => {
    // @ts-expect-error depends on the value
    createReactivly({ live: { patch: "id" } });
    // @ts-expect-error depends on the call
    createReactivly({ live: { signal: new AbortController().signal } });
    // @ts-expect-error the name of one query
    createReactivly({ query: { name: "posts" } });
    // @ts-expect-error a task has no reader waiting for the error
    createReactivly({ task: { retry: { attempts: 3 } } });
  });

  it("with tRPC", async () => {
    const t = initTRPC.context<{ user: string }>().create();
    const router = t.router({
      user: t.procedure.subscription(app.live(({ ctx }) => ctx.user)),
      input: t.procedure.input((id: unknown) => id as number).subscription(app.live(({ input }) => input)),
      whole: t.procedure.subscription(app.live(rows)),
      patches: t.procedure.subscription(app.live(rows, { patch: "id" })),
      // @ts-expect-error not a property of the rows
      wrong: t.procedure.subscription(app.live(rows, { patch: "nope" })),
    });
    const caller = t.createCallerFactory(router)({ user: "ann" });
    const user = await caller.user();
    const input = await caller.input(2);
    const whole = await caller.whole();
    const patches = await caller.patches();
    expectTypeOf<Sent<typeof user>>().toEqualTypeOf<LiveState<string>>();
    expectTypeOf<Sent<typeof input>>().toEqualTypeOf<LiveState<number>>();
    expectTypeOf<Sent<typeof whole>>().toEqualTypeOf<LiveState<Row[]>>();
    expectTypeOf<Sent<typeof patches>>().toEqualTypeOf<LiveUpdate<Row[]>>();
    for (const [sent, value] of [[user, "ann"], [input, 2], [whole, rows()], [patches, rows()]] as const) {
      const stream = (sent as AsyncIterable<LiveUpdate<unknown>>)[Symbol.asyncIterator]();
      expect(await next(stream)).toMatchObject({ value });
      await stream.return?.();
    }
  });

  it("with oRPC", async () => {
    const base = os.$context<{ user: string }>();
    const client = createRouterClient(
      {
        user: base.handler(app.live(({ context }) => context.user)),
        patches: base.handler(app.live(rows, { patch: "id" })),
      },
      { context: { user: "ann" } }
    );
    const user = await client.user();
    const patches = await client.patches();
    expectTypeOf<Sent<typeof user>>().toEqualTypeOf<LiveState<string>>();
    expectTypeOf<Sent<typeof patches>>().toEqualTypeOf<LiveUpdate<Row[]>>();
    expect(await next(user)).toMatchObject({ value: "ann" });
    await user.return?.();
    await patches.return?.();
  });
});
