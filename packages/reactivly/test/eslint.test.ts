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

  it.each([
    ["exported by a file of the application", `import { createLiveQuery } from "./reactivly";`, "createLiveQuery"],
    ["aliased", `import { createLiveQuery as q } from "./reactivly";`, "q"],
    ["in the same file", `import { createReactivly } from "@reactivly/core"; const { createLiveQuery: q } = createReactivly();`, "q"],
    ["as a property", `import { app } from "./reactivly";`, "app.createLiveQuery"],
    ["as a property between quotes", `import { app } from "./reactivly";`, `app["createLiveQuery"]`],
  ])("knows that of createReactivly, %s", (_, head, name) => {
    expect(lint(`${head} export const posts = ${name}(async () => 1);`)).toEqual([]);
    expect(lint(`${head} const session = () => ${name}(async () => 1);`)).toEqual(["reactivly/live-query-at-module-level"]);
    const late = `const [n] = createSignal(0); const other = ${name}(async () => 1);
      ${name}(async () => { await db(); return n() + other(); });`;
    expect(lint(`import { createSignal } from "@solidjs/signals"; ${head} ${late}`)).toEqual([
      "reactivly/no-read-after-await",
      "reactivly/no-read-after-await",
    ]);
  });

  it("knows an alias that has a default value", () => {
    const head = `const { createLiveQuery: q = other } = app;`;
    expect(lint(`${head} const session = () => q(async () => 1);`)).toEqual(["reactivly/live-query-at-module-level"]);
    expect(lint(`${head} const a = q(async () => 1); q(async () => { await db(); return a(); });`)).toEqual([
      "reactivly/no-read-after-await",
    ]);
  });

  it("ignores private methods of the same name", () => {
    expect(
      lint(`class A {
              #createLiveQuery() {} #table() {}
              m() { const a = this.#createLiveQuery(), b = this.#table(); return memo(async () => { await db(); return a() + b(); }); }
            }
            import { createMemo as memo } from "@solidjs/signals";`),
    ).toEqual([]);
  });

  it("knows the accessors of a function imported at the end of the file", () => {
    const code = `const a = q(async () => 1); q(async () => { await db(); return a(); });`;
    const head = `import { createLiveQuery as q } from "./reactivly";`;
    expect(lint(`${head} ${code}`)).toEqual(["reactivly/no-read-after-await"]);
    expect(lint(`${code} ${head}`)).toEqual(["reactivly/no-read-after-await"]);
  });

  it("knows a name declared after the function that uses it", () => {
    expect(lint(`const session = () => q(async () => 1); const { createLiveQuery: q } = createReactivly();`)).toEqual([
      "reactivly/live-query-at-module-level",
    ]);
  });

  it.each([
    ["a computed property", `const createLiveQuery = "run"; const f = () => app[createLiveQuery](1);`],
    ["a computed destructuring", `const createLiveQuery = "run"; const { [createLiveQuery]: q } = app; const f = () => q(1);`],
    ["the same name in another function", `function a(app) { const { createLiveQuery: q } = app; } function b(q) { return q(1); }`],
    ["a parameter with the name of the import", `import { createLiveQuery } from "./reactivly"; const f = (createLiveQuery) => createLiveQuery(1);`],
  ])("ignores %s", (_, code) => {
    expect(lint(code)).toEqual([]);
  });

  it("ignores a createLiveQuery that is neither imported nor destructured", () => {
    expect(lint(`const f = () => createLiveQuery(1);`)).toEqual([]);
  });
});

describe("reactivly/no-read-after-await", () => {
  const head = `import { createLiveQuery, createLiveTask, live } from "@reactivly/core";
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
    ["what a for await goes through, after an await in it", `createLiveQuery(async () => { for await (const x of other(await db())) helper(x); });`, ["other"]],
    ["in reduceRight and findLastIndex", `createLiveQuery(async () => { await db(); [1].reduceRight(() => min()); [1].findLastIndex(() => posts$()); });`, ["min", "posts$"]],
    ["a case reached through another", `createLiveQuery(async (a) => { switch (a) { case 1: await db(); case 2: helper(); case 3: min(); break; } });`, ["min"]],
    ["after a switch", `createLiveQuery(async (a) => { switch (a) { case 1: await db(); break; } min(); });`, ["min"]],
    ["after a catch that goes on", `createLiveQuery(async (a) => { try { if (a) { await db(); return 1; } } catch {} return min(); });`, ["min"]],
    ["a default value of a for await", `createLiveQuery(async () => { for await (const { value = min() } of [{}]) helper(value); });`, ["min"]],
    ["another value at each turn of a loop", `createLiveQuery(async () => { for (const id of ids) { other(id); await db(); } });`, ["other"]],
    ["another channel at each turn", "createLiveQuery(async () => { for (let i = 0; i < 2; i++) { const n = i; listener.channel(`c:${n}`)(); await db(); } });", ["channel(…)"]],
    ["a loop that goes on after a failure", `createLiveQuery(async () => { for (const id of ids) { try { other(id); if (id) return await db(); } catch {} } });`, ["other"]],
    ["after an if", `createLiveQuery(async (a) => { if (a) await db(); return min(); });`, ["min"]],
    ["in a finally, after a branch that returned", `createLiveQuery(async (a) => { try { if (a) { await db(); return 1; } } finally { min(); } });`, ["min"]],
    ["in a catch", `createLiveQuery(async (a) => { try { if (a) { await db(); throw 1; } } catch { min(); } });`, ["min"]],
    ["called with what an await gives", `createLiveQuery(async () => other(await db()));`, ["other"]],
    ["a channel named by an await", `createLiveQuery(async () => listener.channel(await db())());`, ["channel(…)"]],
    ["after the await of an async callback, in it", `createLiveQuery(async () => Promise.all(ids.map(async (id) => { await db(id); return min(); })));`, ["min"]],
    ["declared below", `createLiveQuery(async () => { await db(); return late(); }); const late = createMemo(() => 1);`, ["late"]],
  ])("reports %s", (_, code, expected) => {
    expect(messages(code)).toEqual(expected);
  });

  it.each([
    ["the action of a live task, which follows nothing", `createLiveTask(posts$, async () => { await db(); return min() + posts$(); }, { retry: true });`],
    ["reads before the await", `createLiveQuery(async () => { const m = min(); return await db(items(), m); });`],
    ["what the await waits for", `createLiveQuery(async () => (await db(min())).length);`],
    ["the other branch", `createLiveQuery(async (a) => { if (a) { return (await db()).x; } else { return min(); } });`],
    ["the other branch of a ternary", `createLiveQuery(async (a) => a ? await db() : min());`],
    ["a branch that returned", `createLiveQuery(async (a) => { if (a) { await db(); return 1; } return min(); });`],
    ["after an async callback that waits", `createLiveQuery(async () => { const jobs = ids.map(async (id) => { await db(id); }); const m = min(); return [m, await Promise.all(jobs)]; });`],
    ["another variable of the same name", `createLiveQuery(async () => { const min = () => 1; await db(); return min(); });`],
    ["a parameter of the same name", `createLiveQuery(async (min) => { await db(); return min(); });`],
    ["a primitive of the same name", `function f(createMemo) { createMemo(async () => { await db(); return min(); }); }`],
    ["an accessor called by the argument of an await", `createLiveQuery(async () => await db(other(min())));`],
    ["the start of a try, read before", `createLiveQuery(async () => { try { min(); await db(); } finally { helper(); } });`],
    ["what a for await goes through", `createLiveQuery(async () => { for await (const x of min()) helper(x); });`],
    ["a case after a break", `createLiveQuery(async (a) => { switch (a) { case 1: await db(); break; case 2: return min(); } });`],
    ["a case after a return", `createLiveQuery(async (a) => { switch (a) { case 1: { return await db(); } default: return min(); } });`],
    ["after a try that returned, whose catch does too", `createLiveQuery(async (a) => { if (a) { try { return await db(); } catch { return 1; } } return min(); });`],
    ["the same signal at each turn of a loop: the first one tracks it", `createLiveQuery(async () => { for (let i = 0; i < 2; i++) { min(); await db(); } });`],
    ["the same arguments at each turn", `createLiveQuery(async (a) => { while (true) { other(a); await db(); } });`],
    ["a loop left after its await", `createLiveQuery(async () => { for (const id of ids) { other(id); if (id) { await db(); break; } } });`],
    ["a loop that returns", `createLiveQuery(async () => { for (const id of ids) { other(id); return await db(); } });`],
    ["reads in a loop, then an await", `createLiveQuery(async () => { for (const id of ids) other(id); await db(); });`],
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
