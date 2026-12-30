// Checks the published shape of `@reactivly/core` (PLAN.md §6):
// 1. publint + arethetypeswrong on the packed tarball;
// 2. import graph of each built entry: no barrel, no forbidden specifiers;
// 3. a clean install of the tarball WITHOUT optional peers can import the entries that don't need them.
// Run after `pnpm --filter @reactivly/core build`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "packages", "reactivly");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const isWin = process.platform === "win32";
let failed = false;

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: "pipe", encoding: "utf8", shell: isWin });
const step = (name, fn) => {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    failed = true;
    console.error(`✗ ${name}\n${err.stdout ?? ""}${err.stderr ?? ""}${err.stdout || err.stderr ? "" : err.message}`);
  }
};

// Forbidden bare specifiers per entry (relative imports are followed).
const NODE = /^node:|^(fs|path|os|events|stream|net|tls|http|https|child_process)(\/|$)/;
const rules = {
  ".": { forbid: [NODE, /^pg$/, /^drizzle-orm/, /^react/, /^vue/], files: [/\/(pg|fs|sqlite|mysql|eslint|client|react|vue|shared)\//] },
  // pg, sqlite and mysql may use the adapters' shared code (dist/shared), which only depends on Solid.
  "./pg": { forbid: [/^react/, /^vue/, /^drizzle-orm/], files: [/\/(fs|sqlite|mysql|react|vue|core)\//] },
  // sqlite takes a query function: no driver, no peer.
  "./sqlite": { forbid: [/^pg$/, /^react/, /^vue/, /^drizzle-orm/, /^better-sqlite3/, /^node:sqlite/, /^@libsql/], files: [/\/(pg|fs|mysql|react|vue|core)\//] },
  // mysql: triggers mode takes a query function; binlog mode loads the optional peer @vlasky/zongji on demand.
  "./mysql": { forbid: [NODE, /^pg$/, /^react/, /^vue/, /^drizzle-orm/, /^mysql2/, /^@vlasky\/zongji/], files: [/\/(pg|fs|sqlite|react|vue|core)\//] },
  "./fs": { forbid: [/^pg$/, /^drizzle-orm/, /^react/, /^vue/], files: [/\/(pg|sqlite|mysql|react|vue)\//, /\/shared\/tables/] },
  "./react": { forbid: [NODE, /^pg$/, /^drizzle-orm/, /^vue/], files: [/\/(pg|fs|sqlite|mysql|vue|core|shared)\//] },
  // The ESLint plugin imports nothing.
  "./eslint": { forbid: [/./], files: [/\/(core|pg|fs|sqlite|mysql|client|react|vue|shared)\//] },
  // The devtools: the others report to a global. Nothing imported at run time.
  "./devtools": { forbid: [/./], files: [/\/(core|pg|fs|sqlite|mysql|client|react|vue|shared|testing|eslint)\//] },
  // Client sub-paths: no Node, no Solid, nothing from the core at run time (react and vue may use client).
  "./client": { forbid: [/./], files: [/\/(core|pg|fs|sqlite|mysql|eslint|react|vue|shared)\//] },
  // Test tools: the core, the client and the shared code. No other entry may import them.
  "./testing": { forbid: [/^(?!@solidjs\/signals$)/], files: [/\/(pg|fs|sqlite|mysql|eslint|react|vue)\//] },
  "./vue": { forbid: [NODE, /^pg$/, /^drizzle-orm/, /^react/, /^@solidjs\/signals/], files: [/\/(pg|fs|sqlite|mysql|eslint|react|core|shared)\//] },
};

const importRe = /(?:import|export)\s*(?:[^'"]*?\sfrom\s*)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
function graph(entryFile) {
  const files = new Set();
  const bare = new Set();
  const visit = (file) => {
    if (files.has(file)) return;
    files.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(importRe)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      else bare.add(spec);
    }
  };
  visit(entryFile);
  return { files: [...files].map((f) => f.slice(pkgDir.length).replace(/\\/g, "/")), bare: [...bare] };
}

step("import graph of each entry", () => {
  const problems = [];
  for (const [entry, target] of Object.entries(pkg.exports)) {
    if (typeof target === "string") continue; // ./package.json
    const rule = rules[entry];
    if (!rule) throw new Error(`No isolation rule for entry "${entry}" in scripts/check-package.mjs`);
    const { files, bare } = graph(join(pkgDir, target.default));
    for (const spec of bare)
      if (rule.forbid.some((re) => re.test(spec))) problems.push(`${entry} imports "${spec}"`);
    if (entry !== "./testing" && files.some((file) => file.includes("/testing/"))) problems.push(`${entry} reaches the test tools`);
    for (const file of files)
      if (rule.files.some((re) => re.test(file))) problems.push(`${entry} reaches ${file}`);
  }
  if (problems.length) throw new Error(problems.join("\n"));
});

step('"sideEffects": false', () => {
  if (pkg.sideEffects !== false) throw new Error(`sideEffects is ${JSON.stringify(pkg.sideEffects)}`);
});

const work = mkdtempSync(join(tmpdir(), "reactivly-check-"));
try {
  const tarball = run("pnpm", ["pack", "--pack-destination", work], pkgDir).trim().split(/\r?\n/).pop();

  step("publint", () => run("pnpm", ["exec", "publint", "run", tarball, "--strict"], pkgDir));
  step("arethetypeswrong (ESM only)", () =>
    run("pnpm", ["exec", "attw", tarball, "--profile", "esm-only"], pkgDir)
  );

  step("clean install without optional peers", () => {
    const app = join(work, "app");
    mkdirSync(app);
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "app", private: true, type: "module" }));
    const solid = pkg.peerDependencies["@solidjs/signals"];
    run("npm", ["install", "--no-audit", "--no-fund", "--omit=peer", tarball, `@solidjs/signals@${solid}`], app);
    for (const peer of Object.keys(pkg.peerDependenciesMeta ?? {}))
      if (existsSync(join(app, "node_modules", peer))) throw new Error(`optional peer "${peer}" was installed`);

    writeFileSync(
      join(app, "check.mjs"),
      `import { live } from "${pkg.name}";
       import { watchFile } from "${pkg.name}/fs";
       import { createSqliteListener } from "${pkg.name}/sqlite";
       import { createMysqlListener } from "${pkg.name}/mysql";
       import reactivly from "${pkg.name}/eslint";
       import { applyLiveUpdate, liveStates } from "${pkg.name}/client";
       import { createTestSource, watchLive } from "${pkg.name}/testing";
       import { enableDevtools } from "${pkg.name}/devtools";
       if (typeof reactivly.configs.recommended !== "object") throw new Error("bad eslint plugin");
       if ([live, watchFile, createSqliteListener, createMysqlListener, applyLiveUpdate, liveStates, createTestSource, watchLive, enableDevtools].some((f) => typeof f !== "function")) throw new Error("bad exports");
       let pgFailed = false;
       try { await import("@reactivly/core/pg"); } catch (e) { pgFailed = /pg/.test(String(e)); }
       if (!pgFailed) throw new Error("${pkg.name}/pg should require the pg peer");
       let reactFailed = false;
       try { await import("@reactivly/core/react"); } catch (e) { reactFailed = /'react'/.test(String(e)); }
       if (!reactFailed) throw new Error("${pkg.name}/react should require the react peer");
       console.log("ok");`
    );
    const out = run("node", ["check.mjs"], app);
    if (!out.includes("ok")) throw new Error(out);
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failed) process.exit(1);
