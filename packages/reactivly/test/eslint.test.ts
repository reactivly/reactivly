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
