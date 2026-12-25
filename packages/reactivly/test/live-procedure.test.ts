// live() as a procedure, called by the real tRPC and oRPC.
import { createRouterClient, os } from "@orpc/server";
import { createSignal } from "@solidjs/signals";
import { initTRPC } from "@trpc/server";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createLiveQuery, live, liveStats, type LiveState, type LiveUpdate } from "../src/index.js";
import { until } from "./helpers/time.js";

type Row = { id: number; name: string };
type Sent<S> = S extends AsyncIterable<infer U> ? U : never;

function setup() {
  const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
  const [min, setMin] = createSignal(0);
  const all = createLiveQuery(async () => rows());
  const from = createLiveQuery(async (id: number) => rows().filter((row) => row.id >= id));
  return { rows, setRows, setMin, all, from, session: { posts: () => rows().filter((row) => row.id > min()) } };
}

/** Reads a stream until a state that fits. */
async function next<U extends { status: string }>(stream: AsyncIterator<U>, status = "ready"): Promise<U> {
  for (;;) {
    const result = await stream.next();
    if (result.done) throw new Error("ended");
    if (result.value.status === status) return result.value;
  }
}

describe("live, as a tRPC procedure", () => {
  function router() {
    const s = setup();
    const t = initTRPC.context<{ user: string | null; session: typeof s.session }>().create();
    const signedIn = t.procedure.use(({ ctx, next }) => next({ ctx: { ...ctx, user: ctx.user ?? "guest" } }));
    const router = t.router({
      signal: t.procedure.subscription(live(s.rows)),
      accessor: t.procedure.subscription(live(({ ctx }) => ctx.session.posts)),
      value: t.procedure.subscription(live(({ ctx }) => ctx.session.posts())),
      patches: t.procedure.subscription(live(({ ctx }) => ctx.session.posts, { patch: "id" })),
      user: signedIn.subscription(live(({ ctx }) => ctx.user)),
      input: t.procedure.input((id: unknown) => id as number).subscription(live(({ input }) => s.from(input))),
      query: t.procedure.subscription(live(s.all)),
      queryAccessor: t.procedure.subscription(live(() => s.all)),
      fails: t.procedure.subscription(
        live((): number => { throw new Error("secret"); }, { formatError: () => ({ message: "hidden" }) })
      ),
      // @ts-expect-error not a property of the rows
      wrongKey: t.procedure.subscription(live(({ ctx }) => ctx.session.posts, { patch: "nope" })),
      // @ts-expect-error the signal is that of the call
      oldForm: t.procedure.subscription(live(s.rows, { signal: new AbortController().signal })),
    });
    return { ...s, caller: t.createCallerFactory(router)({ user: null, session: s.session }) };
  }

  it("sends a signal, a value, an accessor, or a live query without arguments", async () => {
    const { caller, rows } = router();
    for (const name of ["signal", "accessor", "value", "query", "queryAccessor"] as const) {
      const stream = (await caller[name]())[Symbol.asyncIterator]();
      expect(await next(stream), name).toEqual({ status: "ready", value: rows(), refreshing: false });
      await stream.return?.();
    }
  });

  it("runs the read again at each change, also of the session", async () => {
    const { caller, setMin, setRows } = router();
    const stream = (await caller.accessor())[Symbol.asyncIterator]();
    await next(stream);
    setMin(1);
    expect(await next(stream)).toMatchObject({ value: [{ id: 2, name: "b" }] });
    setRows((list) => [...list, { id: 3, name: "c" }]);
    expect(await next(stream)).toMatchObject({ value: [{ id: 2 }, { id: 3 }] });
    await stream.return?.();
  });

  it("gets the input, and the context of the middlewares", async () => {
    const { caller } = router();
    const input = await caller.input(2);
    expectTypeOf<Sent<typeof input>>().toEqualTypeOf<LiveState<Row[]>>();
    expect(await next(input[Symbol.asyncIterator]())).toMatchObject({ value: [{ id: 2 }] });
    const user = await caller.user();
    expectTypeOf<Sent<typeof user>>().toEqualTypeOf<LiveState<string>>();
    expect(await next(user[Symbol.asyncIterator]())).toMatchObject({ value: "guest" });
  });

  it("sends patches with a key, and formats errors", async () => {
    const { caller, setRows } = router();
    const patches = await caller.patches();
    expectTypeOf<Sent<typeof patches>>().toEqualTypeOf<LiveUpdate<Row[]>>();
    const stream = patches[Symbol.asyncIterator]();
    await next(stream);
    setRows((list) => list.slice(1));
    expect(await next(stream, "patch")).toMatchObject({ patch: { key: "id", removed: [1] } });
    await stream.return?.();
    const fails = (await caller.fails())[Symbol.asyncIterator]();
    expect(await next(fails, "error")).toEqual({ status: "error", error: { message: "hidden" } });
    await fails.return?.();
  });
});

describe("live, as an oRPC procedure", () => {
  it("gets the context and the input, sends patches, and stops with the signal", async () => {
    const s = setup();
    const base = os.$context<{ session: typeof s.session }>();
    const client = createRouterClient(
      {
        posts: base.handler(live(({ context }) => context.session.posts, { patch: "id" })),
      },
      { context: { session: s.session } }
    );
    const before = liveStats().subscriptions;
    const ctrl = new AbortController();
    const stream = await client.posts(undefined, { signal: ctrl.signal });
    expectTypeOf<Sent<typeof stream>>().toEqualTypeOf<LiveUpdate<Row[]>>();
    await next(stream);
    s.setRows((list) => list.slice(1));
    await next(stream, "patch");
    expect(liveStats().subscriptions).toBe(before + 1);
    const pending = stream.next().catch(() => {});
    ctrl.abort();
    await pending;
    await until(() => liveStats().subscriptions === before);
  });
});

it("one procedure, called many times: each call is its own subscription", async () => {
  const [count, setCount] = createSignal(0);
  const procedure = live(count);
  const one = new AbortController();
  const a = procedure({ signal: one.signal });
  const b = procedure({});
  await next(a);
  await next(b);
  one.abort();
  expect(await a.next()).toEqual({ done: true, value: undefined });
  setCount(1);
  expect(await next(b)).toMatchObject({ value: 1 });
  await b.return();
});
