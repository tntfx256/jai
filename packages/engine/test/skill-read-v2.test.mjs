import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ToolRegistry, roles, toolContracts } from "../src/tools/registry.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { workspaceSkills } from "../../plugins/skills/src/skills.ts";

const LIMIT = 128 * 1024;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const skillText = (name, description, body) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
async function put(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}
/** A long procedure body whose size is known and whose lines can be told apart. */
const lines = (count, prefix = "Step") =>
  Array.from(
    { length: count },
    (_, i) =>
      `${prefix} ${String(i).padStart(4, "0")}: do the thing and then check the result carefully.\n`,
  ).join("");

/** Texts that stress the cut: each is several pages long, and a page must end on a character, however it is escaped. */
const variants = {
  "ascii.md": lines(700),
  "persian.md": "این یک جمله آزمایشی فارسی است؛ «نقل قول» و اعداد ۱۲۳۴۵.\n".repeat(700),
  "emoji.md": "a" + "😀 family 👨‍👩‍👧 flag 🇹🇷 🎉\n".repeat(900),
  "crlf.md": "first line\r\nsecond line with \r alone and \n alone\r\n".repeat(900),
  "quotes.md": 'say "hi" \\ path C:\\dir\\file \\"escaped\\" \t tab\n'.repeat(700),
  "control.md": "x\u0001y\u001fz\u007f\u2028\u2029\n".repeat(2500),
};
/**
 * One workspace with the skills both readers are held against: a short skill with every kind of resource, a procedure
 * that fits 128 KiB but not one v1 result, a procedure over 128 KiB, and a malformed one.
 */
async function world(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-read-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const folder = path.join(home, "project"),
    skills = path.join(folder, ".agents/skills");
  const demo = path.join(skills, "demo");
  await put(
    path.join(demo, "SKILL.md"),
    skillText("demo", "sample procedure", "Do the demo steps.\n"),
  );
  await put(path.join(demo, "ref.md"), "reference text\n");
  await put(path.join(demo, "big.md"), "b".repeat(20_000));
  await put(path.join(demo, "huge.md"), "h".repeat(LIMIT + 1));
  await put(path.join(demo, "binary.bin"), Buffer.from([0xff, 0xfe, 0x41]));
  await put(path.join(demo, "nul.bin"), Buffer.from("a\0b"));
  await put(path.join(demo, "sub/note.md"), "nested note\n");
  await put(path.join(home, "outside.txt"), "outside the skill\n");
  await fs.symlink(path.join(home, "outside.txt"), path.join(demo, "escape.md"));
  await fs.symlink(path.join(demo, "ref.md"), path.join(demo, "inner-link.md"));
  for (const [file, text] of Object.entries(variants)) await put(path.join(demo, file), text);
  await put(path.join(skills, "long/SKILL.md"), skillText("long", "a long procedure", lines(500)));
  await put(
    path.join(skills, "hugeproc/SKILL.md"),
    skillText("hugeproc", "too large to read", "x".repeat(LIMIT)),
  );
  await put(path.join(skills, "broken/SKILL.md"), "no frontmatter here");
  return { home, folder, demo, skills };
}
/** The temporary home is replaced by a token, so recorded results do not depend on where the test ran. */
const tokens = (home, value) => JSON.parse(JSON.stringify(value).replaceAll(home, "<home>"));

// The first reader, v1, is held to its recorded output: this block must pass unchanged before and after v2 is added.
test("v1 reads, errors and activates exactly as before", async (t) => {
  const w = await world(t);
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  const read = (input) => snap.readSkill(input);
  const source = (name) => path.join(w.skills, name, "SKILL.md");
  const demoText = skillText("demo", "sample procedure", "Do the demo steps.\n");
  const decodeError = (() => {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from([0xff, 0xfe, 0x41]));
    } catch (error) {
      return error.message;
    }
  })();
  const expected = [
    [
      { name: "demo" },
      { content: `Skill procedure: ${source("demo")} (sha256: ${sha(demoText)})\n\n${demoText}` },
    ],
    [
      { name: "demo", path: "SKILL.md" },
      { content: `Skill procedure: ${source("demo")} (sha256: ${sha(demoText)})\n\n${demoText}` },
    ],
    [
      { name: "demo", source: source("demo") },
      { content: `Skill procedure: ${source("demo")} (sha256: ${sha(demoText)})\n\n${demoText}` },
    ],
    [
      { name: "demo", path: "ref.md" },
      {
        content: `Skill resource: ${path.join(w.demo, "ref.md")} (sha256: ${sha("reference text\n")})\n\nreference text\n`,
      },
    ],
    [
      { name: "demo", path: "inner-link.md" },
      {
        content: `Skill resource: ${path.join(w.demo, "inner-link.md")} (sha256: ${sha("reference text\n")})\n\nreference text\n`,
      },
    ],
    [
      { name: "demo", path: "sub/note.md" },
      {
        content: `Skill resource: ${path.join(w.demo, "sub/note.md")} (sha256: ${sha("nested note\n")})\n\nnested note\n`,
      },
    ],
    [
      { name: "demo", path: "nul.bin" },
      {
        content: `Skill resource: ${path.join(w.demo, "nul.bin")} (sha256: ${sha("a\0b")})\n\na\0b`,
      },
    ],
    [
      { name: "demo", path: "big.md" },
      { content: "Source size 20000 bytes exceeds 16000 bytes", isError: true },
    ],
    [
      { name: "demo", path: "huge.md" },
      { content: `Source size ${LIMIT + 1} bytes exceeds 16000 bytes`, isError: true },
    ],
    [
      { name: "demo", path: "binary.bin" },
      { content: decodeError, isError: true },
    ],
    [
      { name: "demo", path: "escape.md" },
      { content: "Resource escapes the skill directory", isError: true },
    ],
    [
      { name: "demo", path: "sub" },
      { content: "Source is not a regular file", isError: true },
    ],
    [
      { name: "demo", path: "missing.md" },
      {
        content: `ENOENT: no such file or directory, realpath '${path.join(w.demo, "missing.md")}'`,
        isError: true,
      },
    ],
    [
      { name: "demo", path: "../x" },
      { content: "Resource must be within the skill directory", isError: true },
    ],
    [
      { name: "demo", path: "sub/../ref.md" },
      { content: "Resource must be within the skill directory", isError: true },
    ],
    [
      { name: "demo", path: "/etc/passwd" },
      { content: "Resource must be within the skill directory", isError: true },
    ],
    [
      { name: "long" },
      {
        content: `${source("long")}: Skill procedure exceeds 16000 bytes with attribution`,
        isError: true,
      },
    ],
    [
      { name: "long", path: "SKILL.md" },
      {
        content: `${source("long")}: Skill procedure exceeds 16000 bytes with attribution`,
        isError: true,
      },
    ],
    [
      { name: "hugeproc" },
      {
        content: `${source("hugeproc")}: Source size ${skillText("hugeproc", "too large to read", "x".repeat(LIMIT)).length} bytes exceeds ${LIMIT} bytes`,
        isError: true,
      },
    ],
    [
      { name: "broken" },
      { content: `${source("broken")}: Missing or malformed skill frontmatter`, isError: true },
    ],
    [{ name: "nope" }, { content: "Skill not found: nope", isError: true }],
    [
      { name: "demo", source: "/not/a/source" },
      { content: "Skill not found: demo", isError: true },
    ],
  ];
  const actual = [];
  for (const [input] of expected) actual.push([input, await read(input)]);
  assert.deepEqual(actual, expected);
  // Resources are read once per snapshot, and activation marks the procedure only after a whole read.
  assert.deepEqual(
    snap.sources
      .filter((s) => s.kind === "skill-resource")
      .map((s) => [path.relative(w.demo, s.source), s.hash, s.size, s.status]),
    [
      ["ref.md", sha("reference text\n"), 15, "selected"],
      ["inner-link.md", sha("reference text\n"), 15, "selected"],
      ["sub/note.md", sha("nested note\n"), 12, "selected"],
      ["nul.bin", sha("a\0b"), 3, "selected"],
    ],
  );
  assert.deepEqual(
    snap.sources
      .filter((s) => s.kind === "skill")
      .map((s) => [path.basename(path.dirname(s.source)), s.status, s.reason, s.activated]),
    [
      ["broken", "skipped", "Missing or malformed skill frontmatter", undefined],
      ["demo", "selected", undefined, true],
      [
        "hugeproc",
        "skipped",
        `Source size ${skillText("hugeproc", "too large to read", "x".repeat(LIMIT)).length} bytes exceeds ${LIMIT} bytes`,
        undefined,
      ],
      ["long", "skipped", "Skill procedure exceeds 16000 bytes with attribution", undefined],
    ],
  );
  assert.deepEqual(
    snap.catalog.map(({ name, description, error }) => ({ name, description, error })),
    [
      { name: "broken", description: "", error: "Missing or malformed skill frontmatter" },
      { name: "demo", description: "sample procedure", error: undefined },
      {
        name: "hugeproc",
        description: "",
        error: `Source size ${skillText("hugeproc", "too large to read", "x".repeat(LIMIT)).length} bytes exceeds ${LIMIT} bytes`,
      },
      {
        name: "long",
        description: "a long procedure",
        error: "Skill procedure exceeds 16000 bytes with attribution",
      },
    ],
  );
  void tokens;
});

const route = { id: "one", provider: "test", account: "A", model: "model" };
/** One engine turn in the workspace on the chosen arm; `run` is the transport's model, which receives the turn's tools. */
async function engineTurn(t, w, { selection = {}, run, setup }) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-engine-")));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch"), selection });
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "db"),
    routes: [route],
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home: w.home }),
    transport: { run },
  });
  t.after(async () => {
    if (!engine.closed) {
      engine.interruptRuns();
      await engine.whenIdle();
      engine.close();
    }
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  setup?.(engine);
  const chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, w.folder);
  const turn = await engine.send(chat.id, "hello", route.id);
  return { engine, chat, turn };
}
/** What a turn tells the model about skills: the catalogue, any instruction about it, and the tool's definition. */
const skillPrompt = async (t, w, selection) => {
  let seen;
  await engineTurn(t, w, {
    selection,
    run: async ({ messages, tools }) => {
      seen = {
        instruction: messages
          .filter((m) => m.role === "system" && m.instructions && m.content.includes("skill_read"))
          .map((m) => m.content),
        catalogue: messages
          .filter((m) => m.role === "system" && m.content.startsWith("Workspace skill catalogue"))
          .map((m) => m.content),
        definition: tools.definitions.find((d) => d.name === "skill_read"),
      };
      return "done";
    },
  });
  return { ...seen, catalogue: seen.catalogue.map((text) => text.replaceAll(w.home, "<home>")) };
};
const v1Definition = {
  name: "skill_read",
  parallel: true,
  description:
    "Read a catalogued workspace skill. JAI supplies the selected SKILL.md as procedure. Set source to choose an exact catalogued alternative and path to read one resource relative to that skill. Resources are reference material.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", description: "The skill name from the catalogue.", maxLength: 128 },
      source: {
        type: "string",
        description: "The exact source label from the catalogue, when choosing a particular copy.",
        maxLength: 2048,
      },
      path: {
        type: "string",
        description: "Optional path to a supporting resource, relative to the skill directory.",
        maxLength: 1024,
      },
    },
  },
};
const catalogueLine = (name, description, revision, unavailable) =>
  JSON.stringify({
    name,
    description,
    source: `<home>/project/.agents/skills/${name}/SKILL.md`,
    ...(revision ? { revision } : {}),
    ...(unavailable ? { unavailable } : {}),
  });
const v1Lines = [
  catalogueLine("broken", "", sha("no frontmatter here"), "Missing or malformed skill frontmatter"),
  catalogueLine(
    "demo",
    "sample procedure",
    sha(skillText("demo", "sample procedure", "Do the demo steps.\n")),
  ),
  catalogueLine(
    "hugeproc",
    "",
    undefined,
    `Source size ${skillText("hugeproc", "too large to read", "x".repeat(LIMIT)).length} bytes exceeds ${LIMIT} bytes`,
  ),
  catalogueLine(
    "long",
    "a long procedure",
    sha(skillText("long", "a long procedure", lines(500))),
    "Skill procedure exceeds 16000 bytes with attribution",
  ),
];
const one = { skill_read: "jai-workspace-skill@1" };

test("v1 stays selectable and its catalogue and definition are unchanged", async (t) => {
  const w = await world(t);
  const seen = await skillPrompt(t, w, one);
  // JAI says nothing of its own about how to use the catalogue.
  assert.deepEqual(seen.instruction, []);
  assert.deepEqual(seen.catalogue, [`Workspace skill catalogue:\n${v1Lines.join("\n")}`]);
  assert.deepEqual(seen.definition, v1Definition);
});

// ---- Version 2: the contract and the registry ----

const two = { skill_read: "jai-workspace-skill@2" };
const findBinding = (registry, selection = {}) =>
  registry.snapshot(selection).find((binding) => binding.definition.name === "skill_read");
async function withRegistry(t, selection = {}, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-registry-"));
  const registry = createMacTools({ workspaceRoot: dir, selection, ...options });
  t.after(async () => {
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return registry;
}

test("skill_read version 2 is the default of the Mac tools, and version 1 is selected with a profile", async (t) => {
  const registry = await withRegistry(t);
  // A binding taken with no override is the registry's selection: the default.
  const standing = findBinding(registry),
    v1 = findBinding(registry, one),
    v2 = findBinding(registry, two);
  assert.deepEqual(
    [standing.id, standing.version, standing.contractVersion],
    ["jai-workspace-skill", "2", "2"],
  );
  assert.deepEqual(standing.definition, v2.definition);
  assert.deepEqual(
    [v1.id, v1.version, v1.contractVersion],
    ["jai-workspace-skill", "1", undefined],
  );
  assert.deepEqual([v2.id, v2.version, v2.contractVersion], ["jai-workspace-skill", "2", "2"]);
  assert.deepEqual(v1.definition, v1Definition);
  assert.notDeepEqual(standing.definition, v1Definition);
  // A caller's selection of skill_read wins over the default, and a selection of another slot leaves the default alone.
  const pinned = findBinding(await withRegistry(t, one));
  assert.deepEqual(
    [pinned.version, pinned.contractVersion, pinned.definition],
    ["1", undefined, v1Definition],
  );
  const other = findBinding(await withRegistry(t, { bash: "mac-bash@1" }));
  assert.deepEqual([other.version, other.contractVersion], ["2", "2"]);
  assert.deepEqual(findBinding(await withRegistry(t, two)).definition, v2.definition);
  // A selection is a plain own property, which survives the spread a profile or a runner makes of a binding.
  assert.equal({ ...v2 }.contractVersion, "2");
  // The registry's own rule is unchanged: a slot defaults to its first registered implementation, so version 1 is first and the Mac tools choose version 2.
  const bare = new ToolRegistry()
    .register("skill_read", { id: "jai-workspace-skill", version: "1", execute() {} })
    .register("skill_read", {
      id: "jai-workspace-skill",
      version: "2",
      contractVersion: "2",
      execute() {},
    });
  assert.equal(findBinding(bare).version, "1");
  assert.throws(
    () =>
      new ToolRegistry().register("skill_read", {
        id: "x",
        version: "1",
        contractVersion: "3",
        execute() {},
      }),
    /Unknown contract version for skill_read/,
  );
});

test("only the version 2 skill_read is retained, and it is the default: version 1, the memory tools, bash and the file tools are not", async (t) => {
  const registry = await withRegistry(t, {}, { fileTools: true });
  const retained = (selection = {}) =>
    registry
      .snapshot(selection)
      .filter(
        (binding) =>
          binding.definition.retain !== undefined ||
          roles.some((role) => binding.definitionFor(role).retain !== undefined),
      )
      .map((binding) => binding.definition.name);
  // Version 2 is the default, so skill_read is the one retained tool of the default profile; version 1 retains nothing.
  assert.deepEqual(retained(), ["skill_read"]);
  assert.deepEqual(retained(one), []);
  const names = registry.snapshot().map((binding) => binding.definition.name);
  for (const name of [
    "bash",
    "memory_read",
    "memory_search",
    "chat_search",
    "attachment_read",
    "read_file",
    "edit_file",
    "search_files",
    "skill_read",
  ])
    assert.ok(names.includes(name), name);
  assert.equal("retain" in findBinding(registry, one).definition, false);
  // The slot contracts the registry is built from, and so version 1, carry no flag: it is set on the version 2 contract alone, which only a registration that asks for contract version 2 reaches.
  assert.deepEqual(
    toolContracts.filter((contract) => "retain" in contract),
    [],
  );
  assert.deepEqual(findBinding(registry, one).definition, v1Definition);
  // Version 2 alone is retained, for every role that is offered it, and the flag is the slot's contract, not a result of the selection.
  assert.deepEqual(retained(two), ["skill_read"]);
  const v2 = findBinding(registry);
  assert.equal(v2.version, "2");
  assert.equal(v2.definition.retain, true);
  for (const role of roles) assert.equal(v2.definitionFor(role).retain, true, role);
  assert.equal(v2.definition.parallel, true);
  // The managed bash contract and a second implementation of bash are no more retained than the first.
  assert.deepEqual(retained({ bash: "mac-bash@1", skill_read: "jai-workspace-skill@2" }), [
    "skill_read",
  ]);
  // A contract set up by a caller carries the flag into the definition, and one without it does not.
  const contract = (name) => ({
    name,
    description: "x",
    inputSchema: { type: "object" },
    parse: (input) => input,
  });
  const custom = new ToolRegistry([{ ...contract("a"), retain: true }, contract("b")])
    .register("a", { id: "a", version: "1", execute() {} })
    .register("b", { id: "b", version: "1", execute() {} });
  assert.deepEqual(
    custom.snapshot().map((binding) => [binding.definition.name, binding.definition.retain]),
    [
      ["a", true],
      ["b", undefined],
    ],
  );
});

test("the version 2 contract adds only a cursor, and refuses what version 1 refuses", async (t) => {
  const registry = await withRegistry(t);
  const v1 = findBinding(registry, one),
    v2 = findBinding(registry, two);
  assert.equal(
    v2.definition.description,
    "Read a skill procedure or one resource in its package. Choose an alternate by exact source. A non-null next_cursor means the text continues: call again with the same name, source and path plus that cursor, and reach a null next_cursor before you rely on the text or say something is not in it.",
  );
  assert.equal(v2.definition.parallel, true);
  assert.deepEqual(v2.definition.inputSchema.required, ["name"]);
  assert.equal(v2.definition.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(v2.definition.inputSchema.properties), [
    "name",
    "source",
    "path",
    "cursor",
  ]);
  assert.equal(v2.definition.inputSchema.properties.cursor.maxLength, 8192);
  for (const key of ["name", "source", "path"])
    assert.deepEqual(
      v2.definition.inputSchema.properties[key],
      v1.definition.inputSchema.properties[key],
    );
  assert.deepEqual(v2.parse({ name: "demo" }), { name: "demo" });
  assert.deepEqual(
    v2.parse({ name: "demo", source: "/a/SKILL.md", path: "ref.md", cursor: "c".repeat(8192) }),
    { name: "demo", source: "/a/SKILL.md", path: "ref.md", cursor: "c".repeat(8192) },
  );
  for (const bad of [
    {},
    { name: "" },
    { name: "  " },
    { name: "x".repeat(129) },
    { name: "demo", cursor: "c".repeat(8193) },
    { name: "demo", cursor: "" },
    { name: "demo", cursor: 5 },
    { name: "demo", cursor: "a\0b" },
    { name: "demo", offset: 1 },
    { name: "demo", path: "x".repeat(1025) },
    { name: "demo", source: "s".repeat(2049) },
    null,
    [],
    "demo",
  ]) {
    assert.throws(
      () => v2.parse(bad),
      /skill_read|argument object/,
      JSON.stringify(bad)?.slice(0, 60),
    );
  }
  // Version 1 does not take a cursor.
  assert.throws(() => v1.parse({ name: "demo", cursor: "abc" }), /Unknown argument for skill_read/);
});

// ---- Version 2: resources ----

const readerFor = (snap) => (input) => snap.readSkillPage(input);
const paged = (knowledge, w) =>
  knowledge.snapshot({ selectSkills: workspaceSkills.select, folder: w.folder, pagedSkills: true });
const parsePage = (result) => {
  assert.ok(!result.isError, result.content.slice(0, 300));
  return JSON.parse(result.content);
};
/** Every page of one selector, following the cursors, as the parsed results and their serialized lengths. */
async function readPages(read, selector) {
  const out = [];
  let cursor;
  for (let i = 0; i < 200; i++) {
    const result = await read({ ...selector, ...(cursor ? { cursor } : {}) });
    out.push({ page: parsePage(result), length: result.content.length });
    cursor = out.at(-1).page.next_cursor;
    if (cursor === null) return out;
  }
  throw Error("the cursors never ended");
}
const error = (result) => {
  assert.equal(result.isError, true, result.content.slice(0, 300));
  const { error: body, ...rest } = JSON.parse(result.content);
  assert.deepEqual(rest, {});
  assert.deepEqual(Object.keys(body), ["code", "message"]);
  return body;
};
const assertTiled = (pages, text) => {
  assert.equal(pages.map(({ page }) => page.text).join(""), text);
  assert.ok(
    pages.every(({ page }) => page.text.isWellFormed()),
    "a page ends inside a surrogate pair",
  );
  assert.ok(pages.every(({ length }) => length <= 16000));
  // Only the last page may stop short: every other one is full to within an escape and the cursor's width.
  assert.ok(
    pages.slice(0, -1).every(({ length }) => length >= 15980),
    pages.map((p) => p.length).join(),
  );
};

test("resource pages reassemble exactly, within 16,000 characters, whatever the text", async (t) => {
  const w = await world(t);
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  const read = readerFor(snap);
  for (const [file, text] of Object.entries(variants)) {
    const pages = await readPages(read, { name: "demo", path: file });
    assert.ok(pages.length > 1, file);
    assertTiled(pages, text);
    const [first] = pages;
    assert.deepEqual(Object.keys(first.page), [
      "name",
      "source",
      "path",
      "kind",
      "scope",
      "revision",
      "text",
      "next_cursor",
    ]);
    assert.deepEqual(
      { ...first.page, text: "", next_cursor: null },
      {
        name: "demo",
        source: path.join(w.demo, "SKILL.md"),
        path: file,
        kind: "resource",
        scope: "project",
        revision: sha(text),
        text: "",
        next_cursor: null,
      },
    );
    assert.ok(pages.every(({ page }) => page.revision === sha(text) && page.path === file));
    assert.equal(pages.at(-1).page.next_cursor, null);
    // Read again, the pages are the same ones.
    assert.deepEqual(
      (await readPages(read, { name: "demo", path: file })).map(({ page }) => page.text),
      pages.map(({ page }) => page.text),
    );
  }
  // The same file named another way is the same read, under its relative path.
  assert.equal(parsePage(await read({ name: "demo", path: "./ref.md" })).path, "ref.md");
  assert.equal(parsePage(await read({ name: "demo", path: "sub//note.md" })).path, "sub/note.md");
  // A short resource is one page with no cursor, and a resource v1 cannot return is paged.
  assert.deepEqual(
    parsePage(await read({ name: "demo", path: "ref.md" })).text,
    "reference text\n",
  );
  assert.equal(
    (await readPages(read, { name: "demo", path: "big.md" })).map(({ page }) => page.text).join(""),
    "b".repeat(20_000),
  );
  // A resource is recorded once, however many pages were read.
  assert.deepEqual(
    snap.sources
      .filter((s) => s.kind === "skill-resource")
      .map((s) => path.relative(w.demo, s.source))
      .sort(),
    [
      "ascii.md",
      "big.md",
      "control.md",
      "crlf.md",
      "emoji.md",
      "persian.md",
      "quotes.md",
      "ref.md",
      "sub/note.md",
    ],
  );
  assert.equal(snap.sources.filter((s) => s.source.endsWith("ascii.md")).length, 1);
  assert.ok(
    snap.sources
      .filter((s) => s.kind === "skill-resource")
      .every((s) => s.status === "selected" && s.scope === "project"),
  );
});

test("the largest allowed resource is paged to the end, and one byte more is refused", async (t) => {
  const w = await world(t);
  const exact = "é".repeat(LIMIT / 2);
  await put(path.join(w.demo, "exact.md"), exact);
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  assertTiled(await readPages(readerFor(snap), { name: "demo", path: "exact.md" }), exact);
  assert.deepEqual(
    error(await snap.readSkillPage({ name: "demo", path: "huge.md" })).code,
    "unreadable",
  );
});

test("cursors belong to one snapshot, skill, path and revision, and anything else is stale", async (t) => {
  const w = await world(t);
  const knowledge = createWorkspaceKnowledge({ home: w.home });
  const snap = await knowledge.snapshot({ selectSkills: workspaceSkills.select, folder: w.folder });
  const other = await knowledge.snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  const first = parsePage(await snap.readSkillPage({ name: "demo", path: "ascii.md" }));
  const cursor = first.next_cursor;
  assert.match(cursor, /^[0-9a-z]+\.[A-Za-z0-9_-]{43}$/);
  const stale = async (input, reader = snap) => {
    const body = error(await reader.readSkillPage(input));
    assert.equal(body.code, "stale_cursor", body.message);
  };
  // The same selector continues.
  const second = parsePage(await snap.readSkillPage({ name: "demo", path: "ascii.md", cursor }));
  assert.ok(second.text.length > 0 && variants["ascii.md"].startsWith(first.text + second.text));
  // Another file, another path spelled the same way, another snapshot, a forged or damaged cursor.
  await stale({ name: "demo", path: "quotes.md", cursor });
  await stale({ name: "demo", path: "sub/note.md", cursor });
  await stale({ name: "demo", path: "ascii.md", cursor }, other);
  const [offset, mac] = cursor.split(".");
  for (const forged of [
    `${(parseInt(offset, 36) + 1).toString(36)}.${mac}`,
    `${offset}.${mac.slice(0, -1)}${mac.at(-1) === "A" ? "B" : "A"}`,
    `${offset}.${mac.slice(1)}`,
    mac,
    `${offset}`,
    `.${mac}`,
    `${offset}.${mac}.${mac}`,
    `0.${mac}`,
    `${offset}.${"A".repeat(43)}`,
    `${offset.toUpperCase()}.${mac}`,
    `0${offset}.${mac}`,
    " " + cursor,
    cursor + " ",
    "garbage",
  ])
    await stale({ name: "demo", path: "ascii.md", cursor: forged });
  // An offset at or past the end of the text is never issued.
  await stale({ name: "demo", path: "ref.md", cursor: `f.${mac}` });
});

test("a cursor does not outlive its selector: a dropped source or a different copy is stale", async (t) => {
  const w = await world(t);
  const shared = path.join(w.home, ".agents/skills/dup");
  await put(path.join(shared, "SKILL.md"), skillText("dup", "shared copy", "shared body\n"));
  await put(path.join(shared, "notes.md"), lines(900));
  await put(
    path.join(w.skills, "dup/SKILL.md"),
    skillText("dup", "project copy", "project body\n"),
  );
  await put(path.join(w.skills, "dup/notes.md"), lines(900, "Project"));
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  const projectCopy = path.join(w.skills, "dup/SKILL.md"),
    sharedCopy = path.join(shared, "SKILL.md");
  // Precedence is the catalogue's: the project's copy is the default, and the shared copy is read by its exact source.
  assert.deepEqual(
    snap.catalog.filter((c) => c.name === "dup").map((c) => c.source),
    [projectCopy, sharedCopy],
  );
  const byDefault = parsePage(await snap.readSkillPage({ name: "dup", path: "notes.md" }));
  const byProject = parsePage(
    await snap.readSkillPage({ name: "dup", source: projectCopy, path: "notes.md" }),
  );
  const bySource = parsePage(
    await snap.readSkillPage({ name: "dup", source: sharedCopy, path: "notes.md" }),
  );
  assert.deepEqual(
    [byDefault.source, byDefault.scope, byProject.source, bySource.source, bySource.scope],
    [projectCopy, "project", projectCopy, sharedCopy, "shared"],
  );
  assert.match(byDefault.text, /^Project 0000/);
  assert.match(bySource.text, /^Step 0000/);
  assert.equal(byDefault.text, byProject.text);
  // The default's cursor continues with or without the source it resolves to, and not on the other copy.
  assert.ok(
    parsePage(
      await snap.readSkillPage({ name: "dup", path: "notes.md", cursor: byDefault.next_cursor }),
    ),
  );
  assert.ok(
    parsePage(
      await snap.readSkillPage({
        name: "dup",
        source: projectCopy,
        path: "notes.md",
        cursor: byDefault.next_cursor,
      }),
    ),
  );
  assert.equal(
    error(
      await snap.readSkillPage({
        name: "dup",
        source: sharedCopy,
        path: "notes.md",
        cursor: byDefault.next_cursor,
      }),
    ).code,
    "stale_cursor",
  );
  // A cursor from an explicit alternate does not continue on the default.
  assert.equal(
    error(await snap.readSkillPage({ name: "dup", path: "notes.md", cursor: bySource.next_cursor }))
      .code,
    "stale_cursor",
  );
  assert.ok(
    parsePage(
      await snap.readSkillPage({
        name: "dup",
        source: sharedCopy,
        path: "notes.md",
        cursor: bySource.next_cursor,
      }),
    ),
  );
});

test("a cursor is bound to its source even when two copies hold the same text", async (t) => {
  const w = await world(t);
  const twin = [path.join(w.home, ".agents/skills/twin"), path.join(w.skills, "twin")];
  for (const dir of twin) {
    await put(path.join(dir, "SKILL.md"), skillText("twin", "the same in both places", lines(900)));
    await put(path.join(dir, "notes.md"), lines(900));
  }
  const snap = await paged(createWorkspaceKnowledge({ home: w.home }), w);
  const [shared, project] = twin.map((dir) => path.join(dir, "SKILL.md"));
  assert.deepEqual(
    snap.catalog.filter((c) => c.name === "twin").map((c) => c.source),
    [project, shared],
  );
  for (const path of ["notes.md", undefined]) {
    const selector = path ? { name: "twin", path } : { name: "twin" };
    const one = parsePage(await snap.readSkillPage({ ...selector, source: project })),
      other = parsePage(await snap.readSkillPage({ ...selector, source: shared }));
    assert.equal(one.revision, other.revision);
    assert.equal(
      error(await snap.readSkillPage({ ...selector, source: shared, cursor: one.next_cursor }))
        .code,
      "stale_cursor",
    );
    assert.equal(
      error(await snap.readSkillPage({ ...selector, source: project, cursor: other.next_cursor }))
        .code,
      "stale_cursor",
    );
    assert.ok(
      parsePage(
        await snap.readSkillPage({ ...selector, source: project, cursor: one.next_cursor }),
      ),
    );
  }
});

test("every error is {error:{code,message}} with the error flag, and the codes name the cause", async (t) => {
  const w = await world(t);
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  const code = async (input) => {
    const body = error(await snap.readSkillPage(input));
    assert.equal(typeof body.message, "string");
    assert.ok(body.message.length > 0);
    return body.code;
  };
  assert.equal(await code({ name: "nope" }), "not_found");
  assert.equal(
    await code({ name: "nope", source: path.join(w.skills, "demo/SKILL.md") }),
    "not_found",
  );
  assert.equal(await code({ name: "demo", source: "/not/a/source" }), "bad_source");
  assert.equal(
    await code({ name: "demo", source: path.join(w.skills, "long/SKILL.md") }),
    "bad_source",
  );
  assert.equal(await code({ name: "demo", source: "/not/a/source", path: "ref.md" }), "bad_source");
  assert.equal(await code({ name: "demo", path: "missing.md" }), "missing_resource");
  assert.equal(await code({ name: "demo", path: "sub/missing.md" }), "missing_resource");
  assert.equal(await code({ name: "demo", path: "ref.md/inside" }), "missing_resource");
  for (const bad of [
    "../x",
    "/etc/passwd",
    "sub/../../x",
    "..",
    "a\\..\\b",
    path.join(w.demo, "ref.md"),
    "escape.md",
  ])
    assert.equal(await code({ name: "demo", path: bad }), "invalid_path", bad);
  for (const bad of ["huge.md", "binary.bin", "nul.bin", "sub", "."])
    assert.equal(await code({ name: "demo", path: bad }), "unreadable", bad);
  assert.equal(await code({ name: "broken", path: "ref.md" }), "unreadable");
  assert.equal(await code({ name: "hugeproc", path: "ref.md" }), "unreadable");
  assert.equal(await code({ name: "demo", path: "ascii.md", cursor: "nope" }), "stale_cursor");
  // A missing resource is reported before a cursor is looked at, and a file that is not text before its cursor.
  assert.equal(
    await code({ name: "demo", path: "missing.md", cursor: "nope" }),
    "missing_resource",
  );
  assert.equal(await code({ name: "demo", path: "binary.bin", cursor: "nope" }), "unreadable");
  // A resource already read keeps its text for the rest of the turn. The skill directory replaced after discovery is
  // unavailable, as in version 1, for everything not read before.
  assert.equal(
    parsePage(await snap.readSkillPage({ name: "demo", path: "ref.md" })).text,
    "reference text\n",
  );
  await fs.rename(w.demo, w.demo + "-old");
  await put(path.join(w.demo, "fresh.md"), "replacement");
  assert.equal(await code({ name: "demo", path: "fresh.md" }), "unavailable");
  assert.equal(await code({ name: "demo", path: "persian.md" }), "unavailable");
  assert.equal(
    parsePage(await snap.readSkillPage({ name: "demo", path: "ref.md" })).text,
    "reference text\n",
  );
});

test("a symlink inside the skill is read, and one pointing out is invalid_path without naming its target", async (t) => {
  const w = await world(t);
  const snap = await createWorkspaceKnowledge({ home: w.home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: w.folder,
  });
  assert.equal(
    parsePage(await snap.readSkillPage({ name: "demo", path: "inner-link.md" })).text,
    "reference text\n",
  );
  assert.equal(
    parsePage(await snap.readSkillPage({ name: "demo", path: "inner-link.md" })).path,
    "inner-link.md",
  );
  const body = error(await snap.readSkillPage({ name: "demo", path: "escape.md" }));
  assert.equal(body.code, "invalid_path");
  assert.ok(!body.message.includes("outside.txt") && !body.message.includes(w.home));
  assert.ok(!JSON.stringify(body).includes("outside the skill"));
});

test("a skill in a linked worktree falls back to the primary checkout, and pages from there", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-fallback-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  const primary = path.join(home, "repo"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary);
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, "README.md"), "repo");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  // Local to the primary checkout, so the linked one does not have it: the skill is read from where it is.
  await put(
    path.join(primary, ".agents/skills/fb/SKILL.md"),
    skillText("fb", "kept in the primary checkout", "fallback body\n"),
  );
  await put(path.join(primary, ".agents/skills/fb/notes.md"), lines(800));
  const snap = await createWorkspaceKnowledge({ home }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: linked,
  });
  const source = path.join(primary, ".agents/skills/fb/SKILL.md");
  assert.deepEqual(
    snap.catalog.map((c) => [c.name, c.source]),
    [["fb", source]],
  );
  const pages = await readPages(readerFor(snap), { name: "fb", path: "notes.md" });
  assertTiled(pages, lines(800));
  assert.ok(pages.every(({ page }) => page.source === source));
  assert.equal(
    error(await snap.readSkillPage({ name: "fb", path: "../../../README.md" })).code,
    "invalid_path",
  );
});

// ---- Version 2: through the engine ----

test("resource pages travel through the real tool path untrimmed, and the history keeps no skill text", async (t) => {
  const w = await world(t);
  const results = [];
  const { engine, chat } = await engineTurn(t, w, {
    selection: two,
    run: async ({ tools }) => {
      let n = 0;
      for (const [file, text] of Object.entries(variants)) {
        let cursor;
        const pages = [];
        do {
          const result = await tools.call({
            id: `call-${n++}`,
            name: "skill_read",
            arguments: { name: "demo", path: file, ...(cursor ? { cursor } : {}) },
          });
          assert.equal(result.isError, false, result.content.slice(0, 300));
          assert.ok(
            !result.content.includes("[output trimmed]") &&
              !result.content.includes("[output truncated"),
          );
          assert.ok(result.content.length <= 16000);
          const page = JSON.parse(result.content);
          pages.push(page.text);
          cursor = page.next_cursor;
        } while (cursor);
        assert.equal(pages.join(""), text);
        results.push(file);
      }
      const refused = await tools.call({
        id: "refused",
        name: "skill_read",
        arguments: { name: "demo", path: "ascii.md", cursor: "nope" },
      });
      assert.equal(refused.isError, true);
      assert.equal(JSON.parse(refused.content).error.code, "stale_cursor");
      return "done";
    },
  });
  assert.deepEqual(results, Object.keys(variants));
  const calls = engine.listToolCalls(chat.id).filter((c) => c.name === "skill_read");
  assert.ok(calls.length > 15);
  assert.ok(calls.every((c) => c.implementation === "jai-workspace-skill" && c.version === "2"));
  assert.ok(
    calls.filter((c) => c.status === "complete").every((c) => c.result === "Workspace skill read"),
  );
  assert.doesNotMatch(JSON.stringify(calls), /Step 0001|reference text|escaped/);
  assert.equal(calls.at(-1).status, "error");
  assert.equal(JSON.parse(calls.at(-1).result).error.code, "stale_cursor");
});

// ---- Version 2: procedures, discovery and activation ----

const edgeText = (() => {
  const head = skillText("edge", "at the ceiling", "");
  return head + "e".repeat(LIMIT - head.length);
})();
const procedureOf = (file) => "p-" + file.replace(/\.md$/, "");
/** More procedures than v1 can return: one per stress text, and one of exactly 128 KiB. Added where a test needs them. */
async function addProcedures(w) {
  for (const [file, body] of Object.entries(variants))
    await put(
      path.join(w.skills, procedureOf(file), "SKILL.md"),
      skillText(procedureOf(file), `a procedure of ${file}`, body),
    );
  await put(path.join(w.skills, "edge/SKILL.md"), edgeText);
  await put(
    path.join(w.skills, "chain/SKILL.md"),
    skillText("chain", "five pages long", lines(1200)),
  );
}
const fullText = async (w, name) => fs.readFile(path.join(w.skills, name, "SKILL.md"), "utf8");
const rowOf = (snap, name) =>
  snap.sources.find((s) => s.kind === "skill" && s.source.endsWith(`/${name}/SKILL.md`));
const tooLong = "Skill procedure exceeds 16000 bytes with attribution";

test("procedure pages reassemble exactly, within 16,000 characters, whatever the text", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const snap = await paged(createWorkspaceKnowledge({ home: w.home }), w);
  const read = readerFor(snap);
  for (const name of [...Object.keys(variants).map(procedureOf), "long", "edge", "chain"]) {
    const text = await fullText(w, name),
      source = path.join(w.skills, name, "SKILL.md");
    const pages = await readPages(read, { name });
    assert.ok(pages.length > 1, name);
    assertTiled(pages, text);
    assert.deepEqual(
      { ...pages[0].page, text: "", next_cursor: null },
      {
        name,
        source,
        path: "SKILL.md",
        kind: "procedure",
        scope: "project",
        revision: sha(text),
        text: "",
        next_cursor: null,
      },
    );
    assert.equal(snap.catalog.find((c) => c.name === name).revision, sha(text));
    // The procedure is the same read however its path is written, and an explicit source changes nothing.
    for (const selector of [
      { name, path: "SKILL.md" },
      { name, path: "./SKILL.md" },
      { name, source },
      { name, source, path: "SKILL.md" },
    ]) {
      assert.deepEqual(
        (await readPages(read, selector)).map(({ page }) => page.text),
        pages.map(({ page }) => page.text),
        JSON.stringify(selector),
      );
    }
  }
  // A procedure that fits one page is one page, and carries no cursor.
  const demo = parsePage(await read({ name: "demo" }));
  assert.deepEqual(demo, {
    name: "demo",
    source: path.join(w.demo, "SKILL.md"),
    path: "SKILL.md",
    kind: "procedure",
    scope: "project",
    revision: sha(skillText("demo", "sample procedure", "Do the demo steps.\n")),
    text: skillText("demo", "sample procedure", "Do the demo steps.\n"),
    next_cursor: null,
  });
});

test("a procedure of exactly 128 KiB is read, and one byte more is unreadable", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  assert.equal(Buffer.byteLength(edgeText), LIMIT);
  const snap = await paged(createWorkspaceKnowledge({ home: w.home }), w);
  assert.equal(snap.catalog.find((c) => c.name === "edge").error, undefined);
  assert.equal(rowOf(snap, "edge").status, "selected");
  assert.equal(
    (await readPages(readerFor(snap), { name: "edge" })).map(({ page }) => page.text).join(""),
    edgeText,
  );
  const huge = snap.catalog.find((c) => c.name === "hugeproc");
  assert.match(huge.error, /exceeds 131072 bytes/);
  const body = error(await snap.readSkillPage({ name: "hugeproc" }));
  assert.equal(body.code, "unreadable");
  assert.match(body.message, /exceeds 131072 bytes/);
  assert.equal(error(await snap.readSkillPage({ name: "broken" })).code, "unreadable");
  assert.match(
    error(await snap.readSkillPage({ name: "broken" })).message,
    /Missing or malformed skill frontmatter/,
  );
});

test("the paged flag changes how an oversized procedure is listed and nothing else", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const knowledge = createWorkspaceKnowledge({ home: w.home });
  const off = await knowledge.snapshot({ selectSkills: workspaceSkills.select, folder: w.folder }),
    on = await paged(knowledge, w);
  const oversized = new Set(["long", "edge", "chain", ...Object.keys(variants).map(procedureOf)]);
  assert.deepEqual(
    on.catalog.map((c) => c.name),
    off.catalog.map((c) => c.name),
  );
  for (const [i, entry] of off.catalog.entries()) {
    if (oversized.has(entry.name)) {
      assert.equal(entry.error, tooLong, entry.name);
      const { error: _off, ...rest } = entry;
      assert.deepEqual(on.catalog[i], rest, entry.name);
    } else assert.deepEqual(on.catalog[i], entry, entry.name);
  }
  assert.equal(off.catalog.filter((c) => c.error).length, oversized.size + 2);
  assert.deepEqual(
    on.catalog.filter((c) => c.error).map((c) => c.name),
    ["broken", "hugeproc"],
  );
  for (const [i, row] of off.sources.entries()) {
    if (row.kind === "skill" && oversized.has(path.basename(path.dirname(row.source)))) {
      assert.deepEqual([row.status, row.reason], ["skipped", tooLong]);
      const { reason: _reason, ...selected } = row;
      assert.deepEqual(on.sources[i], { ...selected, status: "selected" });
    } else assert.deepEqual(on.sources[i], row);
  }
  for (const key of [
    "guides",
    "memory",
    "memoryCatalog",
    "memoryCatalogTotal",
    "memoryCatalogOmitted",
    "memoryReadable",
    "handWritten",
  ])
    assert.deepEqual(on[key], off[key], key);
  // The flag is off by default, and the readers are the same functions on both: only version 2 is told it is paged.
  assert.deepEqual(
    (
      await knowledge.snapshot({
        selectSkills: workspaceSkills.select,
        folder: w.folder,
        pagedSkills: false,
      })
    ).catalog,
    off.catalog,
  );
  // Version 1, on either snapshot, still refuses what it cannot return, in its own words.
  for (const snap of [off, on])
    assert.equal((await snap.readSkill({ name: "demo" })).isError, undefined);
  assert.equal(
    (await off.readSkill({ name: "long" })).content,
    `${path.join(w.skills, "long/SKILL.md")}: ${tooLong}`,
  );
  assert.equal(
    (await on.readSkill({ name: "long" })).content,
    `Skill procedure exceeds 16000 bytes: ${path.join(w.skills, "long/SKILL.md")}`,
  );
});

test("a procedure counts as active only after every page of it was delivered", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const knowledge = createWorkspaceKnowledge({ home: w.home });
  const active = (snap, name) => rowOf(snap, name).activated === true;
  const next = (snap, page) => snap.readSkillPage({ name: "chain", cursor: page.next_cursor });

  // Partial: no page but the last one activates it, and nothing else is activated.
  let snap = await paged(knowledge, w);
  let page = parsePage(await snap.readSkillPage({ name: "chain" }));
  const pages = [page];
  while (page.next_cursor) {
    assert.equal(active(snap, "chain"), false, `after page ${pages.length}`);
    page = parsePage(await next(snap, page));
    pages.push(page);
  }
  assert.ok(pages.length >= 4);
  assert.equal(active(snap, "chain"), true);
  assert.deepEqual(
    snap.sources.filter((s) => s.activated).map((s) => path.basename(path.dirname(s.source))),
    ["chain"],
  );

  // Out of order: pages read again, in any order, before the last one, are still a whole read, and none of them is one early.
  snap = await paged(knowledge, w);
  const first = parsePage(await snap.readSkillPage({ name: "chain" }));
  const second = parsePage(await next(snap, first));
  const third = parsePage(await next(snap, second));
  parsePage(await snap.readSkillPage({ name: "chain" }));
  parsePage(await next(snap, first));
  parsePage(await next(snap, second));
  assert.equal(active(snap, "chain"), false);
  let tail = third;
  while (tail.next_cursor) {
    assert.equal(active(snap, "chain"), false);
    tail = parsePage(await next(snap, tail));
  }
  assert.equal(active(snap, "chain"), true);

  // A page nobody could have been given, a cursor from another snapshot or one made up for the end, activates nothing.
  snap = await paged(knowledge, w);
  const elsewhere = await paged(knowledge, w);
  const foreign = parsePage(await elsewhere.readSkillPage({ name: "chain" }));
  const foreignLast = (async () => {
    let p = foreign;
    while (p.next_cursor) {
      const q = parsePage(await next(elsewhere, p));
      if (!q.next_cursor) return p;
      p = q;
    }
    return p;
  })();
  parsePage(await snap.readSkillPage({ name: "chain" }));
  const length = (await fullText(w, "chain")).length;
  for (const cursor of [
    foreign.next_cursor,
    (await foreignLast).next_cursor,
    `${length.toString(36)}.${foreign.next_cursor.split(".")[1]}`,
    `${(length - 1).toString(36)}.${foreign.next_cursor.split(".")[1]}`,
  ]) {
    assert.equal(error(await snap.readSkillPage({ name: "chain", cursor })).code, "stale_cursor");
  }
  assert.equal(active(snap, "chain"), false);

  // One page is a whole read at once; a resource is reference material and activates nothing; an error does not either.
  snap = await paged(knowledge, w);
  parsePage(await snap.readSkillPage({ name: "demo", path: "ref.md" }));
  parsePage(await snap.readSkillPage({ name: "chain", path: "SKILL.md" }));
  assert.deepEqual([active(snap, "demo"), active(snap, "chain")], [false, false]);
  parsePage(await snap.readSkillPage({ name: "demo" }));
  assert.equal(active(snap, "demo"), true);
  error(await snap.readSkillPage({ name: "hugeproc" }));
  assert.equal(active(snap, "hugeproc"), false);
});

test("pages read at the same time are as good as pages read one after another", async (t) => {
  const w = await world(t);
  const snap = await paged(createWorkspaceKnowledge({ home: w.home }), w);
  const first = parsePage(await snap.readSkillPage({ name: "long" }));
  const more = await Promise.all(
    [1, 2, 3, 4].map(() => snap.readSkillPage({ name: "long", cursor: first.next_cursor })),
  );
  assert.equal(new Set(more.map((r) => r.content)).size, 1);
  const files = await Promise.all(
    ["ascii.md", "ascii.md", "quotes.md"].map((file) =>
      snap.readSkillPage({ name: "demo", path: file }),
    ),
  );
  assert.equal(files[0].content, files[1].content);
  assert.equal(snap.sources.filter((s) => s.source.endsWith("ascii.md")).length, 1);
});

test("a cursor of a resource does not continue a procedure, and the reverse", async (t) => {
  const w = await world(t);
  const snap = await paged(createWorkspaceKnowledge({ home: w.home }), w);
  const resource = parsePage(
    await snap.readSkillPage({ name: "demo", path: "ascii.md" }),
  ).next_cursor;
  const procedure = parsePage(await snap.readSkillPage({ name: "long" })).next_cursor;
  assert.equal(
    error(await snap.readSkillPage({ name: "long", cursor: resource })).code,
    "stale_cursor",
  );
  assert.equal(
    error(await snap.readSkillPage({ name: "demo", cursor: resource })).code,
    "stale_cursor",
  );
  assert.equal(
    error(await snap.readSkillPage({ name: "demo", path: "ascii.md", cursor: procedure })).code,
    "stale_cursor",
  );
  assert.equal(
    error(await snap.readSkillPage({ name: "long", path: "SKILL.md", cursor: resource })).code,
    "stale_cursor",
  );
  assert.ok(
    parsePage(await snap.readSkillPage({ name: "long", path: "./SKILL.md", cursor: procedure }))
      .text,
  );
});

test("a procedure in a linked worktree falls back to the primary checkout and is read from there", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-fallback-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  const primary = path.join(home, "repo"),
    linked = path.join(home, "linked");
  await fs.mkdir(primary);
  git(primary, "init");
  git(primary, "config", "user.email", "test@example.test");
  git(primary, "config", "user.name", "Test");
  await put(path.join(primary, "README.md"), "repo");
  git(primary, "add", ".");
  git(primary, "commit", "-m", "fixture");
  git(primary, "worktree", "add", "-b", "linked", linked);
  const body = skillText("fb", "kept in the primary checkout", lines(900));
  await put(path.join(primary, ".agents/skills/fb/SKILL.md"), body);
  const knowledge = createWorkspaceKnowledge({ home });
  const source = path.join(primary, ".agents/skills/fb/SKILL.md");
  // Listed unavailable for version 1, available for version 2, which reads it in pages from the primary checkout.
  assert.equal(
    (await knowledge.snapshot({ selectSkills: workspaceSkills.select, folder: linked })).catalog[0]
      .error,
    tooLong,
  );
  const snap = await knowledge.snapshot({
    selectSkills: workspaceSkills.select,
    folder: linked,
    pagedSkills: true,
  });
  assert.deepEqual(
    snap.catalog.map((c) => [c.name, c.source, c.error]),
    [["fb", source, undefined]],
  );
  const pages = await readPages(readerFor(snap), { name: "fb" });
  assertTiled(pages, body);
  assert.ok(pages.every(({ page }) => page.source === source && page.path === "SKILL.md"));
  assert.equal(rowOf(snap, "fb").activated, true);
});

// ---- Version 2: an engine turn on each arm ----

const call = (tools, name, id, args) => tools.call({ id, name, arguments: args });
const readAll = async (tools, selector, prefix) => {
  const pages = [];
  for (let cursor, i = 0; i < 100; i++) {
    const result = await call(tools, "skill_read", `${prefix}-${i}`, {
      ...selector,
      ...(cursor ? { cursor } : {}),
    });
    assert.equal(result.isError, false, result.content.slice(0, 300));
    assert.ok(!result.content.includes("[output trimmed]") && result.content.length <= 16000);
    pages.push(JSON.parse(result.content));
    cursor = pages.at(-1).next_cursor;
    if (!cursor) return pages;
  }
  throw Error("the cursors never ended");
};
const catalogueOf = (messages) =>
  messages
    .find((m) => m.role === "system" && m.content.startsWith("Workspace skill catalogue"))
    .content.split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));

test("an engine turn on each arm: version 1 refuses a procedure it cannot return, version 2 lists it and reads it whole", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const arms = {};
  for (const [arm, selection] of [
    ["v1", one],
    ["v2", two],
  ]) {
    const seen = { snapshots: [] };
    arms[arm] = seen;
    const { turn } = await engineTurn(t, w, {
      selection,
      setup: (engine) => {
        const snapshot = engine.workspaceKnowledge.snapshot;
        engine.workspaceKnowledge.snapshot = (request) => {
          seen.snapshots.push(request.pagedSkills);
          return snapshot(request);
        };
      },
      run: async ({ messages, tools }) => {
        seen.catalogue = catalogueOf(messages);
        seen.definition = tools.definitions.find((d) => d.name === "skill_read");
        seen.demo = await call(tools, "skill_read", "demo", { name: "demo" });
        seen.long = await call(tools, "skill_read", "long", { name: "long" });
        seen.cursor = await call(tools, "skill_read", "cursor", { name: "demo", cursor: "abc" });
        if (arm === "v2") {
          seen.longPages = await readAll(tools, { name: "long" }, "long");
          seen.variantPages = {};
          for (const file of Object.keys(variants))
            seen.variantPages[file] = await readAll(tools, { name: procedureOf(file) }, file);
          seen.chainFirst = await call(tools, "skill_read", "chain", { name: "chain" });
          seen.huge = await call(tools, "skill_read", "huge", { name: "hugeproc" });
          seen.resource = await readAll(tools, { name: "demo", path: "quotes.md" }, "quotes");
        }
        return "done";
      },
    });
    seen.metrics = turn.messages.at(-1).metrics;
  }
  const { v1, v2 } = arms;
  assert.deepEqual(v1.snapshots, [false]);
  assert.deepEqual(v2.snapshots, [true]);
  // Same catalogue, same order; only the procedures too long for v1 are flagged on one arm and not the other.
  assert.deepEqual(
    v1.catalogue.map((c) => c.name),
    v2.catalogue.map((c) => c.name),
  );
  assert.deepEqual(
    v1.catalogue
      .filter((c) => c.unavailable)
      .map((c) => c.name)
      .sort(),
    [
      "broken",
      "chain",
      "edge",
      "hugeproc",
      "long",
      ...Object.keys(variants).map(procedureOf),
    ].sort(),
  );
  assert.deepEqual(
    v2.catalogue.filter((c) => c.unavailable).map((c) => c.name),
    ["broken", "hugeproc"],
  );
  for (const [i, entry] of v1.catalogue.entries()) {
    const { unavailable, ...rest } = entry,
      { unavailable: other, ...same } = v2.catalogue[i];
    assert.deepEqual(same, rest);
    if (unavailable === tooLong) assert.equal(other, undefined);
    else assert.equal(other, unavailable);
  }
  // Version 1 returns what it always returned, errors included, and has no cursor to take.
  assert.match(
    v1.demo.content,
    /^Skill procedure: .*\n\n---\nname: demo\ndescription: sample procedure\n---\nDo the demo steps\.\n$/s,
  );
  assert.equal(v1.long.isError, true);
  assert.equal(v1.long.content, `${path.join(w.skills, "long/SKILL.md")}: ${tooLong}`);
  assert.equal(v1.cursor.isError, true);
  assert.match(v1.cursor.content, /Unknown argument for skill_read/);
  assert.deepEqual(v1.definition, v1Definition);
  assert.deepEqual(
    v1.metrics.knowledge
      .filter((s) => s.kind === "skill" && s.activated)
      .map((s) => path.basename(path.dirname(s.source))),
    ["demo"],
  );
  assert.equal(v1.metrics.knowledge.filter((s) => s.reason === tooLong).length, 9);
  // Version 2 reads the same procedure in pages, to the byte, and its tool history holds none of the text.
  assert.equal(
    v2.definition.description,
    "Read a skill procedure or one resource in its package. Choose an alternate by exact source. A non-null next_cursor means the text continues: call again with the same name, source and path plus that cursor, and reach a null next_cursor before you rely on the text or say something is not in it.",
  );
  assert.equal(
    JSON.parse(v2.demo.content).text,
    skillText("demo", "sample procedure", "Do the demo steps.\n"),
  );
  assert.equal(v2.cursor.isError, true);
  assert.equal(JSON.parse(v2.cursor.content).error.code, "stale_cursor");
  assert.equal(v2.long.isError, false);
  assert.ok(v2.longPages.length > 1);
  assert.equal(v2.longPages.map((p) => p.text).join(""), await fullText(w, "long"));
  assert.equal(v2.resource.map((p) => p.text).join(""), variants["quotes.md"]);
  assert.equal(JSON.parse(v2.huge.content).error.code, "unreadable");
  for (const [file, pages] of Object.entries(v2.variantPages))
    assert.equal(pages.map((p) => p.text).join(""), await fullText(w, procedureOf(file)), file);
  assert.ok(JSON.parse(v2.chainFirst.content).next_cursor);
  // Only the procedures read to the end are active; the first page of another is not enough, and a resource never is.
  assert.deepEqual(
    v2.metrics.knowledge
      .filter((s) => s.kind === "skill" && s.activated)
      .map((s) => path.basename(path.dirname(s.source)))
      .sort(),
    ["demo", "long", ...Object.keys(variants).map(procedureOf)].sort(),
  );
  assert.equal(v2.metrics.knowledgeOmitted["Catalogue only"], 2);
  assert.ok(!v2.metrics.knowledge.some((s) => s.reason === tooLong));
});

test("every turn of a delegated chain runs on the arm the registry selected", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const child = path.join(w.folder, "child");
  await fs.mkdir(child, { recursive: true });
  const flags = {};
  for (const [arm, selection] of [
    ["v1", one],
    ["v2", two],
  ]) {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-skill-chain-")));
    const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch"), selection });
    let agentStart;
    const reads = [];
    const run = async ({ messages, tools }) => {
      const text = JSON.stringify(messages);
      const long = tools.definitions.some((d) => d.name === "skill_read")
        ? await call(tools, "skill_read", `long-${reads.length}`, { name: "long" })
        : null;
      if (long) reads.push([text.includes("Brief:\\nagent work") ? "agent" : "chat", long.isError]);
      if (messages.findLast((m) => m.role === "user")?.content === "delegate")
        agentStart = await call(tools, "agent_start", "agent", {
          brief: "agent work",
          acceptance: "Done",
          folder: "child",
        });
      return "Outcome: completed\nEvidence: done";
    };
    const knowledge = createWorkspaceKnowledge({ home: w.home });
    const engine = new FixtureChatEngine({
      dbPath: path.join(dir, "db"),
      routes: [route],
      toolRegistry: registry,
      workspaceKnowledge: knowledge,
      transport: { run },
    });
    t.after(async () => {
      if (!engine.closed) {
        engine.interruptRuns();
        await engine.whenIdle();
        engine.close();
      }
      await registry.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    });
    flags[arm] = [];
    const snapshot = knowledge.snapshot;
    knowledge.snapshot = (request) => {
      flags[arm].push([path.basename(request.folder), request.pagedSkills]);
      return snapshot(request);
    };
    const chat = engine.createChat();
    await engine.setChatWorkspace(chat.id, w.folder);
    await engine.send(chat.id, "delegate", route.id);
    await engine.whenIdle();
    assert.equal(agentStart.isError, false);
    // The chat and the agent each read the long procedure; version 1 refuses it and version 2 returns it.
    flags[arm].reads = reads;
  }
  for (const [arm, expectedFlag, expectedError] of [
    ["v1", false, true],
    ["v2", true, false],
  ]) {
    assert.ok(flags[arm].length >= 2, arm);
    assert.ok(
      flags[arm].every(([, flag]) => flag === expectedFlag),
      JSON.stringify(flags[arm]),
    );
    assert.deepEqual(
      [...new Set(flags[arm].reads.map(([who]) => who))].sort(),
      ["agent", "chat"],
      arm,
    );
    assert.ok(
      flags[arm].reads.every(([, isError]) => isError === expectedError),
      arm,
    );
  }
});

test("an engine turn on the Mac tool defaults takes the paged snapshot and the version 2 tool", async (t) => {
  const w = await world(t);
  await addProcedures(w);
  const seen = { snapshots: [] };
  // No selection: this is what the desktop app runs when no tool profile names skill_read.
  await engineTurn(t, w, {
    setup: (engine) => {
      const snapshot = engine.workspaceKnowledge.snapshot;
      engine.workspaceKnowledge.snapshot = (request) => {
        seen.snapshots.push(request.pagedSkills);
        return snapshot(request);
      };
    },
    run: async ({ messages, tools }) => {
      seen.catalogue = catalogueOf(messages);
      seen.definition = tools.definitions.find((d) => d.name === "skill_read");
      seen.pages = await readAll(tools, { name: "long" }, "long");
      return "done";
    },
  });
  assert.deepEqual(seen.snapshots, [true]);
  assert.equal(seen.definition.retain, true);
  assert.ok(seen.definition.inputSchema.properties.cursor);
  // The procedure version 1 cannot return is listed as available, and is read whole.
  assert.equal(seen.catalogue.find((c) => c.name === "long").unavailable, undefined);
  assert.ok(seen.pages.length > 1);
  assert.equal(seen.pages.map((p) => p.text).join(""), await fullText(w, "long"));
});
