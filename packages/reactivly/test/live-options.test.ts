// `liveOptions`, with the real utils of oRPC.
import { createRouterClient, os, type Schema } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { createSignal, flush } from "@solidjs/signals";
import { expect, expectTypeOf, it } from "vitest";
import { createLiveStore, liveOptions, type LiveClientState } from "../src/client/index.js";
import { live } from "../src/index.js";
import { liveOptions as fromReact, useLive } from "../src/react/index.js";
import { until } from "./helpers/time.js";

type Row = { id: number; name: string };
/** A schema that accepts anything, typed. */
const input = <T>() => ({ "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) } }) as Schema<T, T>;
const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }, { id: 2, name: "bb" }]);
const seen: unknown[] = [];
let open = 0;

const orpc = createTanstackQueryUtils(
  createRouterClient({
    all: os.handler(live(rows, { patch: "id" })),
    byLength: os.input(input<number>()).handler(({ input, signal }) => {
      seen.push(input);
      open++;
      signal?.addEventListener("abort", () => open--);
      return live(() => rows().filter((r) => r.name.length >= input))({ signal });
    }),
    room: os.input(input<{ id: string; kind: "a" | "b" }>()).handler(live(() => 1)),
    maybe: os.input(input<string | undefined>()).handler(live(() => 1)),
    nested: { count: os.handler(live(() => rows().length)) },
    stream: os.handler(async function* () {
      yield 1;
    }),
    query: os.handler(() => 1),
  })
);

it("follows a procedure with its input, until nobody listens", async () => {
  const store = createLiveStore(liveOptions(orpc.byLength, 2));
  const stop = store.subscribe(() => {});
  await until(() => store.get().status === "ready");
  expect(store.get()).toEqual({ status: "ready", value: [{ id: 2, name: "bb" }], refreshing: false });
  expect([seen, open]).toEqual([[2], 1]);
  stop();
  await until(() => open === 0);
});

it("follows one without input, patches applied", async () => {
  const store = createLiveStore(liveOptions(orpc.all));
  const stop = store.subscribe(() => {});
  await until(() => store.get().status === "ready");
  flush(() => setRows((r) => [...r, { id: 3, name: "ccc" }]));
  await until(() => (store.get() as { value: Row[] }).value.length === 3);
  expect(store.get()).toMatchObject({ value: [{ id: 1 }, { id: 2 }, { id: 3, name: "ccc" }] });
  stop();
});

it("has the live key of oRPC: one per procedure and input", () => {
  expect(liveOptions(orpc.byLength, 2).queryKey).toEqual(orpc.byLength.experimental_liveKey({ input: 2 }));
  expect(liveOptions(orpc.all).queryKey).toEqual(orpc.all.experimental_liveKey());
  expect(liveOptions(orpc.byLength, 3).queryKey).not.toEqual(liveOptions(orpc.byLength, 2).queryKey);
  expect(fromReact).toBe(liveOptions);
});

// Checked by the compiler, never called.
function Types() {
  expectTypeOf(useLive(liveOptions(orpc.all))).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(liveOptions(orpc.byLength, 2), { keepPrevious: true })).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive({ ...liveOptions(orpc.byLength, 2), enabled: false })).toEqualTypeOf<LiveClientState<Row[]>>();
  expectTypeOf(useLive(liveOptions(orpc.nested.count))).toEqualTypeOf<LiveClientState<number>>();
  expectTypeOf(createLiveStore(liveOptions(orpc.all)).get()).toEqualTypeOf<LiveClientState<Row[]>>();
  liveOptions(orpc.room, { id: "x", kind: "a" });
  liveOptions(orpc.maybe);
  liveOptions(orpc.maybe, "x");
  // @ts-expect-error input missing
  liveOptions(orpc.byLength);
  // @ts-expect-error wrong input
  liveOptions(orpc.byLength, "2");
  // @ts-expect-error another kind
  liveOptions(orpc.room, { id: "x", kind: "c" });
  // @ts-expect-error not an input of it
  liveOptions(orpc.room, { id: "x", kind: "a", more: 1 });
  // @ts-expect-error not live
  liveOptions(orpc.stream);
  // @ts-expect-error a query
  liveOptions(orpc.query);
}
it("infers the input and the value, and refuses what is not live", () => expect(Types).toBeTypeOf("function"));
