// The types of `client.source()`, with the clients of tRPC and oRPC.
import { os, type RouterClient, type Schema } from "@orpc/server";
import type { TRPCClient } from "@trpc/client";
import { initTRPC } from "@trpc/server";
import { expect, expectTypeOf, it } from "vitest";
import { live } from "../src/index.js";
import { createLiveClient, type LiveClientSource, type LiveClientState } from "../src/client/index.js";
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
});
const or = {
  all: os.handler(live(rows, { patch: "id" })),
  by: os.input({ "~standard": null! } as Schema<string, string>).handler(live(({ input }) => input.length)),
  bad: os.handler(async function* () {
    yield 1;
  }),
  q: os.handler(() => 1),
};
declare const c: { a: TRPCClient<typeof tr>; o: RouterClient<typeof or> };
const f = createLiveClient({ connect: () => c });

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

it("infers the input and the value of a procedure, and refuses the others", () => expect([Types, tr, or]).toHaveLength(3));
