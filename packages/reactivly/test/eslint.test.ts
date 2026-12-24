import { describe, expect, it } from "vitest";
import { Linter } from "eslint";
import reactivly from "../src/eslint/index.js";

const lint = (code: string) =>
  new Linter({ configType: "flat" })
    .verify(code, [
      { languageOptions: { ecmaVersion: "latest", sourceType: "module" } },
      reactivly.configs.recommended as Linter.Config,
    ])
    .map((m) => m.ruleId);

describe("reactivly/live-query-at-module-level", () => {
  it("accepts a live query declared at module level", () => {
    expect(
      lint(`import { createLiveQuery } from "@reactivly/core";
            export const posts = createLiveQuery(async (min) => min);`),
    ).toEqual([]);
  });

  it("reports a live query declared in a function, aliased or not", () => {
    expect(
      lint(`import { createLiveQuery as q } from "@reactivly/core";
            function createSession() { return createRoot(() => ({ posts: q(async () => 1) })); }`),
    ).toEqual(["reactivly/live-query-at-module-level"]);
  });

  it("ignores a createLiveQuery that does not come from @reactivly/core", () => {
    expect(lint(`const f = () => createLiveQuery(1);`)).toEqual([]);
  });
});

describe("reactivly/no-read-after-await", () => {
  const head = `import { createLiveQuery, live } from "@reactivly/core";
    import { createMemo, createSignal, untrack } from "@solidjs/signals";
    import { posts$, helper } from "./state";
    const items = listener.table(table);
    const [min, setMin] = createSignal(0);
    const other = createLiveQuery(async (id) => id);
  `;
  const messages = (code: string, options?: unknown) =>
    new Linter({ configType: "flat" })
      .verify(head + code, [
        { languageOptions: { ecmaVersion: "latest", sourceType: "module" } },
        reactivly.configs.recommended as Linter.Config,
        ...(options ? [{ rules: { "reactivly/no-read-after-await": ["warn", options] } } as Linter.Config] : []),
      ])
      .map((m) => (m.ruleId === "reactivly/no-read-after-await" && m.severity === 1 ? /'(.+?)'/.exec(m.message)![1] : m.message));

  it.each([
    ["a signal", `createLiveQuery(async () => { await db(); return min(); });`, ["min"]],
    ["a table", `createLiveQuery(async () => { const a = await db(); return db(items(), a); });`, ["items"]],
    ["an imported table", `createLiveQuery(async () => { await db(); return posts$(); });`, ["posts$"]],
    ["another live query", `createLiveQuery(async () => { await db(); return other(3); });`, ["other"]],
    ["a channel read in place", "createLiveQuery(async (u) => { await db(); listener.channel(`c:${u}`)(); });", ["channel(…)"]],
    ["a memo", `createMemo(async () => { await db(); return min(); });`, ["min"]],
    ["in the callback of an array method", `createLiveQuery(async () => (await db()).filter((r) => r.n > min()));`, ["min"]],
    ["an argument after an inner await", `createLiveQuery(async () => run(await db(), min()));`, ["min"]],
    ["after a for await", `createLiveQuery(async () => { for await (const x of db()) min(); });`, ["min"]],
    ["after an if", `createLiveQuery(async (a) => { if (a) await db(); return min(); });`, ["min"]],
    ["declared below", `createLiveQuery(async () => { await db(); return late(); }); const late = createMemo(() => 1);`, ["late"]],
  ])("reports %s", (_, code, expected) => {
    expect(messages(code)).toEqual(expected);
  });

  it.each([
    ["reads before the await", `createLiveQuery(async () => { const m = min(); return await db(items(), m); });`],
    ["what the await waits for", `createLiveQuery(async () => (await db(min())).length);`],
    ["the other branch", `createLiveQuery(async (a) => { if (a) { return (await db()).x; } else { return min(); } });`],
    ["the other branch of a ternary", `createLiveQuery(async (a) => a ? await db() : min());`],
    ["a branch that returned", `createLiveQuery(async (a) => { if (a) { await db(); return 1; } return min(); });`],
    ["untrack", `createLiveQuery(async () => { await db(); return untrack(() => min()); });`],
    ["a function called later", `createLiveQuery(async () => { await db(); setTimeout(() => min()); });`],
    ["an await in a nested function", `createLiveQuery(async () => { void (async () => { await db(); })(); return min(); });`],
    ["another async function", `async function f() { await db(); return min(); }`],
    ["other calls", `createLiveQuery(async () => { await db(); return helper(); });`],
  ])("accepts %s", (_, code) => {
    expect(messages(code)).toEqual([]);
  });

  it("knows the accessors named in its options", () => {
    const code = `createLiveQuery(async () => { await db(); return helper(); });`;
    expect(messages(code, { accessors: ["helper"] })).toEqual(["helper"]);
  });
});
