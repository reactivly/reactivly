// Release helper for .github/workflows/release.yml.
//   node scripts/release-info.mjs          → GitHub outputs: version, tag, publish (true when this version is neither
//                                            tagged nor on npm)
//   node scripts/release-info.mjs --notes  → the CHANGELOG section of this version, as release notes, with a link
//                                            to every change since the previous version on npm
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = join(root, "packages", "reactivly");
const { name, version, repository } = JSON.parse(
  readFileSync(join(pkgDir, "package.json"), "utf8"),
);
const tag = `v${version}`;

const npm = (args) =>
  execFileSync("npm", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });

/** The highest stable version on npm below this one, or undefined. */
function previousVersion() {
  const parse = (v) => v.split(".").map(Number);
  const below = (a, b) => {
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  };
  const current = parse(version);
  const versions = [].concat(
    JSON.parse(npm(["view", name, "versions", "--json"])),
  );
  return versions
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && below(parse(v), current))
    .sort((a, b) => (below(parse(a), parse(b)) ? -1 : 1))
    .at(-1);
}

if (process.argv.includes("--notes")) {
  const changelog = join(pkgDir, "CHANGELOG.md");
  const text = existsSync(changelog)
    ? readFileSync(changelog, "utf8").replace(/\r\n/g, "\n")
    : "";
  // Changesets writes "## X.Y.Z" headings; take the section of this version.
  const start = text.indexOf(`\n## ${version}\n`);
  let notes = "";
  if (start !== -1) {
    const body = text.slice(start + `\n## ${version}\n`.length);
    const next = body.search(/\n## \d/);
    notes = (next === -1 ? body : body.slice(0, next)).trim();
  }
  const repo = String(repository?.url ?? "")
    .replace(/^git\+/, "")
    .replace(/\.git$/, "");
  const previous = previousVersion();
  const links = [`npm: https://www.npmjs.com/package/${name}/v/${version}`];
  if (previous && repo)
    links.push(
      `All changes since ${previous}: ${repo}/compare/v${previous}...${tag}`,
    );
  console.log(`${notes || `Release ${version}.`}\n\n${links.join("\n")}`);
} else {
  // The tag is created right after publishing, and is visible at once; npm can take minutes to
  // show a new version, and a push in between would try to publish it again.
  const tagged =
    execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
      encoding: "utf8",
    }).trim() !== "";
  let published = tagged;
  if (!published)
    try {
      const out = npm(["view", `${name}@${version}`, "version"]);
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
