import { createMemo, createRoot, createSignal, flush } from "@solidjs/signals";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createLiveQuery,
  createLiveTask,
  createReactivly,
  liveStats,
  liveStream,
  type LiveTask,
  type LiveTaskOptions,
  type LiveTaskResult,
} from "../src/index.js";
import { createTestSource } from "../src/testing/index.js";
import { settle, tick, until } from "./helpers/time.js";

const tasks: LiveTask[] = [];
/** Ends the runs left open by a test. */
const ends: (() => void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  const stopped = tasks.splice(0).map((task) => task.stop());
  for (const end of ends.splice(0)) end();
  await Promise.all(stopped);
  vi.restoreAllMocks();
});

/** A task whose runs end by hand. */
function setup<T>(source: () => T, options: LiveTaskOptions = {}) {
  const runs: { value: T; signal: AbortSignal; end(result?: unknown): void; fail(error: unknown): void }[] = [];
  const errors: unknown[] = [];
  const task = createLiveTask(
    source,
    ({ value, signal }) => new Promise<unknown>((end, fail) => (ends.push(() => end(undefined)), runs.push({ value, signal, end, fail }))),
    { onError: (error) => errors.push(error), ...options }
  );
  tasks.push(task);
  return { task, runs, errors, values: () => runs.map((r) => r.value), last: () => runs.at(-1)! };
}

describe("createLiveTask", () => {
  it("runs once at first, then at each change, with its value", async () => {
    const [n, setN] = createSignal(1);
    const t = setup(n);
    await settle();
    expect(t.values()).toEqual([1]);
    t.last().end();
    await settle();
    expect(t.runs).toHaveLength(1);
    setN(2);
    await settle();
    expect(t.values()).toEqual([1, 2]);
  });

  it("one run at a time: the changes during it make one more, with the latest value", async () => {
    const [n, setN] = createSignal(1);
    const t = setup(n);
    await settle();
    for (const value of [2, 3, 4]) {
      setN(value);
      await settle();
    }
    expect(t.values()).toEqual([1]);
    expect(t.last().signal.aborted).toBe(false); // never dropped
    t.last().end();
    await settle();
    expect(t.values()).toEqual([1, 4]);
    t.last().end();
    await settle();
    expect(t.runs).toHaveLength(2);
  });

  it("a change right when a run ends is not lost", async () => {
    const [n, setN] = createSignal(0);
    const seen: number[] = [];
    tasks.push(createLiveTask(n, async ({ value }) => void seen.push(value)));
    for (let i = 1; i <= 200; i++) {
      setN(i);
      for (let j = 0; j < i % 7; j++) await Promise.resolve();
    }
    await settle();
    expect(seen.at(-1)).toBe(200);
  });

  it("runs again for a source giving the same value: a table, a notification", async () => {
    const source = createTestSource();
    const t = setup(source.table("jobs"));
    const silent = setup(() => void source.channel("jobs")());
    await settle();
    for (const { runs, last } of [t, silent]) {
      last().end();
      await settle();
      expect(runs).toHaveLength(1);
    }
    source.change("jobs");
    source.notify("jobs");
    await settle();
    expect([t.runs.length, silent.runs.length]).toEqual([2, 2]);
  });

  it("a live query with the same content changes nothing", async () => {
    const source = createTestSource();
    let rows = [{ id: 1 }];
    const due = createLiveQuery(async () => (source.table("jobs")(), rows.map((r) => ({ ...r }))));
    const t = setup(() => due());
    await until(() => t.runs.length === 1);
    t.last().end();
    source.change("jobs");
    await settle(10);
    expect(t.runs).toHaveLength(1);
    rows = [{ id: 2 }];
    source.change("jobs");
    await until(() => t.runs.length === 2);
    expect(t.last().value).toEqual([{ id: 2 }]);
  });

  it("does not follow what the action reads", async () => {
    const [n, setN] = createSignal(0);
    const [other, setOther] = createSignal(0);
    const seen: number[] = [];
    tasks.push(createLiveTask(n, () => void seen.push(other())));
    await settle();
    setOther(1);
    await settle();
    expect(seen).toEqual([0]);
    setN(1);
    await settle();
    expect(seen).toEqual([0, 1]);
  });

  it("the action can write signals, its source too", async () => {
    const [n, setN] = createSignal(0);
    const seen: number[] = [];
    tasks.push(
      createLiveTask(n, ({ value }) => {
        seen.push(value);
        if (value < 3) flush(() => setN(value + 1));
      })
    );
    await settle();
    expect(seen).toEqual([0, 1, 2, 3]);
  });

  it("is not held by an async memo that has nothing to do with it", async () => {
    const [n, setN] = createSignal(0);
    let end = () => {};
    const slow = createMemo(async () => (n() > 0 && (await new Promise<void>((r) => (end = r))), n()), { lazy: true });
    const ctrl = new AbortController();
    const reading = (async () => {
      for await (const s of liveStream(slow, { signal: ctrl.signal })) void s;
    })();
    const seen: number[] = [];
    tasks.push(createLiveTask(n, ({ value }) => void seen.push(value)));
    await settle();
    setN(1);
    await settle();
    setN(2);
    await settle();
    expect(seen).toEqual([0, 1, 2]);
    end();
    await settle();
    expect(seen).toEqual([0, 1, 2]);
    ctrl.abort();
    await reading;
  });

  describe("a failed run", () => {
    beforeEach(() => {
      vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
    });

    it("without retry: told, then waits for the next change", async () => {
      const [n, setN] = createSignal(1);
      const t = setup(n);
      await settle();
      const error = new Error("down");
      t.last().fail(error);
      await settle(20);
      expect(t.errors).toEqual([error]);
      expect(t.runs).toHaveLength(1);
      setN(2);
      await settle();
      expect(t.values()).toEqual([1, 2]);
    });

    it("goes to the console without onError; one that throws at once too", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const [n, setN] = createSignal(1);
      const error = new Error("down");
      const seen: number[] = [];
      tasks.push(
        createLiveTask(n, ({ value }) => {
          seen.push(value);
          if (value === 1) throw error;
        })
      );
      await settle();
      expect(log.mock.calls).toEqual([[expect.stringContaining("createLiveTask"), error]]);
      setN(2);
      await settle();
      expect(seen).toEqual([1, 2]);
    });

    it("an onError that fails stops nothing", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const [n, setN] = createSignal(1);
      const t = setup(n, {
        onError: () => {
          throw new Error("logger");
        },
      });
      await settle();
      t.last().fail(new Error("down"));
      setN(2);
      await settle();
      expect(t.values()).toEqual([1, 2]);
    });

    it("with retry: again later and later, up to a limit, with the latest value", async () => {
      vi.useFakeTimers();
      const [n] = createSignal(1);
      const t = setup(n, { retry: { minDelay: 100, maxDelay: 350 } });
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of [100, 200, 350, 350]) {
        const { length } = t.runs;
        t.last().fail(new Error("down"));
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(t.runs).toHaveLength(length);
        await vi.advanceTimersByTimeAsync(1);
        expect(t.runs).toHaveLength(length + 1);
      }
      expect(t.errors).toHaveLength(4);
      t.last().end(); // it works: back to the first delay
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.runs).toHaveLength(5);
    });

    it("jitter: between -25% and +25%", async () => {
      vi.useFakeTimers();
      vi.mocked(Math.random).mockReturnValue(0);
      const [n] = createSignal(1);
      const t = setup(n, { retry: { minDelay: 100 } });
      await vi.advanceTimersByTimeAsync(0);
      t.last().fail(new Error("down"));
      await vi.advanceTimersByTimeAsync(74);
      expect(t.runs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.runs).toHaveLength(2);
    });

    it("a final refusal waits for the next change; `when` sees every error", async () => {
      vi.useFakeTimers();
      const [n, setN] = createSignal(1);
      const seen: string[] = [];
      const t = setup(n, {
        retry: { minDelay: 10, when: (e) => (seen.push((e as Error).message), (e as Error).message !== "refused") },
      });
      await vi.advanceTimersByTimeAsync(0);
      t.last().fail(new Error("down"));
      await vi.advanceTimersByTimeAsync(10);
      t.last().fail(new Error("refused"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.runs).toHaveLength(2);
      expect(seen).toEqual(["down", "refused"]);
      expect(t.errors).toHaveLength(2);
      setN(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.last().value).toBe(2);
    });

    it("a change while waiting for the next attempt runs at once, instead of it", async () => {
      vi.useFakeTimers();
      const [n, setN] = createSignal(1);
      const t = setup(n, { retry: { minDelay: 1000 } });
      await vi.advanceTimersByTimeAsync(0);
      t.last().fail(new Error("down"));
      await vi.advanceTimersByTimeAsync(10);
      setN(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.values()).toEqual([1, 2]);
      t.last().end();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.runs).toHaveLength(2);
    });
  });

  describe("`again`, returned by the action", () => {
    beforeEach(() => void vi.useFakeTimers());
    const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const DAY = 86_400_000;

    it("one more run after this delay, with the same value; each run decides anew", async () => {
      const [n] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end({ again: 60_000 });
      await pass(59_999);
      expect(t.runs).toHaveLength(1);
      await pass(1);
      expect(t.values()).toEqual([1, 1]);
      await pass(DAY); // counted from the end of the run
      t.last().end({ again: 120_000 });
      await pass(119_999);
      expect(t.runs).toHaveLength(2);
      await pass(1);
      expect(t.runs).toHaveLength(3);
      t.last().end();
      await pass(DAY);
      expect(t.runs).toHaveLength(3);
    });

    it.each([
      ["nothing", undefined],
      ["null", null],
      ["a number alone, e.g. of rows", 5],
      ["another object", { rowCount: 5 }],
      ["`undefined`", { again: undefined }],
      ["`null`", { again: null }],
      ["`Infinity`, the minimum of an empty list", { again: Math.min() }],
    ])("plans nothing for %s", async (_, result) => {
      const [n] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end(result);
      await pass(60 * DAY);
      expect(t.runs).toHaveLength(1);
      expect(t.errors).toEqual([]);
    });

    it.each([0, -5000, -Infinity, 10])("%d is 1 s: never a tight loop", async (again) => {
      const [n] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end({ again });
      await pass(999);
      expect(t.runs).toHaveLength(1);
      await pass(1);
      expect(t.runs).toHaveLength(2);
    });

    it.each([NaN, "1000", new Date(0)])("%s is told, plans nothing and is not retried", async (again) => {
      const [n, setN] = createSignal(1);
      const t = setup(n, { retry: true });
      await pass();
      t.last().end({ again });
      await pass(DAY);
      expect(t.errors).toEqual([expect.objectContaining({ message: expect.stringContaining("`again`") })]);
      expect(t.runs).toHaveLength(1);
      setN(2);
      await pass();
      expect(t.values()).toEqual([1, 2]);
    });

    it.each([
      ["a value without a text", { again: Object.create(null) }],
      ["a getter that throws", { get again() { throw new Error("getter"); } }],
    ])("%s is told too, not left unhandled", async (_, result) => {
      const [n, setN] = createSignal(1);
      const t = setup(n, { retry: true });
      await pass();
      t.last().end(result);
      await pass(DAY);
      expect(t.errors).toEqual([expect.any(Error)]);
      expect(t.runs).toHaveLength(1);
      setN(2);
      await pass();
      expect(t.values()).toEqual([1, 2]);
    });

    it("longer than setTimeout can wait", async () => {
      const [n, setN] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end({ again: 60 * DAY });
      await pass(60 * DAY - 1);
      expect(t.runs).toHaveLength(1);
      await pass(1);
      expect(t.runs).toHaveLength(2);
      t.last().end({ again: 60 * DAY });
      await pass(40 * DAY); // in the second part of the wait
      setN(2);
      await pass();
      t.last().end();
      await pass(60 * DAY);
      expect(t.values()).toEqual([1, 1, 2]);
    });

    it("a change before runs at once, instead of it", async () => {
      const [n, setN] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end({ again: 60_000 });
      await pass(30_000);
      setN(2);
      await pass();
      expect(t.values()).toEqual([1, 2]);
      await pass(60_000); // during the run: the first delay is over, and forgotten
      t.last().end();
      await pass(DAY);
      expect(t.runs).toHaveLength(2);
    });

    it("a change during the run that asks for it: one run at once, and only that one", async () => {
      const [n, setN] = createSignal(1);
      const t = setup(n);
      await pass();
      setN(2);
      await pass();
      t.last().end({ again: 60_000 });
      await pass();
      expect(t.values()).toEqual([1, 2]);
      t.last().end();
      await pass(DAY);
      expect(t.runs).toHaveLength(2);
    });

    it("a change during the run it started: one more, never two at once", async () => {
      const [n, setN] = createSignal(1);
      const t = setup(n);
      await pass();
      t.last().end({ again: 1000 });
      await pass(1000);
      setN(2);
      await pass();
      expect(t.values()).toEqual([1, 1]);
      t.last().end();
      await pass();
      expect(t.values()).toEqual([1, 1, 2]);
    });

    it("a run that fails plans nothing more than `retry`", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
      const [n] = createSignal(1);
      const [alone, retried] = [setup(n), setup(n, { retry: { minDelay: 5000 } })];
      await pass();
      for (const t of [alone, retried]) t.last().end({ again: 1000 });
      await pass(1000);
      for (const t of [alone, retried]) t.last().fail(new Error("down"));
      await pass(4999);
      expect([alone.runs.length, retried.runs.length]).toEqual([2, 2]);
      await pass(1);
      expect([alone.runs.length, retried.runs.length]).toEqual([2, 3]);
      retried.last().end({ again: 2000 });
      await pass(2000);
      expect(retried.runs).toHaveLength(4);
    });

    it("the source goes down before, or during the run: one run, when it is back", async () => {
      const source = createTestSource();
      const t = setup(source.channel("jobs"));
      await pass();
      t.last().end({ again: 1000 });
      await pass();
      source.fail(new Error("down"));
      await pass(DAY);
      expect(t.runs).toHaveLength(1);
      source.recover();
      await pass();
      expect(t.runs).toHaveLength(2);
      source.fail(new Error("down again"));
      await pass();
      t.last().end({ again: 1000 });
      await pass(DAY);
      expect(t.runs).toHaveLength(2);
      source.recover();
      await pass();
      expect(t.runs).toHaveLength(3);
    });

    it("stop() cancels it, and a run that ends after plans nothing", async () => {
      const [n] = createSignal(1);
      const [waiting, running] = [setup(n), setup(n)];
      await pass();
      waiting.last().end({ again: 1000 });
      await pass();
      await waiting.task.stop();
      const stopped = running.task.stop();
      running.last().end({ again: 1000 });
      await stopped;
      expect(vi.getTimerCount()).toBe(0);
      await pass(DAY);
      expect([waiting.runs.length, running.runs.length]).toEqual([1, 1]);
    });

    it("works with createReactivly", async () => {
      const action = vi.fn(async (): Promise<LiveTaskResult> => ({ again: 1000 }));
      tasks.push(createReactivly().createLiveTask(() => 1, action));
      await pass();
      await pass(2000);
      expect(action).toHaveBeenCalledTimes(3);
    });
  });

  describe("a source without a value", () => {
    it("not ready: one run, when it is", async () => {
      const [n, setN] = createSignal(1);
      const loaded = createMemo(async () => {
        const value = n();
        await tick(150);
        return value * 10;
      });
      const query = createLiveQuery(async () => (await tick(200), "rows"));
      const t = setup(() => [loaded(), query()] as const);
      await settle();
      expect(t.runs).toHaveLength(0);
      await until(() => t.runs.length > 0);
      await settle(30);
      expect(t.values()).toEqual([[10, "rows"]]);
      t.last().end();
      setN(2);
      await until(() => t.runs.length > 1);
      await settle(30);
      expect(t.values()).toEqual([[10, "rows"], [20, "rows"]]);
    });

    it("down: no run, not even a retry; one when it is back, with what was missed", async () => {
      const source = createTestSource();
      const t = setup(source.channel("jobs"), { retry: { minDelay: 5 } });
      await settle();
      t.last().fail(new Error("the action")); // a retry is waiting
      await Promise.resolve();
      const down = new Error("down");
      source.fail(down);
      await settle(30);
      expect(t.runs).toHaveLength(1);
      expect(t.errors.map((e) => (e as Error).message)).toEqual(["the action", "down"]);
      source.recover();
      await settle(30);
      expect(t.runs).toHaveLength(2);
    });

    it("down with `undefined` as its error: told too", async () => {
      const [n, setN] = createSignal(0);
      const t = setup(() => {
        if (n() !== 1) throw undefined;
      });
      await settle();
      expect(t.errors).toEqual([undefined]);
      setN(1);
      await settle();
      setN(2);
      await settle();
      expect(t.errors).toEqual([undefined, undefined]);
      expect(t.runs).toHaveLength(1);
    });

    it("down during a run that fails: nothing until it is back", async () => {
      const source = createTestSource();
      const t = setup(source.channel("jobs"), { retry: { minDelay: 5 } });
      await settle();
      source.notify("jobs");
      await settle();
      source.fail(new Error("down"));
      await settle();
      expect(t.last().signal.aborted).toBe(false);
      t.last().fail(new Error("the action"));
      await settle(30);
      expect(t.runs).toHaveLength(1);
      source.recover();
      await settle(30);
      expect(t.runs).toHaveLength(2);
    });

    it("down from the start", async () => {
      const source = createTestSource();
      source.fail(new Error("down"));
      const t = setup(source.channel("jobs"));
      await settle(10);
      t.last()?.end(); // read once before the source could tell
      const before = t.runs.length;
      await settle(10);
      expect(t.runs).toHaveLength(before);
      source.recover();
      await settle(10);
      expect(t.runs).toHaveLength(before + 1);
    });
  });

  describe("stop()", () => {
    it("during a run: aborts its signal, waits for its end, releases the source", async () => {
      const source = createTestSource();
      const t = setup(source.channel("jobs"), { retry: true });
      await settle();
      source.notify("jobs");
      await settle();
      expect(source.stats().channels).toBe(1);
      let stopped = 0;
      const first = t.task.stop().then(() => stopped++);
      const second = t.task.stop().then(() => stopped++);
      expect(t.last().signal.aborted).toBe(true);
      await settle(10);
      expect(source.stats().channels).toBe(0);
      expect(stopped).toBe(0);
      t.last().end();
      await Promise.all([first, second]);
      source.notify("jobs");
      await settle(10);
      expect(t.runs).toHaveLength(1);
      await t.task.stop();
    });

    it("an action interrupted is not an error; another failure is, and is not retried", async () => {
      const [n] = createSignal(1);
      const quiet = setup(n, { retry: { minDelay: 1 } });
      const wrapped = setup(n, { retry: { minDelay: 1 } });
      const loud = setup(n, { retry: { minDelay: 1 } });
      await settle();
      const all = [quiet, wrapped, loud].map((t) => t.task.stop());
      quiet.last().fail(quiet.last().signal.reason);
      wrapped.last().fail(Object.assign(new Error("aborted"), { name: "AbortError" }));
      loud.last().fail(new Error("commit"));
      await Promise.all(all); // never rejects
      await settle(20);
      expect([quiet.errors.length, wrapped.errors.length, loud.errors.length]).toEqual([0, 0, 1]);
      expect(quiet.runs.length + loud.runs.length).toBe(2);
    });

    it("while waiting for an attempt: it does not take place", async () => {
      const [n] = createSignal(1);
      const t = setup(n, { retry: { minDelay: 200 } });
      await settle();
      t.last().fail(new Error("down"));
      await settle();
      await t.task.stop();
      await tick(300);
      expect(t.runs).toHaveLength(1);
    });

    it("before the first run, or right after a change: nothing starts", async () => {
      const [n, setN] = createSignal(1);
      const early = setup(n);
      await early.task.stop();
      const late = setup(n);
      await settle();
      late.last().end();
      await settle();
      flush(() => setN(2));
      await late.task.stop();
      await settle(10);
      expect([early.runs.length, late.runs.length]).toEqual([0, 1]);
    });

    it("called by the action, at once or when it is aborted", async () => {
      const before = liveStats().tasks;
      const [n] = createSignal(1);
      const seen: string[] = [];
      let end = () => {};
      const self: LiveTask = createLiveTask(n, async ({ signal }) => {
        void self.stop().then(() => seen.push("stopped"));
        seen.push(`aborted: ${signal.aborted}`);
        await new Promise<void>((resolve) => (end = resolve));
        seen.push("over");
      });
      await settle();
      void self.stop().then(() => seen.push("stopped"));
      await settle();
      expect(seen).toEqual(["aborted: true"]);
      end();
      await settle();
      expect(seen).toEqual(["aborted: true", "over", "stopped", "stopped"]);

      const t = setup(n);
      await settle();
      let again: Promise<void> | undefined;
      t.last().signal.addEventListener("abort", () => (again = t.task.stop()));
      const stopped = t.task.stop();
      expect(again).toBe(stopped);
      expect(liveStats().tasks).toBe(before);
    });

    it("with the root it is created in", async () => {
      const [n, setN] = createSignal(1);
      let t!: ReturnType<typeof setup<number>>;
      const dispose = createRoot((dispose) => ((t = setup(n)), dispose));
      await settle();
      expect(t.runs).toHaveLength(1);
      dispose();
      expect(t.last().signal.aborted).toBe(true);
      t.last().end();
      setN(2);
      await settle(10);
      expect(t.runs).toHaveLength(1);
      await t.task.stop();
    });
  });

  it("loses nothing, whatever the order of failures, returns and changes", async () => {
    let seed = 1;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 25; round++) {
      const source = createTestSource();
      const jobs$ = source.channel("jobs");
      let written = 0;
      let done = -1;
      let running = 0;
      // Suspended on the same source, and read: it holds the effects of Solid.
      const slow = createMemo(async () => (jobs$(), await tick(random(4))), { lazy: true });
      const ctrl = new AbortController();
      const reading = (async () => {
        for await (const s of liveStream(slow, { signal: ctrl.signal })) void s;
      })();
      const task = createLiveTask(
        jobs$,
        async () => {
          expect(++running).toBe(1);
          const seen = written;
          await tick(random(3));
          running--;
          if (random(4) === 0) throw new Error("the action");
          done = seen;
        },
        { retry: { minDelay: 1, maxDelay: 4 }, onError: () => {} }
      );
      let down = false;
      for (let i = 0; i < 30; i++) {
        const step = random(6);
        if (step <= 1) down = step === 0;
        if (step === 0) source.fail(new Error("down"));
        else if (step === 1) source.recover();
        else if (step === 2) await tick(random(3));
        else if (step === 3) await Promise.resolve();
        else {
          written++;
          if (!down) source.notify("jobs"); // sent while down, it is lost
        }
      }
      if (down) source.recover();
      await until(() => done === written, `the last write of round ${round}`);
      ctrl.abort();
      await Promise.all([task.stop(), reading]);
    }
  }, 20_000);

  it("is counted apart by liveStats()", async () => {
    const before = liveStats();
    const [n] = createSignal(1);
    const t = setup(n, { retry: { minDelay: 1 } });
    await settle();
    t.last().fail(new Error("down"));
    await until(() => t.runs.length === 2);
    const now = liveStats();
    expect(now).toEqual({
      ...before,
      tasks: before.tasks + 1,
      taskRuns: before.taskRuns + 2,
      taskErrors: before.taskErrors + 1,
      taskRetries: before.taskRetries + 1,
    });
    t.last().end();
    await t.task.stop();
    await t.task.stop();
    expect(liveStats().tasks).toBe(before.tasks);
  });

  it("infers the value, and has no `attempts`", () => {
    const Types = () => {
      createLiveTask(() => [{ id: 1 }], async ({ value, signal }) => {
        expectTypeOf(value).toEqualTypeOf<{ id: number }[]>();
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>();
      });
      // @ts-expect-error one argument: the value and the signal are in the same object
      createLiveTask(() => 1, (value, { signal }) => void [value, signal]);
      // @ts-expect-error no reader to give the error to
      createLiveTask(() => 1, () => {}, { retry: { attempts: 3 } });
    };
    expect(Types).toBeTypeOf("function");
  });
});
