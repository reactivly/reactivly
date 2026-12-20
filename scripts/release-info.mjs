// Release helper for .github/workflows/release.yml.
//   node scripts/release-info.mjs          → GitHub outputs: version, tag, publish (true when this version is not on npm)
//   node scripts/release-info.mjs --notes  → the CHANGELOG section of this version, as release notes
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "packages", "reactivly");
const { name, version } = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const tag = `v${version}`;

if (process.argv.includes("--notes")) {
  const changelog = join(pkgDir, "CHANGELOG.md");
  const text = existsSync(changelog) ? readFileSync(changelog, "utf8").replace(/\r\n/g, "\n") : "";
  // Changesets writes "## X.Y.Z" headings; take the section of this version.
  const start = text.indexOf(`\n## ${version}\n`);
  let notes = "";
  if (start !== -1) {
    const body = text.slice(start + `\n## ${version}\n`.length);
    const next = body.search(/\n## \d/);
    notes = (next === -1 ? body : body.slice(0, next)).trim();
  }
  console.log(`${notes || `Release ${version}.`}\n\nnpm: https://www.npmjs.com/package/${name}/v/${version}`);
} else {
  let published = false;
  try {
    const out = execFileSync("npm", ["view", `${name}@${version}`, "version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    published = out.trim() === version;
  } catch (err) {
    // E404: this version (or the package) does not exist yet. Anything else (network…) must not
    // be mistaken for "not published".
    if (!/E404/.test(String(err.stderr ?? err.message))) throw err;
  }
  console.log(`version=${version}`);
  console.log(`tag=${tag}`);
  console.log(`publish=${!published}`);
}
