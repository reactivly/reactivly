// The types of `client.source()`, with the clients of tRPC and oRPC.
import { os, type RouterClient, type Schema } from "@orpc/server";
import type { TRPCClient } from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { expect, expectTypeOf, it } from "vitest";
import { live } from "../src/index.js";
import { createLiveClient, createLiveStore, type LiveClientSource, type LiveClientState } from "../src/client/index.js";
import { useLive } from "../src/react/index.js";

type Row = { id: number; at: string };
const t = initTRPC.create();
const rows = (): Row[] => [];
const text = (x: unknown) => x as string;
const tr = t.router({
  all: t.procedure.subscription(live(rows, { patch: "id" })),
  n: t.procedure.subscription(live(() => 1)),
  by: t.procedure.input(text).subscription(live(({ input }) => ({ input, rows: rows() }), { patch: { rows: "id" } })),
  obj: t.procedure
    .input((x: unknown) => x as { kind: "a" | "b"; ids: number[]; more?: string })
    .subscription(live(() => 1)),
  opt: t.procedure.input((x: unknown) => x as string | undefined).subscription(live(() => 1)),
  bad: t.procedure.subscription(async function* () {
    yield 1;
  }),
  q: t.procedure.query(() => 1),
  sub: t.router({ n: t.procedure.subscription(live(() => 1)) }),
});
const or = {
  all: os.handler(live(rows, { patch: "id" })),
  by: os.input({ "~standard": null! } as Schema<string, string>).handler(live(({ input }) => input.length)),
  bad: os.handler(async function* () {
    yield 1;
  }),
  q: os.handler(() => 1),
  sub: { n: os.handler(live(() => 1)) },
};
declare const c: { a: TRPCClient<typeof tr>; o: RouterClient<typeof or> };
const f = createLiveClient({ connect: () => c });

const lt = f.sources(({ a }) => a);
const lo = f.sources(({ o }) => o);

// Checked by the compiler, never called.
function Sources() {
  expectTypeOf(useLive(lt.all.subscribe)).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(lt.by.subscribe, { input: "x" })).toEqualTypeOf<LiveClientState<{ input: string; rows: Row[] }>>();
  expectTypeOf(useLive(lt.by.subscribe, { input: "x", enabled: false, keepPrevious: true })).toEqualTypeOf<
    LiveClientState<{ input: string; rows: Row[] }>
  >();
  expectTypeOf(useLive(lt.sub.n.subscribe)).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(useLive(lo.all)).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(lo.by, { input: "x" })).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(useLive(lo.sub.n)).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(createLiveStore(lo.by, { input: "x" }).get()).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(createLiveStore(lt.all.subscribe).get()).toEqualTypeOf<LiveClientState<Row[]>>();
  const maybe = "x" as string | undefined;
  useLive(lt.obj.subscribe, { input: { kind: "a", ids: [1] } });
  useLive(lt.opt.subscribe);
  useLive(lt.opt.subscribe, { keepPrevious: true });
  useLive(lt.opt.subscribe, { input: "x" });
  useLive(lt.opt.subscribe, { input: maybe });
  // @ts-expect-error another kind
  useLive(lt.obj.subscribe, { input: { kind: "c", ids: [1] } });
  // @ts-expect-error not an input of it
  useLive(lt.obj.subscribe, { input: { kind: "a", ids: [1], mor: "" } });
  // @ts-expect-error input missing
  useLive(lt.by.subscribe);
  // @ts-expect-error input missing
  useLive(lo.by, { keepPrevious: true });
  // @ts-expect-error input missing
  createLiveStore(lo.by);
  // @ts-expect-error it may be missing
  useLive(lo.by, { input: maybe });
  // @ts-expect-error wrong input
  useLive(lo.by, { input: 1 });
  // @ts-expect-error it takes none
  useLive(lt.all.subscribe, { input: 1 });
  // @ts-expect-error a client has its own `retry`
  useLive(lo.all, { retry: {} });
  // @ts-expect-error not to be called
  lo.all();
  // @ts-expect-error a router
  useLive(lo.sub);
  // @ts-expect-error not live
  void lt.bad;
  // @ts-expect-error not live
  void lo.bad;
  // @ts-expect-error a query
  void lt.q;
  // @ts-expect-error a query
  void lo.q;

  // A part of the value.
  expectTypeOf(useLive(lt.all.subscribe, { select: (rows) => rows.length })).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(useLive(lt.all.subscribe, { keepPrevious: true })).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(lt.by.subscribe, { input: "x", select: (value) => value.input })).toEqualTypeOf<LiveClientState<string>>();
  // @ts-expect-error not a property of the value
  useLive(lt.all.subscribe, { select: (rows) => rows.nope });

  // Read whatever the status, narrowed by it.
  const state = useLive(lt.all.subscribe);
  expectTypeOf(state.value).toEqualTypeOf<Row[] | undefined>();
  expectTypeOf(state.error?.message).toEqualTypeOf<string | undefined>();
  const { status, value } = state;
  if (status === "ready") expectTypeOf(value).toEqualTypeOf<Row[]>();
  expectTypeOf(state.status).toEqualTypeOf<"loading" | "ready" | "error" | "lost">();
}

// Checked by the compiler, never called.
function Types() {
  expectTypeOf(f.source("a", ({ a }) => a.all.subscribe)).toEqualTypeOf<LiveClientSource<Row[]>>();
  expectTypeOf(useLive(f.source("a", ({ a }) => a.n.subscribe))).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(useLive(f.source("a", ({ a }) => a.by.subscribe, "x"))).toEqualTypeOf<LiveClientState<{ input: string; rows: Row[] }>>();
  expectTypeOf(useLive({ ...f.source("a", ({ a }) => a.by.subscribe, "x"), enabled: false })).toEqualTypeOf<LiveClientState<{ input: string; rows: Row[] }>>();
  expectTypeOf(useLive(f.source("a", ({ o }) => o.all))).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(f.source("a", ({ o }) => o.by, "x"))).toEqualTypeOf<LiveClientState<number>>();
  f.source("a", ({ a }) => a.obj.subscribe, { kind: "a", ids: [1] });
  f.source("a", ({ a }) => a.opt.subscribe);
  f.source("a", ({ a }) => a.opt.subscribe, "x");
  const input = { kind: "a" as const, ids: [1] };
  f.source("a", ({ a }) => a.obj.subscribe, input);
  // @ts-expect-error another kind
  f.source("a", ({ a }) => a.obj.subscribe, { kind: "c", ids: [1] });
  // @ts-expect-error not an input of it
  f.source("a", ({ a }) => a.obj.subscribe, { kind: "a", ids: [1], mor: "" });
  // @ts-expect-error input missing
  f.source("a", ({ a }) => a.by.subscribe);
  // @ts-expect-error wrong input
  f.source("a", ({ a }) => a.by.subscribe, 1);
  // @ts-expect-error wrong input
  f.source("a", ({ o }) => o.by, 1);
  // @ts-expect-error missing input
  f.source("a", ({ o }) => o.by);
  // @ts-expect-error not live
  f.source("a", ({ a }) => a.bad.subscribe);
  // @ts-expect-error not live
  f.source("a", ({ o }) => o.bad);
  // @ts-expect-error a query
  f.source("a", ({ a }) => a.q.query);
  // @ts-expect-error a query
  f.source("a", ({ o }) => o.q);
  // @ts-expect-error subscribe forgotten
  f.source("a", ({ a }) => a.all);
  // @ts-expect-error the client has its own retry
  useLive(f.source("a", ({ a }) => a.n.subscribe), { retry: {} });
}

it("infers the input and the value of a procedure, and refuses the others", () => expect([Types, Sources, tr, or]).toHaveLength(4));
