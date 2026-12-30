// @ts-check
import tseslint from "typescript-eslint";

const NODE = ["node:*", "fs", "fs/*", "path", "os", "events", "stream", "net", "tls", "http", "https", "child_process"];

/** Isolation rules: each sub-path only pays for what it imports. See PLAN.md §6. */
const restrict = (patterns) => ({
  "@typescript-eslint/no-restricted-imports": ["error", { patterns }],
});

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "examples/**", "bench/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["packages/reactivly/src/**/*.ts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    // Core (entry `@reactivly/core`): no barrel to sub-paths, no Node, no optional peers.
    files: ["packages/reactivly/src/index.ts", "packages/reactivly/src/core/**/*.ts"],
    rules: restrict([
      { group: ["**/pg", "**/pg/**", "**/fs", "**/fs/**", "**/client", "**/client/**", "**/react", "**/react/**", "**/vue", "**/vue/**", "**/sqlite", "**/sqlite/**", "**/mysql", "**/mysql/**", "**/eslint", "**/eslint/**", "**/shared/**"], message: "The core must not import a sub-path (no barrel), nor the adapters' shared code." },
      { group: NODE, message: "The core must stay runtime-agnostic: no Node built-ins." },
      { group: ["pg", "drizzle-orm", "drizzle-orm/*", "react", "vue"], message: "Optional peers belong to their own sub-path." },
    ]),
  },
  {
    // Internal code shared by the database adapters: a leaf, runtime-agnostic, no driver.
    files: ["packages/reactivly/src/shared/**/*.ts"],
    rules: restrict([
      { group: ["../core", "../core/**", "../index", "../index.js", "../pg", "../pg/**", "../fs", "../fs/**", "../sqlite", "../sqlite/**", "../mysql", "../mysql/**", "../client", "../client/**", "../react", "../react/**", "../vue", "../vue/**"], message: "Shared code must not import an entry or a sub-path." },
      { group: NODE, message: "Shared code must stay runtime-agnostic: no Node built-ins." },
      { group: ["pg", "mysql2", "mysql2/*", "@vlasky/zongji", "drizzle-orm", "drizzle-orm/*", "react", "vue"], message: "Shared code must not depend on a driver or a peer." },
    ]),
  },
  {
    files: ["packages/reactivly/src/pg/**/*.ts"],
    rules: restrict([
      { group: ["../fs", "../fs/**", "../sqlite", "../sqlite/**", "../mysql", "../mysql/**", "../react", "../react/**", "../vue", "../vue/**"], message: "Sub-paths must not import each other." },
      { group: ["react", "vue", "drizzle-orm", "drizzle-orm/*"], message: "Not a dependency of @reactivly/core/pg." },
    ]),
  },
  {
    files: ["packages/reactivly/src/sqlite/**/*.ts"],
    rules: restrict([
      { group: ["../pg", "../pg/**", "../fs", "../fs/**", "../react", "../react/**", "../vue", "../vue/**"], message: "Sub-paths must not import each other." },
      { group: ["pg", "react", "vue", "drizzle-orm", "drizzle-orm/*", "better-sqlite3", "node:sqlite", "@libsql/*"], message: "@reactivly/core/sqlite takes a query function: it imports no driver." },
    ]),
  },
  {
    files: ["packages/reactivly/src/mysql/**/*.ts"],
    rules: restrict([
      { group: ["../pg", "../pg/**", "../fs", "../fs/**", "../sqlite", "../sqlite/**", "../react", "../react/**", "../vue", "../vue/**"], message: "Sub-paths must not import each other." },
      { group: [...NODE, "pg", "react", "vue", "drizzle-orm", "drizzle-orm/*", "mysql2", "mysql2/*", "@vlasky/zongji"], message: "@reactivly/core/mysql imports no driver: triggers mode takes a query function, binlog mode loads @vlasky/zongji on demand." },
    ]),
  },
  {
    files: ["packages/reactivly/src/fs/**/*.ts"],
    rules: restrict([
      { group: ["../pg", "../pg/**", "../sqlite", "../sqlite/**", "../mysql", "../mysql/**", "../react", "../react/**", "../vue", "../vue/**", "../shared/tables", "../shared/tables.js"], message: "Sub-paths must not import each other (fs only uses the shared retry helper)." },
      { group: ["pg", "drizzle-orm", "drizzle-orm/*", "react", "vue"], message: "Not a dependency of @reactivly/core/fs." },
    ]),
  },
  {
    // Test tools: the core, the client and the adapters' shared code, but no adapter, no test runner.
    files: ["packages/reactivly/src/testing/**/*.ts"],
    rules: restrict([
      { group: ["../pg", "../pg/**", "../fs", "../fs/**", "../sqlite", "../sqlite/**", "../mysql", "../mysql/**", "../eslint", "../eslint/**", "../react", "../react/**", "../vue", "../vue/**", "../core/**"], message: "Test tools only use the entry, the client and the shared code." },
      { group: [...NODE, "pg", "react", "vue", "drizzle-orm", "drizzle-orm/*", "vitest", "@vlasky/zongji"], message: "@reactivly/core/testing only needs Solid." },
    ]),
  },
  {
    // The devtools: the other entries report to a global, they do not import each other.
    files: ["packages/reactivly/src/devtools/**/*.ts"],
    rules: restrict([
      { group: ["*", "**", "../*", "../**", "./*"], allowTypeImports: true, message: "@reactivly/core/devtools only imports types." },
    ]),
  },
  {
    // The ESLint plugin: loaded by ESLint, it imports nothing at all.
    files: ["packages/reactivly/src/eslint/**/*.ts"],
    rules: restrict([
      { group: ["*", "**", "../*", "../**", "./*"], message: "@reactivly/core/eslint has no import: ESLint passes the AST." },
    ]),
  },
  {
    // Client sub-paths: browser code, only *types* from the core. `client` (applying what
    // `live` emits) has no dependency at all; `react` and `vue` build on it.
    files: ["packages/reactivly/src/client/**/*.ts"],
    rules: restrict([
      { group: ["../core", "../core/**", "../index", "../index.js"], allowTypeImports: true, message: "Client sub-paths may only import types from the core." },
      { regex: "^(?!\\./|\\.\\./core/|\\.\\./index(\\.js)?$)", message: "@reactivly/core/client has no dependency and imports no other sub-path." },
    ]),
  },
  {
    files: ["packages/reactivly/src/react/**/*.ts", "packages/reactivly/src/react/**/*.tsx", "packages/reactivly/src/vue/**/*.ts"],
    rules: restrict([
      { group: ["../core", "../core/**", "../index", "../index.js"], allowTypeImports: true, message: "Client sub-paths may only import types from the core." },
      { group: ["../pg", "../pg/**", "../fs", "../fs/**", "../sqlite", "../sqlite/**", "../mysql", "../mysql/**", "../shared", "../shared/**", "../eslint", "../eslint/**", "../react", "../react/**", "../vue", "../vue/**"], message: "Sub-paths must not import each other (react and vue may use client)." },
      { group: [...NODE, "pg", "drizzle-orm", "drizzle-orm/*", "@solidjs/signals"], message: "Client code must not depend on Node, Solid or server peers." },
    ]),
  }
);
