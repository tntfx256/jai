import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

// Export a reviewed commit without its Git history. The caller reviews the result before publication.
const [revision, destination] = process.argv.slice(2);
if (!revision || !destination || !isAbsolute(destination))
  throw new Error("Usage: node scripts/export-open-source.mjs <commit> <absolute-new-directory>");
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const target = resolve(destination);
if (target === root || target.startsWith(root + sep) || existsSync(target))
  throw new Error("Destination must be a new directory outside the source checkout.");
const commit = execFileSync("git", ["rev-parse", "--verify", `${revision}^{commit}`], {
  encoding: "utf8",
}).trim();
const names = execFileSync("git", ["ls-tree", "-rz", "--full-tree", commit], {
  encoding: "utf8",
})
  .split("\0")
  .filter(Boolean);
const rootFiles = new Set([
  ".env.example",
  ".gitignore",
  ".lintstagedrc.json",
  ".nvmrc",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "LICENSE",
  "NOTICE",
  "AGENTS.md",
  "README.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "SECURITY.md",
  "SUPPORT.md",
  "PRIVACY.md",
  "ROADMAP.md",
  "CHANGELOG.md",
  "GOVERNANCE.md",
  "THIRD_PARTY_NOTICES.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
]);
const include = (name) =>
  rootFiles.has(name) ||
  /^(apps|packages|scripts|third_party|examples)\//.test(name) ||
  /^\.github\/(workflows|ISSUE_TEMPLATE)\//.test(name) ||
  name === ".github/pull_request_template.md" ||
  name === ".github/dependabot.yml" ||
  name === ".githooks/pre-commit" ||
  /^docs\/public\//.test(name) ||
  /^docs\/design\/(src|test)\//.test(name) ||
  ["docs/design/build.mjs", "docs/design/index.dc.html", "docs/phone-node-surface.json"].includes(
    name,
  );
const entries = names.map((entry) => {
  const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(entry);
  if (!match) throw new Error("Unable to parse tracked file metadata.");
  return { mode: match[1], type: match[2], hash: match[3], name: match[4] };
});
const selected = entries.filter(({ name }) => include(name) && !name.startsWith("apps/web/"));
if (selected.some((entry) => entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)))
  throw new Error("The export includes a symlink or unsupported Git object.");
for (const required of ["LICENSE", "README.md", "package.json", "pnpm-lock.yaml"]) {
  if (!selected.some(({ name }) => name === required))
    throw new Error(`Reviewed commit is missing ${required}.`);
}
// Scan before writing any files. Values are never printed in the error.
const forbidden = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/,
  /\b(?:sk-proj-|sk-live-)[A-Za-z0-9_-]{20,}\b/,
];
const material = selected.map((entry) => {
  const bytes = execFileSync("git", ["cat-file", "blob", entry.hash], {
    maxBuffer: 100 * 1024 * 1024,
  });
  // Reject binary assets that contain obvious textual secret patterns as well.
  const text = bytes.toString("utf8");
  const fixture =
    /(?:^|\/)(?:test|tests)\//.test(entry.name) || entry.name.startsWith("docs/design/");
  const fixtureUsers = new Set(["n", "test", "someone", "me", "a", "x", "example"]);
  const privatePath = [...text.matchAll(/\/Users\/([A-Za-z0-9._-]+)\//g)].some(
    (match) => !fixture || !fixtureUsers.has(match[1]),
  );
  if (privatePath || forbidden.some((pattern) => pattern.test(text)))
    throw new Error(
      `Potential private material in ${entry.name}; inspect locally before exporting.`,
    );
  return { ...entry, bytes };
});
mkdirSync(target, { recursive: false });
try {
  for (const entry of material) {
    const output = join(target, entry.name);
    mkdirSync(resolve(output, ".."), { recursive: true });
    writeFileSync(output, entry.bytes, { mode: entry.mode === "100755" ? 0o755 : 0o644 });
    chmodSync(output, entry.mode === "100755" ? 0o755 : 0o644);
  }
} catch (error) {
  rmSync(target, { recursive: true, force: true });
  throw error;
}
console.log(
  `Exported ${selected.length} files from ${commit} to ${target}. Run a full secrets and personal-data scan and review before publishing.`,
);
