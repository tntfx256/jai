import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { toolContracts } from "../src/tools/registry.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { workspaceSkills, workspaceSkillsV2 } from "../../plugins/skills/src/skills.ts";
import {
  applyEdits,
  checkSkillFile,
  compareVersions,
  diffLines,
  metadataVersion,
  saveSkill,
} from "../src/skill-write.ts";

// workspace@2's skill_write and its card (docs/skill-system-plan.md, step 5). Every folder is under a temporary home.
const route = { id: "one", provider: "test", account: "A", model: "model" };
const skill = (name, version = "1.0.0", body = "1. Do the thing.") =>
  `---\nname: ${name}\ndescription: Does ${name}.\nmetadata:\n  version: "${version}"\n---\n# ${name}\n${body}\n`;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const put = async (file, text) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};
const exists = (file) =>
  fs.lstat(file).then(
    () => true,
    () => false,
  );
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();

test("the file checks: frontmatter name, description and a quoted version; versions compare by number", () => {
  assert.equal(checkSkillFile("a-b", skill("a-b", "2.1")), "2.1");
  assert.throws(() => checkSkillFile("a-b", skill("other")), /name must be a-b/);
  assert.throws(() => checkSkillFile("a", "# no frontmatter"), /start with frontmatter/);
  assert.throws(
    () => checkSkillFile("a", "---\nname: a\ndescription: d\nmetadata:\n  version: 1.0\n---\n"),
    /quoted metadata\.version/,
  );
  assert.throws(() => checkSkillFile("a", "---\nname: a\n---\n"), /needs a description/);
  assert.throws(() => checkSkillFile("a", skill("a", "1", "x".repeat(70_000))), /over 64 KB/);
  assert.deepEqual(metadataVersion(skill("a", "3")), { value: "3", quoted: true });
  // A version nested under another key is not the skill's.
  assert.deepEqual(
    metadataVersion('---\nname: a\nmetadata:\n  extra:\n    version: "9"\n  version: "1"\n---\n'),
    { value: "1", quoted: true },
  );
  assert.equal(compareVersions("1.10", "1.9"), 1);
  assert.equal(compareVersions("1.0", "1"), 0);
  assert.equal(compareVersions("1.0-beta", "1.0"), null);
});

test("edits replace exact text that appears once, in order", () => {
  assert.equal(
    applyEdits("a b c", [
      { old: "b", new: "B" },
      { old: "B c", new: "x" },
    ]),
    "a x",
  );
  assert.throws(() => applyEdits("a b", [{ old: "z", new: "" }]), /Edit 1: .*not in the file/);
  assert.throws(() => applyEdits("a a", [{ old: "a", new: "" }]), /more than once/);
  // $ patterns are text, not replacement patterns.
  assert.equal(applyEdits("x", [{ old: "x", new: "$&$&" }]), "$&$&");
});

test("the changed lines come with one line around each, and a gap where unchanged lines are left out", () => {
  const before = ["1", "2", "3", "4", "5", "6", "7", "8"].join("\n");
  const after = ["1", "two", "3", "4", "5", "6", "7", "8", "9"].join("\n");
  assert.deepEqual(diffLines(before, after), [
    { text: "1" },
    { text: "2", change: "del" },
    { text: "two", change: "add" },
    { text: "3" },
    { text: "", change: "gap" },
    { text: "8" },
    { text: "9", change: "add" },
  ]);
});

/** An engine whose model runs `turns` in order (then answers "ok"), with a home, a chat folder and the tools a Mac has. */
async function setup(t, { skills = workspaceSkillsV2, folder: chosen, dir: given } = {}) {
  const dir =
    given ?? (await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-write-"))));
  const home = path.join(dir, "home");
  const folder = chosen ?? path.join(home, "work");
  await fs.mkdir(folder, { recursive: true });
  const turns = [];
  const seen = [];
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const open = () =>
    new FixtureChatEngine({
      dbPath: path.join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      workspaceKnowledge: createWorkspaceKnowledge({ home }),
      skills,
      transport: {
        run: async ({ messages, tools }) => {
          const turn = {
            last: messages.at(-1)?.content ?? "",
            catalogue: messages.find((m) => m.content?.startsWith?.("Workspace skill catalogue"))
              ?.content,
            tools: tools?.definitions.map((d) => d.name) ?? [],
          };
          seen.push(turn);
          const next = turns.shift();
          return next ? await next(tools, turn) : "ok";
        },
      },
    });
  const state = { engine: open() };
  t.after(async () => {
    await state.engine.shutdown();
    await state.engine.whenIdle();
    state.engine.close();
    await registry.shutdown();
    if (!given) await fs.rm(dir, { recursive: true, force: true });
  });
  const chat = state.engine.createChat("Chat");
  await state.engine.setChatWorkspace(chat.id, folder);
  return {
    dir,
    home,
    folder,
    chat,
    turns,
    seen,
    get engine() {
      return state.engine;
    },
    /** Closes the engine and opens a new one on the same database, as a restart does. */
    async restart() {
      await state.engine.shutdown();
      await state.engine.whenIdle();
      state.engine.close();
      state.engine = open();
    },
    /** One turn in which the model calls skill_write with these arguments; returns the result. */
    async propose(args, text = "Keep it as a skill.") {
      let result;
      turns.push(async (tools) => {
        result = await tools.call({ name: "skill_write", id: "w", arguments: args });
        return "Proposed.";
      });
      await state.engine.send(chat.id, text, route.id);
      return result;
    },
    /** Picks a card option by its label, as the card's buttons do. */
    async pick(label) {
      const { decision } = state.engine.getChat(chat.id);
      await state.engine.answerDecision(decision.id, decision.options.indexOf(label));
      await state.engine.whenIdle();
    },
  };
}

test("a new shared skill: nothing is written until Save, the card shows the whole file and where, and Save writes those bytes", async (t) => {
  const s = await setup(t);
  const content = skill("release-notes");
  const result = await s.propose({
    action: "create",
    name: "release-notes",
    place: "shared",
    content,
  });
  assert.equal(result.isError, false, result.content);
  assert.match(JSON.parse(result.content).note, /End your turn now/);
  const file = path.join(s.home, ".agents/skills/release-notes/SKILL.md");
  assert.equal(await exists(file), false);
  const { decision } = s.engine.getChat(s.chat.id);
  assert.equal(decision.card, "skill");
  assert.equal(decision.question, "Save the new skill “release-notes”?");
  assert.deepEqual(decision.options, ["Save", "Don’t Save"]);
  assert.deepEqual(decision.skill, {
    kind: "create",
    name: "release-notes",
    place: "shared",
    path: "~/.agents/skills/release-notes/SKILL.md",
    lines: content.split("\n").map((text) => ({ text })),
  });
  // The chat list carries the card too, for the composer's hint.
  await s.pick("Save");
  assert.equal(await fs.readFile(file, "utf8"), content);
  // The model is told what happened, and the next turn lists the new skill.
  const next = s.seen.at(-1);
  assert.match(
    next.last,
    /Save\nOptions: Save, Don’t Save\nSaved ~\/\.agents\/skills\/release-notes\/SKILL\.md\./,
  );
  assert.match(next.catalogue, /"name":"release-notes"/);
  assert.ok(next.tools.includes("skill_write"));
  assert.deepEqual(
    (await s.engine.listSkills(s.chat.id)).map((x) => x.name),
    ["release-notes"],
  );
  const answered = s.engine.getChat(s.chat.id).messages.find((m) => m.decisionAnswer);
  assert.equal(answered.decisionAnswer.note, undefined);
  assert.equal(s.engine.getChat(s.chat.id).decision, null);
});

test("a skill in the checkout goes in .agents/skills at its root; Don’t Save writes nothing and says nothing more", async (t) => {
  const s = await setup(t);
  await s.propose({ action: "create", name: "board", place: "checkout", content: skill("board") });
  const { decision } = s.engine.getChat(s.chat.id);
  assert.equal(decision.skill.place, "project");
  assert.equal(decision.skill.path, "~/work/.agents/skills/board/SKILL.md");
  await s.pick("Don’t Save");
  assert.equal(await exists(path.join(s.folder, ".agents")), false);
  assert.match(s.seen.at(-1).last, /Not saved: the user picked Don’t Save\./);
  const answered = s.engine.getChat(s.chat.id).messages.find((m) => m.decisionAnswer);
  assert.equal(answered.decisionAnswer.note, undefined);
});

test("typing instead cancels: even a typed “Save” writes nothing, and the answered turn says Not saved", async (t) => {
  const s = await setup(t);
  await s.propose({ action: "create", name: "notes", place: "shared", content: skill("notes") });
  await s.engine.send(s.chat.id, "Save", route.id);
  await s.engine.whenIdle();
  assert.equal(await exists(path.join(s.home, ".agents/skills/notes")), false);
  assert.match(s.seen.at(-1).last, /Not saved: the user replied instead of picking Save/);
  const answered = s.engine.getChat(s.chat.id).messages.find((m) => m.decisionAnswer);
  assert.equal(answered.decisionAnswer.note, "Not saved.");
});

test("an update shows the changed lines and writes the changed file; a stale revision, an unraised version or a changed file is refused", async (t) => {
  const s = await setup(t);
  const file = path.join(s.home, ".agents/skills/notes/SKILL.md");
  const before = skill("notes", "1.0.0", "1. One.\n2. Two.");
  await put(file, before);
  const base = { action: "update", name: "notes", source: file, revision: sha(before) };
  const raise = { old: 'version: "1.0.0"', new: 'version: "1.1.0"' };
  const add = { old: "2. Two.", new: "2. Two.\n3. Three." };
  // Unraised version, stale revision, and a source this name does not have.
  assert.match((await s.propose({ ...base, edits: [add] })).content, /Raise metadata\.version/);
  assert.match(
    (await s.propose({ ...base, revision: sha("old"), edits: [raise, add] })).content,
    /not at that revision/,
  );
  assert.match(
    (await s.propose({ ...base, source: "/elsewhere/SKILL.md", edits: [raise] })).content,
    /No skill named notes at/,
  );
  assert.equal(s.engine.getChat(s.chat.id).decision, null);
  const result = await s.propose({ ...base, edits: [raise, add] });
  assert.equal(result.isError, false, result.content);
  const { decision } = s.engine.getChat(s.chat.id);
  assert.equal(decision.question, "Update the skill “notes”?");
  assert.deepEqual(decision.skill.lines, [
    { text: "metadata:" },
    { text: '  version: "1.0.0"', change: "del" },
    { text: '  version: "1.1.0"', change: "add" },
    { text: "---" },
    { text: "", change: "gap" },
    { text: "2. Two." },
    { text: "3. Three.", change: "add" },
    { text: "" },
  ]);
  await s.pick("Save");
  const after = await fs.readFile(file, "utf8");
  assert.equal(after, skill("notes", "1.1.0", "1. One.\n2. Two.\n3. Three."));
  // A second proposal, then the file changes before Save: nothing is written, and the turn says why.
  await s.propose({
    ...base,
    revision: sha(after),
    edits: [
      { old: 'version: "1.1.0"', new: 'version: "1.2.0"' },
      { old: "1. One.", new: "1. First." },
    ],
  });
  await fs.writeFile(file, after + "Edited by hand.\n");
  await s.pick("Save");
  assert.equal(await fs.readFile(file, "utf8"), after + "Edited by hand.\n");
  assert.match(s.seen.at(-1).last, /Not saved: the file changed after this was proposed\./);
  const answers = s.engine.getChat(s.chat.id).messages.filter((m) => m.decisionAnswer);
  assert.equal(
    answers.at(-1).decisionAnswer.note,
    "Not saved: the file changed after this was proposed.",
  );
});

test("a bad name, a taken name, a wrong frontmatter name, a link and a second card are refused, and none opens a card", async (t) => {
  const s = await setup(t);
  // Taken: a skill of that name in the chat's folder blocks a shared one.
  await put(path.join(s.folder, ".agents/skills/taken/SKILL.md"), skill("taken"));
  const outside = path.join(s.dir, "outside");
  await fs.mkdir(path.join(outside, "skills"), { recursive: true });
  // The home's .agents is a link to a folder elsewhere.
  await fs.symlink(outside, path.join(s.home, ".agents"));
  const refused = async (args, pattern) => {
    const result = await s.propose(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content, pattern);
    assert.equal(s.engine.getChat(s.chat.id).decision, null);
  };
  const create = (name, place = "checkout", content = skill(name)) => ({
    action: "create",
    name,
    place,
    content,
  });
  await refused(create("Bad_Name"), /lowercase letters and digits/);
  await refused(create("../escape"), /lowercase letters and digits/);
  await refused(create("taken", "shared"), /already exists at .*work\/\.agents\/skills\/taken/);
  await refused(create("mine", "checkout", skill("theirs")), /name must be mine/);
  await refused(create("linked", "shared"), /\.agents is a link/);
  assert.deepEqual(await fs.readdir(path.join(outside, "skills")), []);
  // Two in one turn: the second waits for the first card's answer.
  let second;
  s.turns.push(async (tools) => {
    await tools.call({ name: "skill_write", id: "a", arguments: create("one") });
    second = await tools.call({ name: "skill_write", id: "b", arguments: create("two") });
    return "Proposed.";
  });
  await s.engine.send(s.chat.id, "Two skills.", route.id);
  assert.equal(second.isError, true);
  assert.match(second.content, /A question is already open in this chat/);
  assert.equal(s.engine.getChat(s.chat.id).decision.skill.name, "one");
});

test("a skill whose SKILL.md is a link can't be changed", async (t) => {
  const s = await setup(t);
  // Discovery lists it as unreadable; an update is refused for the link.
  const elsewhere = path.join(s.dir, "elsewhere/SKILL.md");
  await put(elsewhere, skill("linked"));
  const file = path.join(s.home, ".agents/skills/linked/SKILL.md");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.symlink(elsewhere, file);
  const result = await s.propose({
    action: "update",
    name: "linked",
    source: file,
    revision: sha(skill("linked")),
    edits: [{ old: "1.0.0", new: "1.1.0" }],
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /linked\/SKILL\.md is a link/);
  assert.equal(s.engine.getChat(s.chat.id).decision, null);
  assert.equal(await fs.readFile(elsewhere, "utf8"), skill("linked"));
});

test("in a linked worktree: a skill read from the main checkout can't be changed, and an ignored .agents can't be written", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-write-git-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const primary = path.join(home, "repo"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary, { recursive: true });
  git(primary, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(primary, ".gitignore"), ".agents/\n");
  git(primary, "add", ".gitignore");
  git(primary, "commit", "-q", "-m", "A");
  git(primary, "worktree", "add", "-q", linked);
  // Only in the main checkout, which Git ignores: the worktree reads it from there.
  const main = path.join(primary, ".agents/skills/main-only/SKILL.md");
  await put(main, skill("main-only"));
  const s = await setup(t, { folder: linked, dir });
  const update = await s.propose({
    action: "update",
    name: "main-only",
    source: main,
    revision: sha(skill("main-only")),
    edits: [{ old: '"1.0.0"', new: '"1.1.0"' }],
  });
  assert.equal(update.isError, true);
  assert.match(update.content, /in neither/);
  assert.match(s.seen.at(-1).catalogue, /"name":"main-only"/);
  const create = await s.propose({
    action: "create",
    name: "here",
    place: "checkout",
    content: skill("here"),
  });
  assert.equal(create.isError, true);
  assert.match(create.content, /linked worktree whose \.agents folder Git ignores/);
  assert.equal(s.engine.getChat(s.chat.id).decision, null);
});

test("a skill in a folder between home and the chat's folder is read but can't be changed here", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-write-mid-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const app = path.join(home, "Projects/app");
  await fs.mkdir(app, { recursive: true });
  git(app, "init", "-q", "-b", "main");
  const mid = path.join(home, "Projects/.agents/skills/mid/SKILL.md");
  await put(mid, skill("mid"));
  const s = await setup(t, { folder: app, dir });
  const result = await s.propose({
    action: "update",
    name: "mid",
    source: mid,
    revision: sha(skill("mid")),
    edits: [{ old: '"1.0.0"', new: '"1.1.0"' }],
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /in neither/);
  assert.match(s.seen.at(-1).catalogue, /"name":"mid"/);
});

test("the card outlives a restart and still saves", async (t) => {
  const s = await setup(t);
  const content = skill("kept");
  await s.propose({ action: "create", name: "kept", place: "shared", content });
  await s.restart();
  const { decision } = s.engine.getChat(s.chat.id);
  assert.equal(decision.card, "skill");
  assert.equal(decision.skill.name, "kept");
  await s.pick("Save");
  assert.equal(
    await fs.readFile(path.join(s.home, ".agents/skills/kept/SKILL.md"), "utf8"),
    content,
  );
});

test("workspace@1 has no skill_write; workspace@2 offers it to a chat with no skills yet, and never to an agent", async (t) => {
  const one = await setup(t, { skills: workspaceSkills });
  await one.engine.send(one.chat.id, "hi", route.id);
  assert.ok(!one.seen.at(-1).tools.includes("skill_write"));
  const two = await setup(t);
  await two.engine.send(two.chat.id, "hi", route.id);
  assert.ok(two.seen.at(-1).tools.includes("skill_write"));
  assert.ok(!two.seen.at(-1).tools.includes("skill_read"), "no skills to read yet");
  const contract = toolContracts.find((c) => c.name === "skill_write");
  assert.deepEqual(contract.roles, ["chat"]);
});

test("the tool's arguments are checked before the engine sees them", () => {
  const { parse } = toolContracts.find((c) => c.name === "skill_write");
  assert.deepEqual(parse({ action: "create", name: "a", place: "checkout", content: "x" }), {
    action: "create",
    name: "a",
    place: "project",
    content: "x",
  });
  assert.throws(() => parse({ action: "delete", name: "a" }), /create or update/);
  assert.throws(
    () => parse({ action: "create", name: "a", place: "project", content: "x" }),
    /shared or checkout/,
  );
  assert.throws(
    () => parse({ action: "create", name: "a", place: "shared", content: "x", edits: [] }),
    /Unknown argument .*edits/,
  );
  assert.throws(
    () =>
      parse({
        action: "update",
        name: "a",
        source: "s",
        revision: "r",
        edits: [{ old: "", new: "x" }],
      }),
    /needs edits/,
  );
});

test("Save is refused when the name appeared meanwhile in another folder the chat reads, and saving the same bytes twice is one save", async (t) => {
  const s = await setup(t);
  const content = skill("twice");
  await s.propose({ action: "create", name: "twice", place: "checkout", content });
  // Another chat, or a hand, makes a shared one of that name before Save.
  await put(path.join(s.home, ".agents/skills/twice/SKILL.md"), skill("twice", "2.0.0"));
  await s.pick("Save");
  assert.equal(await exists(path.join(s.folder, ".agents/skills/twice")), false);
  assert.match(
    s.seen.at(-1).last,
    /Not saved: a skill of this name was made meanwhile in .*home\/\.agents\/skills/,
  );
  // The same bytes already in place count as saved; other bytes are refused, and nothing is left behind.
  const anchor = path.join(s.dir, "fresh");
  await fs.mkdir(anchor);
  const row = { action: "create", anchor, name: "same", baseRevision: null, content };
  assert.deepEqual(saveSkill(row), { saved: true });
  assert.deepEqual(saveSkill(row), { saved: true });
  assert.deepEqual(saveSkill({ ...row, content: skill("same", "9") }), {
    saved: false,
    reason: "a skill with this name was saved meanwhile",
  });
  assert.deepEqual(await fs.readdir(path.join(anchor, ".agents/skills/same")), ["SKILL.md"]);
});

test("a SKILL.md that starts with a byte-order mark can be updated: its revision is the one skill_read gives", async (t) => {
  const s = await setup(t);
  const file = path.join(s.home, ".agents/skills/bom/SKILL.md");
  const text = skill("bom");
  await put(file, "\uFEFF" + text);
  await s.propose({
    action: "update",
    name: "bom",
    source: file,
    revision: sha(text),
    edits: [{ old: '"1.0.0"', new: '"1.0.1"' }],
  });
  await s.pick("Save");
  assert.equal(await fs.readFile(file, "utf8"), skill("bom", "1.0.1"));
});

test("a chat whose folder is home saves only as shared", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-write-home-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const s = await setup(t, { folder: path.join(dir, "home"), dir });
  const result = await s.propose({
    action: "create",
    name: "x",
    place: "checkout",
    content: skill("x"),
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /home folder, whose skills are the shared ones/);
});
