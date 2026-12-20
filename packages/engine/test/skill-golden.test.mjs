import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

// What a chat gets from skills, compared with a recorded snapshot: the request, the tools, skill_read's results, the composer's list and
// the reply's sources. The default skill system must reproduce it exactly. The fixture is a linked worktree with a skill only the primary
// checkout has, a broken preferred skill over a shared one of the same name, and a skill too long for one result.
// Regenerate with UPDATE_SKILL_GOLDEN=1 only when a change to skill behaviour is intended.
const golden = new URL("./fixtures/skill-golden.json", import.meta.url);
const route = { id: "one", provider: "test", account: "A", model: "model" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
const skill = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const put = async (file, text) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};

async function record(t, selection) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-golden-")));
  const home = path.join(dir, "home"),
    primary = path.join(home, "repo"),
    linked = path.join(home, "linked"),
    shared = path.join(home, ".agents", "skills");
  await put(path.join(shared, "clash", "SKILL.md"), skill("clash", "Shared clash.", "shared body"));
  await put(path.join(shared, "plain", "SKILL.md"), skill("plain", "Plain steps.", "plain body"));
  await put(
    path.join(shared, "long", "SKILL.md"),
    skill("long", "Long steps.", "a long line of procedure text\n".repeat(700)),
  );
  await put(path.join(primary, "file"), "x");
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  await put(
    path.join(primary, ".agents/skills/borrowed/SKILL.md"),
    skill("borrowed", "Only in the primary checkout.", "borrowed body"),
  );
  await put(path.join(linked, ".agents/skills/clash/SKILL.md"), "no frontmatter here\n");

  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch"), selection });
  const requests = [],
    results = [];
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      run: async ({ messages, tools }) => {
        requests.push({
          messages,
          // Other tools by name only: an edit to one of their descriptions is not skill behaviour.
          definitions: tools.definitions.map((d) => (d.name === "skill_read" ? d : d.name)),
        });
        const reads = [
          { name: "clash" },
          { name: "clash", source: path.join(shared, "clash", "SKILL.md") },
          { name: "borrowed" },
          { name: "long" },
          { name: "absent" },
        ];
        for (const [index, args] of reads.entries()) {
          const result = await tools.call({ name: "skill_read", id: `r${index}`, arguments: args });
          results.push({ args, content: result.content, isError: Boolean(result.isError) });
        }
        return "done";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat("Chat");
  await engine.setChatWorkspace(chat.id, linked);
  const listed = await engine.listSkills(chat.id);
  const turn = await engine.send(chat.id, "Use a skill.", route.id);
  const { knowledge, knowledgeOmitted } = turn.messages.at(-1).metrics;
  const text = JSON.stringify({ requests, results, listed, knowledge, knowledgeOmitted })
    .split(dir)
    .join("<dir>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
    // A paged read's cursor is signed with a secret of the turn's own.
    .replace(/(next_cursor\\*"?:\s*\\*"?)[A-Za-z0-9_.-]{16,}/g, "$1<cursor>");
  return JSON.parse(text);
}

test("the skill system reproduces its recorded behaviour", async (t) => {
  const actual = {
    paged: await record(t, {}),
    single: await record(t, { skill_read: "jai-workspace-skill@1" }),
  };
  if (process.env.UPDATE_SKILL_GOLDEN)
    await fs.writeFile(golden, JSON.stringify(actual, null, 1) + "\n");
  assert.deepEqual(actual, JSON.parse(await fs.readFile(golden, "utf8")));
});

async function subset(t, selection) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-system-")));
  const home = path.join(dir, "home"),
    folder = path.join(home, "project");
  for (const name of ["kept", "left"])
    await put(path.join(folder, `.agents/skills/${name}/SKILL.md`), skill(name, name, "body"));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch"), selection });
  let catalogue, kept, left;
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    skills: { id: "only", version: 3, select: (found) => found.filter((s) => s.name === "kept") },
    transport: {
      run: async ({ messages, tools }) => {
        catalogue = messages.find((m) => m.content.startsWith("Workspace skill catalogue")).content;
        kept = await tools.call({ name: "skill_read", id: "a", arguments: { name: "kept" } });
        left = await tools.call({ name: "skill_read", id: "b", arguments: { name: "left" } });
        return "done";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat("Chat");
  await engine.setChatWorkspace(chat.id, folder);
  assert.deepEqual(await engine.listSkills(chat.id), [{ name: "kept", description: "kept" }]);
  const turn = await engine.send(chat.id, "Use a skill.", route.id);
  assert.match(catalogue, /"name":"kept"/);
  assert.doesNotMatch(catalogue, /"name":"left"/);
  assert.equal(kept.isError, false);
  assert.equal(left.isError, true);
  assert.match(left.content, /not_found|Skill not found/);
  const { skills, knowledge, knowledgeOmitted } = turn.messages.at(-1).metrics;
  assert.equal(skills, "only@3");
  // "kept" was read, so it is a source; "left" is not even counted as listed and unread.
  assert.match(JSON.stringify(knowledge), /skills\/kept/);
  assert.equal(knowledgeOmitted?.["Catalogue only"], undefined);
}

test("the list, skill_read and the composer follow the engine's skill system", async (t) => {
  await subset(t, {});
  await subset(t, { skill_read: "jai-workspace-skill@1" });
});

test("the saved choice applies from the next turn, and the launch switch wins over it", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-choice-")));
  const home = path.join(dir, "home"),
    folder = path.join(home, "project");
  await put(path.join(folder, ".agents/skills/demo/SKILL.md"), skill("demo", "demo", "body"));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const seen = [],
    requests = [];
  const engines = [];
  const open = (options = {}) => {
    const engine = new FixtureChatEngine({
      dbPath: path.join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      workspaceKnowledge: createWorkspaceKnowledge({ home }),
      ...options,
      transport: {
        run: async ({ messages, tools }) => {
          seen.push({
            list: messages.some((m) => m.content.startsWith("Workspace skill catalogue")),
            tool: tools.definitions.some((d) => d.name === "skill_read"),
          });
          requests.push(JSON.stringify(messages));
          return "done";
        },
      },
    });
    engines.push(engine);
    return engine;
  };
  const close = async (engine) => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
  };
  t.after(async () => {
    for (const engine of engines) if (!engine.closed) await close(engine);
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const engine = open();
  const chat = engine.createChat("Chat");
  await engine.setChatWorkspace(chat.id, folder);
  const turn = async (on) => {
    const reply = (await on.send(chat.id, "Hello.", route.id)).messages.at(-1);
    return { ...seen.at(-1), skills: reply.metrics.skills, listed: await on.listSkills(chat.id) };
  };
  const all = { list: true, tool: true, skills: "workspace@1" };
  const none = { list: false, tool: false, skills: "none@1", listed: [] };
  const demo = [{ name: "demo", description: "demo" }];
  assert.deepEqual(await turn(engine), { ...all, listed: demo });
  engine.setSetting("skills", "none@1");
  assert.deepEqual(await turn(engine), none);
  // A skill picked before the switch still says what to do without the reader.
  engine.setSetting("skills", "none@1");
  await engine.send(chat.id, "Do it.", route.id, {
    refs: [{ id: "s1", kind: "skill", name: "demo" }],
  });
  assert.match(requests.at(-1), /if you have no skill_read, tell them you cannot read it/);
  engine.setSetting("skills", "workspace@1");
  assert.deepEqual(await turn(engine), { ...all, listed: demo });
  assert.throws(() => engine.setSetting("skills", "workspace@9"), /Unknown skill system/);
  await close(engine);

  const fixed = open({ skillsOverride: "none@1" });
  assert.deepEqual(await turn(fixed), none);
  assert.equal(fixed.skillsStatus().override, "none@1");
  assert.throws(() => fixed.setSetting("skills", "workspace@1"), /fixed for this launch/);
  fixed.db.prepare("UPDATE settings SET value='\"workspace@9\"' WHERE key='skills'").run();
  assert.equal(fixed.skillsStatus().unknownSaved, "workspace@9");
  await close(fixed);
  assert.throws(() => open({ skillsOverride: "other@1" }), /Unknown skill system/);
});

test("a turn keeps the skill system it started with when the choice changes while it runs", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-midturn-")));
  const home = path.join(dir, "home"),
    folder = path.join(home, "project");
  await put(path.join(folder, ".agents/skills/demo/SKILL.md"), skill("demo", "demo", "body"));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  let read;
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      run: async ({ tools }) => {
        engine.setSetting("skills", "none@1");
        read = await tools.call({ name: "skill_read", id: "r", arguments: { name: "demo" } });
        return "done";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat("Chat");
  await engine.setChatWorkspace(chat.id, folder);
  const turn = await engine.send(chat.id, "Use demo.", route.id);
  assert.equal(read.isError, false);
  assert.equal(turn.messages.at(-1).metrics.skills, "workspace@1");
  assert.equal(engine.skillsStatus().value, "none@1");
});
