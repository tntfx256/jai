import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { workspaceSkills } from "../../plugins/skills/src/skills.ts";

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
async function put(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const skill = (description) =>
  `---\nname: demo\ndescription: ${description}\n---\nProcedure ${description}\n`;

test("resolves scoped sources, linked worktree fallback and frozen skill reads", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const primary = path.join(home, "projects", "repo"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary, { recursive: true });
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, "AGENTS.md"), "root guide");
  await put(path.join(primary, ".agents/memories/deleted.md"), "tracked target memory");
  await put(path.join(primary, ".gitignore"), ".agents/memories/ignored.md\n");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  await fs.rm(path.join(linked, ".agents/memories/deleted.md"));
  await put(path.join(primary, ".agents/memories/ignored.md"), "ignored target memory");
  await put(path.join(primary, ".agents/memories/untracked.md"), "untracked target memory");
  await put(path.join(home, ".agents/AGENTS.md"), "shared policy");
  await put(path.join(home, "projects/AGENTS.md"), "container policy");
  await put(path.join(home, ".agents/skills/demo/SKILL.md"), skill("shared"));
  await put(path.join(linked, ".agents/skills/demo/SKILL.md"), "broken");
  await put(path.join(linked, "pkg/engine/AGENTS.md"), "engine guide");
  await put(path.join(linked, "pkg/provider/AGENTS.md"), "sibling guide");
  await put(path.join(linked, "pkg/engine/.agents/skills/other/SKILL.md"), skill("engine"));
  await put(path.join(linked, "pkg/engine/.agents/skills/other/ref.md"), "old resource");
  const resolver = createWorkspaceKnowledge({ home });
  const folder = path.join(linked, "pkg/engine");
  const snap = await resolver.snapshot({
    selectSkills: workspaceSkills.select,
    folder,
    focus: "target memory",
  });
  assert.deepEqual(
    snap.guides.map((x) => x.text),
    ["shared policy", "container policy", "root guide", "engine guide"],
  );
  assert.deepEqual(snap.memory.map((x) => path.basename(x.source)).sort(), [
    "ignored.md",
    "untracked.md",
  ]);
  assert.match((await snap.readSkill({ name: "demo" })).content, /malformed/);
  const shared = snap.catalog.find((x) => x.description === "shared");
  assert.match((await snap.readSkill({ name: "demo", source: shared.source })).content, /shared/);
  assert.match((await snap.readSkill({ name: "other", path: "ref.md" })).content, /old resource/);
  await put(path.join(folder, ".agents/skills/other/ref.md"), "new resource");
  assert.match((await snap.readSkill({ name: "other", path: "ref.md" })).content, /old resource/);
  assert.equal((await snap.readSkill({ name: "other", path: "../escape" })).isError, true);
  assert.equal(await resolver.resolveChildFolder(linked, "pkg/engine"), await fs.realpath(folder));
  await assert.rejects(resolver.resolveChildFolder(linked, "../projects"), /relative/);
  assert.equal(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, folder, focus: "nonsense" }))
      .memory.length,
    0,
  );
});

test("pins skill directories, bounds resources, and records malformed sources", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const folder = path.join(home, "project"),
    dir = path.join(folder, ".agents/skills/demo");
  await put(
    path.join(dir, "SKILL.md"),
    "---\nname: demo\ndescription: >\n  Multi line\n  description\n---\nProcedure",
  );
  await put(path.join(dir, "ref.md"), "original");
  await put(path.join(dir, "large.md"), "a".repeat(17000));
  await put(path.join(folder, ".agents/memories/bad.md"), Buffer.from([0xff]));
  const resolver = createWorkspaceKnowledge({ home });
  const snap = await resolver.snapshot({ selectSkills: workspaceSkills.select, folder });
  assert.equal(snap.catalog[0].description, "Multi line description");
  assert.match((await snap.readSkill({ name: "demo" })).content, /Skill procedure:.*sha256:/);
  const [a, b] = await Promise.all([
    snap.readSkill({ name: "demo", path: "ref.md" }),
    snap.readSkill({ name: "demo", path: "ref.md" }),
  ]);
  assert.deepEqual(a, b);
  assert.match(a.content, /Skill resource:.*sha256:.*\n\noriginal/);
  assert.match((await snap.readSkill({ name: "demo", path: "large.md" })).content, /exceeds/);
  assert.equal(snap.sources.find((s) => s.source.endsWith("bad.md")).status, "skipped");
  await fs.rename(dir, dir + "-old");
  await put(path.join(dir, "fresh.md"), "replacement");
  assert.equal((await snap.readSkill({ name: "demo", path: "fresh.md" })).isError, true);
  await fs.rm(folder, { recursive: true });
  await fs.symlink(home, folder);
  await assert.rejects(
    resolver.snapshot({ selectSkills: workspaceSkills.select, folder }),
    /choose it again/,
  );
});

test("rejects a forged worktree pointer and oversized guides", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const primary = path.join(home, "repo"),
    linked = path.join(home, "linked"),
    forged = path.join(home, "forged");
  await fs.mkdir(primary);
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, "file"), "x");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  await fs.mkdir(forged);
  await fs.copyFile(path.join(linked, ".git"), path.join(forged, ".git"));
  const resolver = createWorkspaceKnowledge({ home });
  await assert.rejects(
    resolver.snapshot({ selectSkills: workspaceSkills.select, folder: forged }),
    /Invalid linked worktree/,
  );
  await put(path.join(primary, "AGENTS.md"), "a".repeat(128 * 1024 + 1));
  await assert.rejects(
    resolver.snapshot({ selectSkills: workspaceSkills.select, folder: primary }),
    /AGENTS\.md: Source size 131073 bytes exceeds/,
  );
});

test("matches short memory names and suppresses the home policy shim", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await put(path.join(home, "AGENTS.md"), "Read ~/.agents/AGENTS.md for shared instructions.");
  await put(path.join(home, ".agents/AGENTS.md"), "Shared policy");
  await put(path.join(home, ".agents/memories/CI.md"), "Build status");
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: home,
    focus: "CI",
  });
  assert.deepEqual(
    snap.guides.map((g) => g.text),
    ["Shared policy"],
  );
  assert.equal(snap.memory.length, 1);
});

test("a nested repository attachment keeps surrounding repositories out of scope", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-nested-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const container = path.join(home, "Projects");
  const outer = path.join(container, "outer");
  const nested = path.join(outer, "vendor", "nested");
  await put(path.join(container, "AGENTS.md"), "container guide");
  await put(path.join(outer, "AGENTS.md"), "outside checkout guide");
  await put(path.join(outer, ".agents/memories/widget.md"), "outside widget");
  await put(path.join(nested, "AGENTS.md"), "nested checkout guide");
  git(outer, "init");
  git(nested, "init");
  const resolver = createWorkspaceKnowledge({ home });
  await assert.rejects(
    resolver.resolveChildFolder(outer, path.relative(outer, nested)),
    /same checkout/,
  );
  const snapshot = await resolver.snapshot({
    selectSkills: workspaceSkills.select,
    folder: nested,
    focus: "widget",
  });
  assert.deepEqual(
    snapshot.guides.map((item) => item.text),
    ["container guide", "nested checkout guide"],
  );
  assert.deepEqual(snapshot.memory, []);
});

test("resolves a registered worktree with relative Git metadata", async (t) => {
  const home = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-relative-worktree-")),
  );
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const primary = path.join(home, "primary"),
    linked = path.join(home, "linked");
  await put(path.join(primary, "AGENTS.md"), "linked checkout guide");
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  try {
    git(primary, "worktree", "add", "--relative-paths", "-b", "linked", linked);
  } catch (error) {
    if (String(error.stderr).includes("unknown option")) {
      t.skip("Installed Git uses absolute worktree metadata");
      return;
    }
    throw error;
  }
  const snapshot = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: linked,
  });
  assert.deepEqual(
    snapshot.guides.map((item) => item.text),
    ["linked checkout guide"],
  );
});

test("excludes all enclosing repositories and supports bare worktrees", async (t) => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-nesting-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home"),
    outer = base,
    middle = path.join(home, "middle"),
    inner = path.join(middle, "inner");
  await fs.mkdir(inner, { recursive: true });
  for (const dir of [outer, middle, inner]) git(dir, "init");
  await put(path.join(home, "AGENTS.md"), "excluded home");
  await put(path.join(middle, "AGENTS.md"), "excluded middle");
  await put(path.join(inner, "AGENTS.md"), "inner");
  await put(path.join(home, ".agents/AGENTS.md"), "shared");
  const resolver = createWorkspaceKnowledge({ home });
  assert.deepEqual(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, folder: inner })).guides.map(
      (x) => x.text,
    ),
    ["shared", "inner"],
  );
  const bare = path.join(base, "bare.git"),
    linked = path.join(home, "bare-worktree");
  git(base, "init", "--bare", bare);
  git(bare, "worktree", "add", "--orphan", "-b", "new", linked);
  await put(path.join(linked, "AGENTS.md"), "bare active");
  assert.ok(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, folder: linked })).guides.some(
      (x) => x.text === "bare active",
    ),
  );
});

test("filters fake skills, enforces attributed size, and requires meaningful recall", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-recall-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await put(path.join(home, ".agents/skills/.DS_Store"), "fake");
  await put(path.join(home, ".agents/skills/large/SKILL.md"), skill("large") + "x".repeat(16000));
  await put(path.join(home, ".agents/skills/demo/SKILL.md"), skill("valid"));
  await put(
    path.join(home, ".agents/memories/alpha.md"),
    "common telemetry sensor troubleshooting",
  );
  await put(path.join(home, ".agents/memories/beta.md"), "common unrelated content");
  const resolver = createWorkspaceKnowledge({ home });
  const weak = await resolver.snapshot({ selectSkills: workspaceSkills.select, focus: "common" });
  assert.deepEqual(weak.memory, []);
  assert.equal(
    weak.catalog.some((x) => x.name === ".DS_Store"),
    false,
  );
  assert.match(weak.catalog.find((x) => x.name === "large").error, /16000/);
  assert.equal((await weak.readSkill({ name: "large" })).isError, true);
  await weak.readSkill({ name: "demo" });
  assert.equal(
    weak.sources.find((x) => x.kind === "skill" && x.source.includes("/demo/")).activated,
    true,
  );
  assert.equal(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, focus: "alpha.md" })).memory
      .length,
    1,
  );
  assert.equal(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, focus: "telemetry sensor" }))
      .memory.length,
    1,
  );
});

test("accepts same-directory guide links and backticked home shim", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-links-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await put(path.join(home, ".agents/AGENTS.md"), "shared");
  await put(path.join(home, "AGENTS.md"), "Read `~/.agents/AGENTS.md`.");
  const root = path.join(home, "root");
  await fs.mkdir(root);
  git(root, "init");
  await put(path.join(root, "guide.md"), "linked guide");
  await fs.symlink("guide.md", path.join(root, "AGENTS.md"));
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: root,
  });
  assert.deepEqual(
    snap.guides.map((x) => x.text),
    ["shared", "linked guide"],
  );
});

test("excludes enclosing repositories around a linked checkout primary", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-primary-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const outer = path.join(home, "outer"),
    primary = path.join(outer, "primary"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary, { recursive: true });
  git(outer, "init");
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, "AGENTS.md"), "primary");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  await put(path.join(outer, "AGENTS.md"), "outer forbidden");
  await put(path.join(outer, ".agents/memories/secret.md"), "secret");
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: linked,
    focus: "secret",
  });
  assert.deepEqual(
    snap.guides.map((x) => x.text),
    ["primary"],
  );
  assert.deepEqual(snap.memory, []);
});

test("does not match filename suffixes or generic filler", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-filler-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await put(path.join(home, ".agents/memories/invoice.md"), "what would you like today please");
  const resolver = createWorkspaceKnowledge({ home });
  assert.deepEqual(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, focus: "xinvoice.md" }))
      .memory,
    [],
  );
  assert.deepEqual(
    (
      await resolver.snapshot({
        selectSkills: workspaceSkills.select,
        focus: "what would you like today please",
      })
    ).memory,
    [],
  );
  assert.equal(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select, focus: "invoice.md" })).memory
      .length,
    1,
  );
});

test("ignores a skill symlink to a file without shadowing the shared skill", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-alias-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const root = path.join(home, "project");
  await fs.mkdir(path.join(root, ".agents/skills"), { recursive: true });
  await put(path.join(home, ".agents/skills/demo/SKILL.md"), skill("shared fallback"));
  await put(path.join(root, "ordinary-file"), "not a skill directory");
  await fs.symlink(path.join(root, "ordinary-file"), path.join(root, ".agents/skills/demo"));
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: root,
  });
  assert.equal(snap.catalog.filter((x) => x.name === "demo").length, 1);
  assert.match((await snap.readSkill({ name: "demo" })).content, /shared fallback/);
});

test("linked skill aliases cannot mask shared or untracked primary skills", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-linked-alias-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const primary = path.join(home, "primary"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary);
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, ".agents/skills/tracked/SKILL.md"), skill("tracked primary"));
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  await fs.rm(path.join(linked, ".agents/skills/tracked"), { recursive: true });
  await put(path.join(linked, "ordinary"), "file");
  await fs.symlink(path.join(linked, "ordinary"), path.join(linked, ".agents/skills/tracked"));
  await put(path.join(home, ".agents/skills/tracked/SKILL.md"), skill("shared winner"));
  await put(path.join(primary, ".agents/skills/untracked/SKILL.md"), skill("untracked primary"));
  await fs.symlink(path.join(linked, "ordinary"), path.join(linked, ".agents/skills/untracked"));
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: linked,
  });
  assert.match((await snap.readSkill({ name: "tracked" })).content, /shared winner/);
  assert.match((await snap.readSkill({ name: "untracked" })).content, /untracked primary/);
});

test("recall has one total budget, drops a match well below the best, and every memory is listed for reading on demand", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const long = (topic) =>
    `---\nname: ${topic}\ndescription: What was decided about ${topic} and why.\n---\n\n` +
    `The ${topic} process was agreed by the team. `.repeat(200);
  for (const topic of ["billing", "deploy", "pricing"])
    await put(path.join(home, `.agents/memories/${topic}.md`), long(topic));
  await put(
    path.join(home, ".agents/memories/plain.md"),
    "# Heading line\n\nBody of a memory without frontmatter.",
  );
  const resolver = createWorkspaceKnowledge({ home });
  // Three long memories match "process agreed team": the recalled text is 4,000 characters in total, not 4,000 each.
  const many = await resolver.snapshot({
    selectSkills: workspaceSkills.select,
    focus: "the process agreed by the team",
  });
  assert.equal(many.memory.length, 3);
  assert.ok(many.memory.reduce((n, m) => n + m.text.length, 0) <= 4000);
  assert.ok(many.memory.every((m) => m.text.length >= 1300));
  // A memory named in the request scores far above one that only shares two common words, which is then left out.
  const named = await resolver.snapshot({
    selectSkills: workspaceSkills.select,
    focus: "billing: what process was agreed",
  });
  assert.deepEqual(
    named.memory.map((m) => path.basename(m.source)),
    ["billing.md"],
  );
  assert.equal(named.memory[0].text.length, 4000);
  // Every memory is listed by name with its description (frontmatter, or the first line of text), whatever was recalled,
  // so the list reads the same on every turn.
  assert.deepEqual(
    named.memoryCatalog.map((m) => m.name),
    ["billing", "deploy", "plain", "pricing"],
  );
  assert.deepEqual(many.memoryCatalog, named.memoryCatalog);
  assert.equal(named.memoryCatalog[1].description, "What was decided about deploy and why.");
  assert.equal(named.memoryCatalog[2].description, "Heading line");
  const read = await named.readMemory({ name: "deploy" });
  assert.match(
    read.content,
    /^Workspace memory: .*deploy\.md \(sha256: [a-f0-9]{64}\)\n\n---\nname: deploy/,
  );
  assert.ok(read.content.length <= 16_000);
  assert.ok(named.sources.find((s) => s.source.endsWith("deploy.md")).activated);
  assert.equal((await named.readMemory({ name: "missing" })).isError, true);
  assert.match((await named.readMemory({ name: "Plain.md" })).content, /Body of a memory/);
});

test("the memory catalogue is capped in total, and memory_search finds omitted, multilingual and identifier memories within scope", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-outside-")));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const folder = path.join(home, "repo");
  for (let i = 0; i < 40; i++)
    await put(
      path.join(home, `.agents/memories/note-${String(i).padStart(2, "0")}.md`),
      `---\ndescription: ${"A long description of this note. ".repeat(10)}\n---\nbody ${i}`,
    );
  // Late-alphabet memories omitted from memoryCatalog must still be discoverable via searchMemory.
  await put(
    path.join(home, ".agents/memories/zebra-vault.md"),
    "---\ndescription: Secret rotation schedule.\n---\nRun rotateVaultKeys weekly for production.",
  );
  await put(
    path.join(home, ".agents/memories/zulu-override.md"),
    "Shared version mentioning kubernetes",
  );
  await put(
    path.join(folder, ".agents/memories/zulu-override.md"),
    "Project version mentioning kubernetes",
  );
  await put(
    path.join(home, ".agents/memories/zeynep-tr.md"),
    "---\ndescription: İstanbul dağıtımları.\n---\nÜretim veritabanı yedeklerini kontrol et.",
  );
  await put(
    path.join(home, ".agents/memories/ziba-fa.md"),
    "---\ndescription: تنظیمات استقرار.\n---\nبرنامه\u200cی سرور و بایگانی لاگ.",
  );
  await put(
    path.join(home, ".agents/memories/z-body-only.md"),
    "---\ndescription: Miscellaneous note.\n---\nMentions zebra-vault once in passing.",
  );
  await put(path.join(home, ".agents/memories/ignored.txt"), "zebra-vault in non-markdown file");
  await put(path.join(outside, "secret.md"), "zebra-vault outside workspace");
  await fs.symlink(
    path.join(outside, "secret.md"),
    path.join(folder, ".agents/memories/z-link.md"),
  );

  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder,
    focus: "nothing related",
  });
  assert.equal(snap.memory.length, 0);
  assert.ok(snap.memoryCatalog.length > 5 && snap.memoryCatalog.length < 40);
  assert.ok(snap.memoryCatalog.every((m) => m.description.length <= 150));
  assert.ok(
    snap.memoryCatalog.reduce((n, m) => n + m.name.length + m.description.length + 4, 0) <= 2000,
  );
  assert.ok(snap.memoryCatalogOmitted > 0);
  assert.equal(snap.memoryCatalogTotal, snap.memoryCatalog.length + snap.memoryCatalogOmitted);
  assert.ok(!snap.memoryCatalog.some((m) => m.name === "zebra-vault"));

  const found = snap.searchMemory({ query: "zebra vault rotateVaultKeys" });
  assert.ok(!found.isError);
  assert.match(found.content, /^Workspace memory search results/);
  assert.ok(found.content.indexOf("1. zebra-vault:") < found.content.indexOf("z-body-only"));
  assert.doesNotMatch(found.content, /ignored\.txt|outside workspace|z-link/);
  assert.ok(!snap.sources.find((s) => s.source.endsWith("zebra-vault.md")).activated);
  assert.match((await snap.readMemory({ name: "zebra-vault" })).content, /rotateVaultKeys/);

  assert.match(snap.searchMemory({ query: "vault keys" }).content, /zebra-vault/);
  assert.match(snap.searchMemory({ query: "istanbul dağıtım" }).content, /zeynep-tr/);
  assert.match(snap.searchMemory({ query: "برنامه بايگاني" }).content, /ziba-fa/);
  const scoped = snap.searchMemory({ query: "kubernetes" });
  assert.match(
    scoped.content,
    new RegExp(
      `${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.agents/memories/zulu-override\\.md`,
    ),
  );
  assert.doesNotMatch(
    scoped.content,
    new RegExp(
      `${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.agents/memories/zulu-override\\.md`,
    ),
  );

  assert.match(
    snap.searchMemory({ query: "nonexistenttokenxyz" }).content,
    /^No workspace memory matches/,
  );
  assert.equal(snap.searchMemory({ query: "zebra" }).isError, undefined);
  assert.equal(snap.searchMemory({ query: "   " }).isError, true);
  assert.equal(snap.searchMemory({ query: "!!!" }).isError, undefined);
  assert.match(snap.searchMemory({ query: "!!!" }).content, /^No workspace memory matches/);
});

test("memory_search preserves canonical casing of memory names and descriptions", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-case-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await put(
    path.join(home, ".agents/memories/CI.md"),
    "---\ndescription: GitHub Actions Pipeline.\n---\nRun pnpm check before merge.",
  );
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    focus: "",
  });
  const res = snap.searchMemory({ query: "CI pipeline" });
  assert.match(res.content, /1\. CI: GitHub Actions Pipeline\./);
});

test("memory_search centers accent-folded and late-line excerpts, folds Turkish ı and Persian ى, reuses its index, and supports non-FTS5 fallback", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-edge-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const longPad = "alpha ".repeat(60);
  await put(
    path.join(home, ".agents/memories/cafe-notes.md"),
    `---\ndescription: Coffee spots.\n---\nBest espresso at the café near the harbor.\n${longPad}hiddenMarkerToken near the end of this long paragraph.`,
  );
  await put(
    path.join(home, ".agents/memories/tr-fa.md"),
    "---\ndescription: Turkish and Persian.\n---\nYAZILIM dağıtımı ve IĞDIR ofisi.\nبايگاني پرونده‌ها در سرور.",
  );

  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    focus: "",
  });
  const cafeHit = snap.searchMemory({ query: "cafe" });
  assert.match(cafeHit.content, /> Best espresso at the café/);
  const lateHit = snap.searchMemory({ query: "hiddenMarkerToken" });
  assert.match(lateHit.content, />\s*\.\.\. .*hiddenMarkerToken/);
  // Reuses lazy index cleanly across calls on the same snapshot, and folds Turkish ı/I and Arabic ى.
  assert.match(snap.searchMemory({ query: "yazılım" }).content, /tr-fa/);
  assert.match(snap.searchMemory({ query: "ığdır" }).content, /tr-fa/);
  assert.match(snap.searchMemory({ query: "بايگانى" }).content, /tr-fa/);

  // Non-FTS5 fallback path uses identical folding and prefix thresholds (4 ASCII / 3 non-ASCII).
  const fallbackSnap = await createWorkspaceKnowledge({ home, fts: false }).snapshot({
    selectSkills: workspaceSkills.select,
    focus: "",
  });
  assert.match(fallbackSnap.searchMemory({ query: "cafe" }).content, /cafe-notes/);
  assert.match(fallbackSnap.searchMemory({ query: "yazılım" }).content, /tr-fa/);
  assert.match(fallbackSnap.searchMemory({ query: "بايگانى" }).content, /tr-fa/);
  assert.match(fallbackSnap.searchMemory({ query: "har" }).content, /^No workspace memory matches/);
});

test("the snapshot gives the shared guide on its own for an Instructions choice: present, missing, linked, and too large", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-shared-guide-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const resolver = createWorkspaceKnowledge({ home });
  const shared = path.join(home, ".agents/AGENTS.md");

  assert.equal(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select })).sharedGuide,
    null,
  );

  await put(shared, "shared policy");
  const present = await resolver.snapshot({ selectSkills: workspaceSkills.select });
  assert.deepEqual(present.sharedGuide, { source: shared, text: "shared policy" });
  assert.deepEqual(present.guides, [{ source: shared, text: "shared policy" }]);

  // A link to a file in the same folder is read, under the link's name; a link out of the folder is not.
  await fs.rm(shared);
  await put(path.join(home, ".agents/guide.md"), "linked policy");
  await fs.symlink("guide.md", shared);
  assert.deepEqual(
    (await resolver.snapshot({ selectSkills: workspaceSkills.select })).sharedGuide,
    {
      source: shared,
      text: "linked policy",
    },
  );
  await fs.rm(shared);
  await put(path.join(home, "elsewhere.md"), "outside policy");
  await fs.symlink(path.join(home, "elsewhere.md"), shared);
  const outside = await resolver.snapshot({ selectSkills: workspaceSkills.select });
  assert.equal(outside.sharedGuide, null);
  assert.equal(outside.sources.find((s) => s.source === shared)?.status, "skipped");

  await fs.rm(shared);
  await put(shared, "x".repeat(131073));
  await assert.rejects(
    resolver.snapshot({ selectSkills: workspaceSkills.select }),
    /AGENTS\.md: Source size 131073 bytes exceeds/,
  );
});

test("subfolder guides: nearest first, git-ignored folders and node_modules left out, and a budget", async (t) => {
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const fsp = (await import("node:fs")).promises;
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "jai-child-guides-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const project = path.join(home, "app");
  const write = async (rel, text) => {
    await fsp.mkdir(path.dirname(path.join(project, rel)), { recursive: true });
    await fsp.writeFile(path.join(project, rel), text);
  };
  await write("AGENTS.md", "Root.");
  await write("b/c/AGENTS.md", "Deep.");
  await write("a/AGENTS.md", "Near.");
  await write("node_modules/x/AGENTS.md", "Module.");
  await write("built/AGENTS.md", "Ignored.");
  await write(".gitignore", "built/\n");
  const sources = async () =>
    (
      await createWorkspaceKnowledge({ home }).snapshot({
        selectSkills: workspaceSkills.select,
        folder: project,
        scope: "local",
      })
    ).guides.map((g) => path.relative(project, g.source));
  // No git: a walk, without node_modules (the walk doesn't read .gitignore).
  assert.deepEqual(await sources(), [
    "AGENTS.md",
    "a/AGENTS.md",
    "built/AGENTS.md",
    "b/c/AGENTS.md",
  ]);
  execFileSync("git", ["init", "-q"], { cwd: project });
  assert.deepEqual(await sources(), ["AGENTS.md", "a/AGENTS.md", "b/c/AGENTS.md"]);
  // The budget: 20 files at most; the rest are recorded as skipped.
  for (let i = 0; i < 22; i++)
    await write(`many/d${String(i).padStart(2, "0")}/AGENTS.md`, `Many ${i}.`);
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: project,
    scope: "local",
  });
  assert.equal(snap.guides.length, 1 + 20);
  const over = snap.sources.filter((s) =>
    /more subfolder guides over the budget/.test(s.reason ?? ""),
  );
  assert.equal(over.length, 1);
  assert.match(over[0].reason, /^4 more subfolder guides over the budget \(20 files, 64 KB\)$/);
  // Each subfolder guide says which folder it governs.
  assert.equal(snap.guides[1].under, path.join(project, "a"));
  assert.equal(snap.guides[0].under, undefined);
});

test("subfolder guides: a folder its repository ignores is walked, and home is never walked", async (t) => {
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const fsp = (await import("node:fs")).promises;
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "jai-child-ignored-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const enc = path.join(home, "enc");
  const work = path.join(enc, "scratch", "work");
  await fsp.mkdir(path.join(work, "a"), { recursive: true });
  await fsp.writeFile(path.join(enc, ".gitignore"), "scratch/\n");
  await fsp.writeFile(path.join(work, "a", "AGENTS.md"), "Inside an ignored folder.");
  execFileSync("git", ["init", "-q"], { cwd: enc });
  const guides = async (folder) =>
    (
      await createWorkspaceKnowledge({ home }).snapshot({
        selectSkills: workspaceSkills.select,
        folder,
        scope: "local",
      })
    ).guides.map((g) => g.text);
  assert.deepEqual(await guides(work), ["Inside an ignored folder."]);
  // A chat whose folder is home reads home's own AGENTS.md (Local) but no subfolder of home.
  await fsp.writeFile(path.join(home, "AGENTS.md"), "Home guide.");
  await fsp.mkdir(path.join(home, "Documents", "x"), { recursive: true });
  await fsp.writeFile(path.join(home, "Documents", "x", "AGENTS.md"), "Never.");
  assert.deepEqual(await guides(home), ["Home guide."]);
});

test("subfolder guides stop at a nested repository, with git and without", async (t) => {
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const fsp = (await import("node:fs")).promises;
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "jai-child-nested-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const outer = path.join(home, "Projects");
  for (const [rel, text] of [
    ["pkg/AGENTS.md", "Same project."],
    ["app/AGENTS.md", "Another project."],
    ["app/web/AGENTS.md", "Inside another project."],
  ]) {
    await fsp.mkdir(path.dirname(path.join(outer, rel)), { recursive: true });
    await fsp.writeFile(path.join(outer, rel), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: path.join(outer, "app") });
  const guides = async () =>
    (
      await createWorkspaceKnowledge({ home }).snapshot({
        selectSkills: workspaceSkills.select,
        folder: outer,
        scope: "local",
      })
    ).guides.map((g) => g.text);
  // Not a repository: the walk skips app, which has its own .git.
  assert.deepEqual(await guides(), ["Same project."]);
  // A repository whose subfolder is another repository: the same answer.
  execFileSync("git", ["init", "-q"], { cwd: outer });
  assert.deepEqual(await guides(), ["Same project."]);
  // Even when the outer repository tracks files inside it.
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "pkg/AGENTS.md"], {
    cwd: outer,
  });
  execFileSync(
    "git",
    [
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      execFileSync("git", ["hash-object", "-w", "app/web/AGENTS.md"], { cwd: outer })
        .toString()
        .trim(),
      "app/web/AGENTS.md",
    ],
    { cwd: outer },
  );
  assert.deepEqual(await guides(), ["Same project."]);
});

test("subfolder guides under git: a non-ASCII folder keeps its guide, and a tracked guide deleted from disk is left out", async (t) => {
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const fsp = (await import("node:fs")).promises;
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "jai-child-names-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const project = path.join(home, "app");
  for (const rel of ["türkçe/AGENTS.md", "فارسی/AGENTS.md", "gone/AGENTS.md"]) {
    await fsp.mkdir(path.dirname(path.join(project, rel)), { recursive: true });
    await fsp.writeFile(path.join(project, rel), rel);
  }
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["add", "."], { cwd: project });
  await fsp.rm(path.join(project, "gone"), { recursive: true });
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: project,
    scope: "local",
  });
  assert.deepEqual(
    snap.guides.map((g) => g.text).sort(),
    ["türkçe/AGENTS.md", "فارسی/AGENTS.md"].sort(),
  );
  assert.ok(!snap.sources.some((s) => String(s.source).includes("gone")));
});
