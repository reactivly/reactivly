import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessions } from "../src/index.js";

let created: string[];
let disposed: string[];
const factory = (id: string) => {
  created.push(id);
  return { id, dispose: () => void disposed.push(id) };
};

beforeEach(() => {
  vi.useFakeTimers();
  created = [];
  disposed = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createSessions", () => {
  it("creates a session once per id", () => {
    const sessions = createSessions(factory);
    const a = sessions.get("a");
    expect(sessions.get("a")).toBe(a);
    expect(sessions.hold("a", new AbortController().signal)).toBe(a);
    expect(sessions.get("b")).not.toBe(a);
    expect(created).toEqual(["a", "b"]);
    expect(sessions.size).toBe(2);
  });

  it("keeps a held session alive, then disposes it ttl after the last release", () => {
    const sessions = createSessions(factory, { ttl: 1000 });
    const r1 = new AbortController();
    const r2 = new AbortController();
    sessions.hold("a", r1.signal);
    sessions.hold("a", r2.signal);

    vi.advanceTimersByTime(5000);
    expect(disposed).toEqual([]);

    r1.abort();
    vi.advanceTimersByTime(5000);
    expect(disposed).toEqual([]);

    r2.abort();
    vi.advanceTimersByTime(999);
    expect(disposed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(disposed).toEqual(["a"]);
    expect(sessions.size).toBe(0);
  });

  it("a new hold during the idle delay cancels the disposal", () => {
    const sessions = createSessions(factory, { ttl: 1000 });
    const r1 = new AbortController();
    const s = sessions.hold("a", r1.signal);
    r1.abort();
    vi.advanceTimersByTime(500);
    expect(sessions.hold("a", new AbortController().signal)).toBe(s);
    vi.advanceTimersByTime(5000);
    expect(disposed).toEqual([]);
  });

  it("get() alone starts or resets the idle delay", () => {
    const sessions = createSessions(factory, { ttl: 1000 });
    sessions.get("a");
    vi.advanceTimersByTime(800);
    sessions.get("a");
    vi.advanceTimersByTime(800);
    expect(disposed).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(disposed).toEqual(["a"]);
  });

  it("an already aborted signal does not hold the session", () => {
    const sessions = createSessions(factory, { ttl: 1000 });
    const r = new AbortController();
    r.abort();
    sessions.hold("a", r.signal);
    vi.advanceTimersByTime(1000);
    expect(disposed).toEqual(["a"]);
  });

  it("delete() disposes now; a later release does not touch the next session", () => {
    const sessions = createSessions(factory, { ttl: 1000 });
    const r = new AbortController();
    sessions.hold("a", r.signal);
    sessions.delete("a");
    expect(disposed).toEqual(["a"]);

    const next = sessions.get("a");
    r.abort();
    vi.advanceTimersByTime(999);
    expect(disposed).toEqual(["a"]);
    expect(sessions.get("a")).toBe(next);
  });

  it("clear() disposes every session", () => {
    const sessions = createSessions(factory);
    sessions.get("a");
    sessions.hold("b", new AbortController().signal);
    sessions.clear();
    expect(disposed.sort()).toEqual(["a", "b"]);
    expect(sessions.size).toBe(0);
  });
});
