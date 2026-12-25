import { createSignal } from "@solidjs/signals";
import { describe, expect, it } from "vitest";
import { createLiveQuery, liveStream, liveStats, type LiveStats } from "../src/index.js";
import { createChannels } from "../src/shared/tables.js";
import { settle, tick, until } from "./helpers/time.js";

const since = (before: LiveStats) =>
  Object.fromEntries(Object.entries(liveStats()).map(([k, v]) => [k, v - before[k as keyof LiveStats]]));

describe("liveStats", () => {
  it("counts what is open, and what was done", async () => {
    const before = liveStats();
    const [n, setN] = createSignal(0);
    const query = createLiveQuery(
      async (id: number) => {
        if (n() === 1) throw new Error("down");
        await tick(1);
        return id;
      },
      { retry: { minDelay: 200 } },
    );
    const ctrl = new AbortController();
    const read = async (id: number) => {
      for await (const s of liveStream(() => query(id), { signal: ctrl.signal })) void s;
    };
    const readers = Promise.all([read(1), read(1), read(2)]);
    await settle(20);
    expect(since(before)).toEqual({ subscriptions: 3, queries: 2, runs: 2, errors: 0, retries: 0, tasks: 0, taskRuns: 0, taskErrors: 0, taskRetries: 0 });
    setN(1);
    await settle();
    expect(since(before)).toMatchObject({ runs: 4, errors: 2, retries: 0 });
    await until(() => since(before).retries === 2);
    ctrl.abort();
    await readers;
    await settle();
    expect(since(before)).toMatchObject({ subscriptions: 0, queries: 0, runs: 6 });
  });

  it("does not count a subscription aborted before it started, and gives a copy", async () => {
    const before = liveStats();
    for await (const s of liveStream(() => 1, { signal: AbortSignal.abort() })) void s;
    void liveStream(() => 1).return();
    expect(since(before)).toMatchObject({ subscriptions: 0 });
    before.runs = -1;
    expect(liveStats().runs).not.toBe(-1);
  });
});

describe("stats() of a listener", () => {
  it("counts the channels read and the times the source came back", async () => {
    const channels = createChannels({ start() {}, stop() {} });
    const ctrl = new AbortController();
    const done = (async () => {
      for await (const s of liveStream(channels.channel("a"), { signal: ctrl.signal })) void s;
    })();
    await settle();
    channels.fail(new Error("down"));
    channels.recover();
    channels.recover(); // already back
    await settle();
    expect(channels.stats()).toEqual({ channels: 1, reconnects: 1 });
    ctrl.abort();
    await done;
    await settle();
    expect(channels.stats()).toEqual({ channels: 0, reconnects: 1 });
  });

  it("ignores the late failure of a reader that left", async () => {
    let refuse!: (error: Error) => void;
    const starts = [new Promise((_, reject) => (refuse = reject)), Promise.resolve()];
    const channels = createChannels({ start: () => starts.shift(), stop() {} });
    const read = (name: string) => {
      const ctrl = new AbortController();
      const done = (async () => {
        for await (const s of liveStream(channels.channel(name), { signal: ctrl.signal })) void s;
      })();
      return () => (ctrl.abort(), done);
    };
    const stop = read("a");
    await settle();
    await stop();
    await settle();
    refuse(new Error("too late"));
    await settle();
    const stopOther = read("b");
    await settle();
    expect(channels.stats()).toEqual({ channels: 1, reconnects: 0 });
    await stopOther();
  });
});
