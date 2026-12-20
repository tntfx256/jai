import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import {
  createSkillIndex,
  matchingLine,
  SKILL_PREFIX_TERMS,
  SKILL_QUERY_TERMS,
} from "../src/skill-search.ts";
import {
  APP_SKILLS,
  skillSystems,
  workspaceSkills,
  workspaceSkillsV2,
} from "../../plugins/skills/src/skills.ts";

// workspace@2's search and list budget (docs/skill-system-plan.md, step 4).
const route = { id: "one", provider: "test", account: "A", model: "model" };
const skill = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const put = async (file, text) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};

test("the ranking finds a word only in the body when the body is searched, and not otherwise", () => {
  const docs = [
    { name: "deploy", description: "Ship the app.", body: "Run the release script." },
    {
      name: "notes",
      description: "Keep notes.",
      body: "Write in markdown. Use the zebrafish template.",
    },
    { name: "zebra", description: "Stripes.", body: "Nothing else." },
  ];
  for (const fts of [true, false]) {
    const all = createSkillIndex(docs, { fts });
    assert.deepEqual(all.search("zebrafish template"), [1], `fts ${fts}`);
    // A name match outranks a body match.
    assert.equal(all.search("zebra")[0], 2, `fts ${fts}`);
    assert.deepEqual(all.search("   "), []);
    all.close();
    const meta = createSkillIndex(docs, { fields: "meta", fts });
    assert.deepEqual(meta.search("zebrafish template"), [], `fts ${fts}`);
    meta.close();
  }
});

test("a long query keeps its first words and the rarest of the rest", () => {
  const docs = Array.from({ length: 30 }, (_, i) => ({
    name: `skill-${i}`,
    description: "common words here",
    body: i === 7 ? "the quokka procedure" : "common filler",
  }));
  const index = createSkillIndex(docs);
  // More distinct words than the cap, "quokka" last: kept because it is rare.
  const words = Array.from({ length: SKILL_QUERY_TERMS + 7 }, (_, i) => `w${i}x`).join(" ");
  assert.equal(index.search(`${words} quokka`)[0], 7);
  index.close();
});

test("stop words don't rank, unless the query has nothing else", () => {
  const docs = [
    {
      name: "filler",
      description: "What is this, and how do you do it with the other one?",
      body: "",
    },
    { name: "deploy", description: "Ship the release.", body: "" },
  ];
  for (const fts of [true, false]) {
    const index = createSkillIndex(docs, { fts });
    assert.deepEqual(index.search("how do I ship this with the release"), [1], `fts ${fts}`);
    assert.deepEqual(index.search("what is this"), [0], `fts ${fts}`);
    index.close();
  }
});

test("a short query matches prefixes; a long one whole words only", () => {
  const docs = [{ name: "deployment", description: "Release steps.", body: "" }];
  // Words with no digits or capitals, so each is one term.
  const filler = (n) =>
    "lorem ipsum dolor amet sed eiusmod tempor magna".split(" ").slice(0, n).join(" ");
  for (const fts of [true, false]) {
    const index = createSkillIndex(docs, { fts });
    assert.deepEqual(index.search("deploy"), [0], `fts ${fts}`);
    assert.deepEqual(index.search(`${filler(SKILL_PREFIX_TERMS - 1)} deploy`), [0], `fts ${fts}`);
    assert.deepEqual(index.search(`${filler(SKILL_PREFIX_TERMS)} deploy`), [], `fts ${fts}`);
    index.close();
  }
});

test("words with marks outside Latin still match, and a word that is only marks is dropped", () => {
  const docs = [
    { name: "hindi-writer", description: "हिन्दी लेख", body: "" },
    { name: "arabic", description: "كَتَبَ", body: "" },
    { name: "deploy", description: "Ship it.", body: "" },
  ];
  for (const fts of [true, false]) {
    const index = createSkillIndex(docs, { fts });
    assert.equal(index.search("हिन्दी")[0], 0, `fts ${fts}`);
    assert.equal(index.search("كَتَبَ")[0], 1, `fts ${fts}`);
    assert.deepEqual(index.search("\u2764\ufe0f deploy"), [2], `fts ${fts}`);
    index.close();
  }
});

test("the matching line skips the frontmatter and centres a long line on the match", () => {
  const text = skill(
    "a",
    "the word alpha",
    `intro\n${"x ".repeat(200)}alpha beta ${"y ".repeat(200)}\nlast`,
  );
  const line = matchingLine(text, "alpha beta");
  assert.match(line, /^\.\.\. .*alpha beta.* \.\.\.$/);
  assert.equal(matchingLine(skill("a", "alpha", "nothing"), "alpha"), null);
});

test("workspace@2 is a choice; workspace@1 has no search or budget", () => {
  assert.equal(skillSystems["workspace@2"], workspaceSkillsV2);
  assert.equal(workspaceSkills.search, undefined);
  assert.equal(workspaceSkills.listBudget, undefined);
  assert.deepEqual(workspaceSkillsV2.listBudget, { skills: 40, chars: 8000 });
  // The app runs workspace@2 when nothing is chosen; the engine's own default is workspace@1.
  assert.equal(skillSystems[APP_SKILLS], workspaceSkillsV2);
});

async function run(t, { count, skills, short = false, readOnly = false }) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-search-")));
  const home = path.join(dir, "home"),
    folder = path.join(home, "project");
  for (let i = 0; i < count; i++) {
    const name = `skill-${String(i).padStart(2, "0")}`;
    const body = i === count - 1 ? "Steps.\nCalibrate the flux capacitor before use." : "Steps.";
    await put(
      path.join(folder, `.agents/skills/${name}/SKILL.md`),
      skill(
        name,
        short
          ? `Job ${i}.`
          : `Does job number ${i} for the project, described at some length so the list grows.`,
        body,
      ),
    );
  }
  // readOnly: an embedder's registry with skill_read and no skill_search.
  const registry = readOnly
    ? new ToolRegistry(toolContracts).register("skill_read", {
        id: "read",
        version: "1",
        execute: (input, { knowledge }) => knowledge.readSkill(input),
      })
    : createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const seen = {};
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    skills,
    transport: {
      run: async ({ messages, tools }) => {
        seen.catalogue = messages.find((m) =>
          m.content.startsWith("Workspace skill catalogue"),
        ).content;
        seen.tools = tools.definitions.map((d) => d.name);
        if (seen.tools.includes("skill_search")) {
          seen.search = await tools.call({
            name: "skill_search",
            id: "s",
            arguments: { query: "flux capacitor" },
          });
          seen.empty = await tools.call({
            name: "skill_search",
            id: "e",
            arguments: { query: "nonexistentword" },
          });
        }
        seen.read = await tools.call({
          name: "skill_read",
          id: "r",
          arguments: { name: `skill-${String(count - 1).padStart(2, "0")}` },
        });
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
  seen.listed = await engine.listSkills(chat.id);
  const turn = await engine.send(chat.id, "Use a skill.", route.id);
  seen.tag = turn.messages.at(-1).metrics.skills;
  return seen;
}

test("with 60 skills workspace@2 lists those within its budget, says how many are left out, and search finds one of them by its body", async (t) => {
  const seen = await run(t, { count: 60, skills: workspaceSkillsV2 });
  const lines = seen.catalogue.split("\n").slice(1);
  const note = lines.pop();
  const listed = lines.length;
  assert.ok(listed > 0 && listed < 60, `listed ${listed}`);
  assert.ok(lines.join("\n").length <= 8000);
  assert.equal(note, `(${60 - listed} more skills are not listed; find them with skill_search)`);
  // The last skill is past the budget, and only its body has the words.
  assert.doesNotMatch(seen.catalogue, /skill-59/);
  assert.ok(seen.tools.includes("skill_search"));
  assert.equal(seen.search.isError, false);
  assert.match(seen.search.content, /^Workspace skill search results for: flux capacitor/);
  assert.match(
    seen.search.content,
    /\n1\. skill-59: .*\n {3}source: .*skill-59\/SKILL\.md\n {3}> Calibrate the flux capacitor before use\./,
  );
  assert.match(seen.empty.content, /^No workspace skill matches: nonexistentword/);
  // What the list leaves out can still be read, and the composer still offers it.
  assert.equal(seen.read.isError, false);
  assert.equal(seen.listed.length, 60);
  assert.equal(seen.tag, "workspace@2");
});

test("with 14 skills workspace@2 lists them all and still offers search", async (t) => {
  const seen = await run(t, { count: 14, skills: workspaceSkillsV2 });
  assert.equal(seen.catalogue.split("\n").length, 15);
  assert.doesNotMatch(seen.catalogue, /not listed/);
  assert.ok(seen.tools.includes("skill_search"));
  assert.match(seen.search.content, /1\. skill-13:/);
});

test("workspace@1 lists every skill and has no search", async (t) => {
  const seen = await run(t, { count: 60, skills: workspaceSkills });
  assert.equal(seen.catalogue.split("\n").length, 61);
  assert.ok(!seen.tools.includes("skill_search"));
  assert.equal(seen.tag, "workspace@1");
});

test("the list stops at its skill count even within its characters, and says one left out in the singular", async (t) => {
  const capped = (skills) => ({
    ...workspaceSkillsV2,
    version: 9,
    listBudget: { skills, chars: 8000 },
  });
  let seen = await run(t, { count: 12, skills: capped(5), short: true });
  let lines = seen.catalogue.split("\n").slice(1);
  assert.equal(lines.pop(), "(7 more skills are not listed; find them with skill_search)");
  assert.equal(lines.length, 5);
  seen = await run(t, { count: 6, skills: capped(5), short: true });
  lines = seen.catalogue.split("\n").slice(1);
  assert.equal(lines.pop(), "(1 more skill is not listed; find them with skill_search)");
});

test("without skill_search in the registry, workspace@2 neither offers it nor cuts the list", async (t) => {
  const seen = await run(t, { count: 60, skills: workspaceSkillsV2, readOnly: true });
  assert.deepEqual(seen.tools, ["skill_read"]);
  assert.equal(seen.catalogue.split("\n").length, 61);
  assert.doesNotMatch(seen.catalogue, /not listed/);
});
