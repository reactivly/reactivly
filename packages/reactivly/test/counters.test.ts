// The change counters behind the SQLite listener and the triggers mode of MySQL.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCounters, type Counters } from "../src/shared/counters.js";
import type { Channels } from "../src/shared/tables.js";

describe("createCounters", () => {
  let active: string[];
  let versions: Record<string, unknown>;
  /** Set to hold the reads: each one answers when it is called. */
  let held: (() => void)[] | undefined;
  let channels: { notify: ReturnType<typeof vi.fn>; fail: ReturnType<typeof vi.fn>; recover: ReturnType<typeof vi.fn> };
  let counters: Counters;

  beforeEach(() => {
    active = ["a", "b"];
    versions = { a: 1, b: 1 };
    held = undefined;
    channels = { notify: vi.fn(), fail: vi.fn(), recover: vi.fn() };
    counters = createCounters({ ...channels, active: () => active } as unknown as Channels, async () => {
      const rows = Object.entries(versions).map(([tbl, version]) => ({ tbl, version }));
      if (held) await new Promise<void>((resolve) => held!.push(resolve));
      return rows;
    });
  });

  const baselines = async () => {
    await counters.baseline("a");
    await counters.baseline("b");
  };
  const check = () => counters.checking(counters.compare);

  it("notifies the tables whose counter changed, once", async () => {
    await baselines();
    versions.b = 2;
    await check();
    await check();
    expect(channels.notify.mock.calls).toEqual([["b"]]);
  });

  it("does not notify a table whose baseline is still being read", async () => {
    await counters.baseline("a");
    await check();
    expect(channels.notify).not.toHaveBeenCalled();
  });

  it("forgets the baseline of a table whose readers left while it was read", async () => {
    held = [];
    const reading = counters.baseline("b");
    active = ["a"];
    counters.forget("b");
    held[0]!();
    await reading;
    held = undefined;
    active = ["a", "b"];
    versions.b = 2;
    await check(); // "b" is read again, and has no baseline yet
    expect(channels.notify).not.toHaveBeenCalled();
  });

  it("gives the failure of a check to the readers, then re-runs them all, with new baselines", async () => {
    await baselines();
    const good = versions;
    versions = { a: 1 };
    await check();
    expect(channels.fail).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('"b"') }));
    versions = { ...good, a: 2 };
    await check();
    await check();
    expect(channels.recover).toHaveBeenCalledTimes(1);
    expect(channels.notify).not.toHaveBeenCalled();
  });

  it("recovers only once every table read has a baseline", async () => {
    counters.fail(new Error("down"));
    active = ["a"];
    held = [];
    const checking = check();
    active = ["a", "b"]; // read since the check began
    held[0]!();
    await checking;
    expect(channels.recover).not.toHaveBeenCalled();
    held = undefined;
    await check();
    expect(channels.recover).toHaveBeenCalledTimes(1);
  });

  it("ignores what fails once its readers all left", async () => {
    let fail!: (err: unknown) => void;
    const step = () => new Promise<void>((_, reject) => (fail = reject));
    const starting = counters.starting(step);
    counters.reset();
    fail(new Error("late"));
    await expect(starting).rejects.toThrow("late");
    expect(counters.failed).toBe(false);

    const checking = counters.checking(step);
    counters.reset();
    fail(new Error("late"));
    await checking;
    expect(counters.failed).toBe(false);
    expect(channels.fail).not.toHaveBeenCalled();
  });

  it("a first read that fails is made again by the next check", async () => {
    const starting = counters.starting(async () => Promise.reject(new Error("down")));
    await expect(starting).rejects.toThrow("down");
    await check();
    expect(channels.recover).toHaveBeenCalledTimes(1);
  });
});
