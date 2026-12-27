// `sources()` with the client of oRPC that the application already has.
import { createRouterClient, os, type Schema } from "@orpc/server";
import { createSignal, flush } from "@solidjs/signals";
import { expect, it } from "vitest";
import { createLiveClient, createLiveStore } from "../src/client/index.js";
import { live } from "../src/index.js";
import { until } from "./helpers/time.js";

type Row = { id: number; name: string };
const number = { "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) } } as Schema<number, number>;
const [rows, setRows] = createSignal<Row[]>([{ id: 1, name: "a" }, { id: 2, name: "bb" }]);
const seen: unknown[] = [];
let open = 0;

const client = createRouterClient({
  all: os.handler(live(rows, { patch: "id" })),
  nested: {
    byLength: os.input(number).handler(({ input, signal }) => {
      seen.push(input);
      open++;
      signal?.addEventListener("abort", () => open--);
      return live(() => rows().filter((r) => r.name.length >= input))({ signal });
    }),
  },
});
const orpc = createLiveClient({ connect: () => client }).sources((c) => c);

it("follows a procedure with its input, until nobody listens", async () => {
  const store = createLiveStore(orpc.nested.byLength, { input: 2 });
  const stop = store.subscribe(() => {});
  await until(() => store.get().status === "ready");
  expect(store.get()).toEqual({ status: "ready", value: [{ id: 2, name: "bb" }], refreshing: false });
  expect([seen, open]).toEqual([[2], 1]);
  stop();
  await until(() => open === 0);
});

it("follows one without input, patches applied", async () => {
  const store = createLiveStore(orpc.all);
  const stop = store.subscribe(() => {});
  await until(() => store.get().status === "ready");
  flush(() => setRows((r) => [...r, { id: 3, name: "ccc" }]));
  await until(() => store.get().value?.length === 3);
  expect(store.get().value).toEqual([{ id: 1, name: "a" }, { id: 2, name: "bb" }, { id: 3, name: "ccc" }]);
  stop();
});
