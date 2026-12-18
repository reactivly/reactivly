import { describe, expect, it } from "vitest";
import { createMemo } from "@solidjs/signals";
import { pgTable, serial, text } from "drizzle-orm/pg-core";
import { live, type LiveState } from "../src/index.js";
import { channelFor, createPgListener, notifyTriggerSql, type ListenClient } from "../src/pg/index.js";
import { settle } from "./helpers/time.js";

class FakeClient implements ListenClient {
  queries: string[] = [];
  connects = 0;
  ended = false;
  private handlers: Record<string, ((arg: unknown) => void)[]> = {};
  async connect() {
    this.connects++;
  }
  async query(sql: string) {
    this.queries.push(sql);
  }
  on(event: string, listener: (arg: never) => void) {
    (this.handlers[event] ??= []).push(listener as (arg: unknown) => void);
    return this;
  }
  async end() {
    this.ended = true;
  }
  notify(channel: string) {
    this.handlers.notification?.forEach((h) => h({ channel }));
  }
  fail(err: Error) {
    this.handlers.error?.forEach((h) => h(err));
  }
}

const items = pgTable("items", { id: serial("id").primaryKey(), name: text("name") });

describe("createPgListener", () => {
  it("resolves channel names from strings and Drizzle tables", () => {
    expect(channelFor("orders")).toBe("orders_changes");
    expect(channelFor(items)).toBe("items_changes");
    expect(() => channelFor({})).toThrow(TypeError);
    expect(notifyTriggerSql(items)).toContain(`pg_notify('items_changes', TG_OP)`);
    expect(notifyTriggerSql(items)).toContain(`ON "items"`);
  });

  it("re-runs readers on notification, LISTEN only while observed, one connection", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client });
    const items$ = listener.table(items);
    let runs = 0;
    const list = createMemo(() => (runs++, items$() === items ? `run` : "wrong"), { lazy: true });

    expect(client.connects).toBe(0);
    const a = new AbortController();
    const b = new AbortController();
    const states: LiveState<string>[] = [];
    const da = (async () => {
      for await (const s of live(list, { signal: a.signal })) states.push(s);
    })();
    const db = (async () => {
      for await (const s of live(() => listener.channel("other")(), { signal: b.signal })) void s;
    })();
    await settle();
    expect(client.connects).toBe(1);
    expect(client.queries).toEqual([`LISTEN "items_changes"`, `LISTEN "other"`]);
    expect(states).toEqual([{ status: "ready", value: "run", refreshing: false }]);

    const before = runs;
    client.notify("items_changes");
    await settle();
    expect(runs).toBe(before + 1);
    client.notify("unrelated");
    await settle();
    expect(runs).toBe(before + 1);

    a.abort();
    await da;
    await settle();
    expect(client.queries.at(-1)).toBe(`UNLISTEN "items_changes"`);
    b.abort();
    await db;
    await settle();
    expect(client.queries.at(-1)).toBe(`UNLISTEN "other"`);
    expect(client.connects).toBe(1);

    await listener.close();
    expect(client.ended).toBe(true);
  });

  it("surfaces connection errors to live subscribers", async () => {
    const client = new FakeClient();
    const listener = createPgListener({ client });
    const ctrl = new AbortController();
    const states: LiveState<number>[] = [];
    const done = (async () => {
      for await (const s of live(listener.channel("items_changes"), { signal: ctrl.signal })) states.push(s);
    })();
    await settle();
    client.fail(new Error("connection lost"));
    await settle();
    ctrl.abort();
    await done;
    expect(states.at(-1)).toEqual({ status: "error", error: { message: "connection lost" }, value: 0 });
  });
});
