// What becomes of an error: hidden from the client, told once to the server.
import { createSignal } from "@solidjs/signals";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createLiveQuery, liveStream, type LiveState } from "../src/index.js";
import { createTestSource } from "../src/testing/index.js";
import { settle, until } from "./helpers/time.js";

let logged: MockInstance<typeof console.error>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());
/** The errors in the console, without the text around. */
const inConsole = () => logged.mock.calls.map((call) => call.at(-1) as unknown);

const ctrls: AbortController[] = [];
afterEach(() => ctrls.splice(0).forEach((ctrl) => ctrl.abort()));
function follow<T>(read: () => T, options = {}) {
  const ctrl = new AbortController();
  ctrls.push(ctrl);
  const states: LiveState<T>[] = [];
  void (async () => {
    for await (const state of liveStream(read, { signal: ctrl.signal, ...options })) states.push(state as LiveState<T>);
  })();
  return { states, last: () => states.at(-1) };
}
const hidden = { status: "error", error: { message: "Internal error" } };

describe("an error nobody handles", () => {
  it("is hidden from the clients, and told once in the console for all of them", async () => {
    const boom = new Error('relation "secret_table" does not exist');
    const query = createLiveQuery(async () => Promise.reject(boom));
    const readers = [follow(query), follow(query), follow(query)];
    await settle(5);
    for (const reader of readers) expect(reader.last()).toEqual(hidden);
    expect(inConsole()).toEqual([boom]);
  });

  it("the same for a read that is not a live query, and for a value that is not an Error", async () => {
    const boom = new Error("boom");
    const reader = follow(() => {
      throw boom;
    });
    const text = follow(() => {
      throw "text";
    });
    await settle();
    expect([reader.last(), text.last()]).toEqual([hidden, hidden]);
    expect(inConsole()).toEqual([boom, "text"]);
  });

  it("`formatError` decides alone", async () => {
    const query = createLiveQuery(async () => Promise.reject(new Error("not allowed")));
    const reader = follow(query, { formatError: (error: Error) => ({ message: error.message }) });
    await settle(5);
    expect(reader.last()).toMatchObject({ error: { message: "not allowed" } });
    expect(inConsole()).toEqual([]);
  });
});

describe("onError", () => {
  it("gets `undefined` when it is what was thrown", async () => {
    const errors: unknown[] = [];
    follow(createLiveQuery(() => Promise.reject(undefined), { onError: (error) => errors.push(error) }), { formatError: () => ({ message: "" }) });
    await settle(5);
    expect(errors).toEqual([undefined]);
  });

  it("gets each failed run once, whatever the number of readers, and nothing goes to the console", async () => {
    const [n, setN] = createSignal(1);
    const errors: string[] = [];
    const query = createLiveQuery(
      async () => {
        const run = n();
        if (run !== 2) throw new Error(`run ${run}`);
        return run;
      },
      { onError: (error) => errors.push((error as Error).message) }
    );
    const readers = [follow(query), follow(query)];
    await settle(5);
    expect(errors).toEqual(["run 1"]);
    setN(2);
    await settle(5);
    expect(errors).toEqual(["run 1"]);
    setN(3);
    await settle(5);
    expect(errors).toEqual(["run 1", "run 3"]);
    for (const reader of readers) expect(reader.last()).toEqual({ ...hidden, value: 2 });
    expect(inConsole()).toEqual([]);
  });

  it("also gets the errors that a retry hides from the readers", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const query = createLiveQuery(
      async () => {
        if (++runs < 3) throw new Error(`run ${runs}`);
        return "ok";
      },
      { retry: { minDelay: 5 }, onError: (error) => errors.push(error) }
    );
    const reader = follow(query);
    await until(() => reader.last()?.status === "ready");
    expect(errors).toHaveLength(2);
    expect(reader.states.some((state) => state.status === "error")).toBe(false);
  });

  it.each([
    ["succeeds", false],
    ["fails too", true],
  ])("a source going down during a run that %s is told once, at once", async (_, fails) => {
    const source = createTestSource();
    const items = source.table("items");
    const errors: unknown[] = [];
    let end = () => {};
    const query = createLiveQuery(
      async () => {
        items();
        await new Promise<void>((resolve) => (end = resolve));
        if (fails) throw own;
        return 1;
      },
      { onError: (error) => errors.push(error) }
    );
    const own = new Error("the query");
    const down = new Error("source down");
    const reader = follow(query);
    await settle();
    source.fail(down);
    await settle();
    expect(errors).toEqual([down]); // the run has not ended
    end();
    await settle(5);
    expect(errors).toEqual(fails ? [down, own] : [down]);
    expect(reader.last()).toEqual(hidden);
    expect(inConsole()).toEqual([]);
  });

  it("a query reading another one gets the error that was thrown, not one of Solid around it", async () => {
    class Refused extends Error {}
    const refused = new Refused("no");
    const seen: unknown[] = [];
    const see = (error: unknown) => (seen.push(error), false);
    const inner = createLiveQuery(async () => Promise.reject(refused), { onError: see });
    const middle = createLiveQuery(async () => inner(), { retry: { when: see } });
    const outer = createLiveQuery(async () => middle(), { onError: see });
    const reader = follow(outer, { formatError: (error: unknown) => (see(error), { message: "shown" }) });
    await until(() => reader.last()?.status === "error");
    expect(new Set(seen)).toEqual(new Set([refused]));
    expect(seen.every((error) => error === refused)).toBe(true);
    expect(seen).toHaveLength(4);
  });

  it("waiting for a source is not an error", async () => {
    const inner = createLiveQuery(async () => settle(5).then(() => 1));
    const errors: unknown[] = [];
    const outer = createLiveQuery(async () => inner() + 1, { onError: (error) => errors.push(error) });
    const reader = follow(outer);
    await until(() => reader.last()?.status === "ready");
    expect(errors).toEqual([]);
  });

  it.each([
    ["throws", () => { throw new Error("logger"); }],
    ["rejects", async () => { throw new Error("logger"); }],
  ])("one that %s stops neither the query nor the process", async (_, onError) => {
    const [n, setN] = createSignal(1);
    const query = createLiveQuery(async () => {
      if (n() === 1) throw new Error("boom");
      return n();
    }, { onError });
    const reader = follow(query);
    await settle(5);
    expect(reader.last()).toEqual(hidden);
    expect(inConsole()).toEqual([new Error("logger")]);
    setN(2);
    await settle(5);
    expect(reader.last()).toEqual({ status: "ready", value: 2, refreshing: false });
  });
});
