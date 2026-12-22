import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("scripts/export-open-source.mjs");
test("exports a reviewed commit with modes and rejects private material and symlinks", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-export-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  for (const name of ["LICENSE", "README.md", "package.json", "pnpm-lock.yaml"])
    writeFileSync(join(repo, name), "fixture\n");
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts/run.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(repo, "scripts/run.sh"), 0o755);
  writeFileSync(join(repo, "private.txt"), "not exported");
  mkdirSync(join(repo, "apps/web"), { recursive: true });
  mkdirSync(join(repo, "plugins/jai/context"), { recursive: true });
  writeFileSync(join(repo, "apps/web/index.html"), "site source");
  mkdirSync(join(repo, ".agents/skills/demo"), { recursive: true });
  writeFileSync(join(repo, ".agents/skills/demo/SKILL.md"), "skill source");
  writeFileSync(join(repo, "plugins/jai/context/plugin.json"), "plugin source");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const run = (target) =>
    spawnSync(process.execPath, [script, "HEAD", target], { cwd: repo, encoding: "utf8" });
  const target = join(dir, "out");
  assert.equal(run(target).status, 0);
  assert.equal(statSync(join(target, "scripts/run.sh")).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(target, "README.md"), "utf8"), "fixture\n");
  assert.equal(readFileSync(join(target, "apps/web/index.html"), "utf8"), "site source");
  assert.equal(
    readFileSync(join(target, "plugins/jai/context/plugin.json"), "utf8"),
    "plugin source",
  );
  assert.equal(readFileSync(join(target, ".agents/skills/demo/SKILL.md"), "utf8"), "skill source");
  assert.notEqual(run(target).status, 0);
  writeFileSync(join(repo, "scripts/private.txt"), "/Users/example/secret\n");
  git("add", ".");
  git("commit", "-qm", "private fixture");
  const privateResult = run(join(dir, "private"));
  assert.notEqual(privateResult.status, 0);
  assert.doesNotMatch(privateResult.stderr, /\/Users\/example\/secret/);
  git("rm", "-q", "scripts/private.txt");
  symlinkSync("../README.md", join(repo, "scripts/link"));
  git("add", ".");
  git("commit", "-qm", "symlink fixture");
  assert.match(run(join(dir, "link")).stderr, /symlink/);
});
