// The instructions slot (docs/system-prompt-plan.md, PR 2, steps 7, 8 and 10): `none@1` sends exactly what the engine sent before the slot
// (fixtures/instructions-none.json), the others lead a plain chat's request with their operating text, and each reply records the instructions.
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { memorySystems } from "../../plugins/memory/src/memory.ts";
import {
  APP_INSTRUCTIONS,
  DEFAULT_INSTRUCTIONS,
  operatingHash,
  instructionsByTag,
  instructionSets,
  placeFor,
} from "../../plugins/instructions/src/instructions.ts";
import { guidePlacement } from "../../plugin-api/src/placement.ts";
import { SCENARIOS, requestFor } from "./fixtures/instructions-scenarios.mjs";

const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/instructions-none.json", import.meta.url), "utf8"),
).scenarios;
// Since the fixtures were recorded JAI stopped writing its own sentence about the order of guides (docs/minimal-prompt-plan.md).
for (const scenario of Object.values(recorded))
  scenario.messages = scenario.messages.filter(
    (m) => !m.content.startsWith("Apply workspace guides"),
  );
const SHARED = "<dir>/home/.agents/AGENTS.md";
const guideLabel = (source) => `Workspace instructions from ${source}:`;

test("none@1, the default, sends what the engine sent before the instructions slot, in every scenario", async () => {
  assert.equal(DEFAULT_INSTRUCTIONS, "none@1");
  for (const name of Object.keys(SCENARIOS)) {
    const { commit, messages, tools } = recorded[name];
    for (const options of [{}, { instructions: "none@1" }]) {
      const now = await requestFor(name, options);
      assert.deepEqual(
        now.messages,
        messages,
        `${name} ${JSON.stringify(options)} (recorded on ${commit})`,
      );
      assert.deepEqual(now.tools, tools, name);
      assert.equal(now.metrics.instructions, "none@1");
      assert.equal(now.metrics.operatingSource, undefined);
    }
  }
});

test("jai@1 sends the shared guide first and unlabelled, and not again among the guides", async () => {
  const both = await requestFor("shared and project guides", { instructions: "jai@1" });
  assert.deepEqual(both.messages[0], {
    role: "system",
    content: "Shared guide: act on requests.",
    instructions: true,
    operating: true,
  });
  assert.ok(!both.messages.some((m) => m.content.startsWith(guideLabel(SHARED))));
  // The project guide stays, labelled.
  assert.deepEqual(
    both.messages.slice(1),
    recorded["shared and project guides"].messages.filter(
      (m) => !m.content.startsWith(guideLabel(SHARED)),
    ),
  );
  assert.equal(both.metrics.operatingSource, SHARED);
  assert.equal(both.metrics.operatingHash, operatingHash("Shared guide: act on requests."));

  // Without a workspace folder the shared guide was the only guide.
  const alone = await requestFor("no workspace", { instructions: "jai@1" });
  assert.deepEqual(
    alone.messages.map((m) => m.content),
    ["Shared guide: act on requests.", "Please check the plan."],
  );

  // No shared guide: no operating text, the request as before, and the reply says why.
  const missing = await requestFor("project guide only", { instructions: "jai@1" });
  assert.deepEqual(missing.messages, recorded["project guide only"].messages);
  assert.equal(missing.metrics.instructions, "jai@1");
  assert.equal(missing.metrics.operatingSource, undefined);
  assert.equal(missing.metrics.instructionsFallback, "no shared guide, or a blank one");
});

test("jai@3 sends exactly jai@1's texts, joined in one trusted user message after the stable context, and names them", async () => {
  const one = await requestFor("shared and project guides", { instructions: "jai@1" });
  const three = await requestFor("shared and project guides", { instructions: "jai@3" });
  // jai@1's own texts: the shared guide first, then the labelled guides among the system instructions.
  const own = one.messages.filter(
    (m) => m.operating || m.content.startsWith("Workspace instructions"),
  );
  assert.ok(own.length >= 2);
  const message = {
    role: "system",
    content: own.map((m) => m.content).join("\n\n"),
    instructions: true,
    choice: true,
    userInstructions: true,
  };
  assert.deepEqual(three.messages.slice(-2), [
    message,
    { role: "user", content: "Please check the plan." },
  ]);
  // Everything else is jai@1's request, in its order.
  assert.deepEqual(
    three.messages.slice(0, -2),
    one.messages.filter((m) => !own.includes(m)).slice(0, -1),
  );
  assert.equal(three.metrics.instructions, "jai@3");
  assert.equal(three.metrics.instructionsFallback, undefined);
  assert.equal(three.metrics.operatingSource, undefined);
  assert.deepEqual(three.metrics.instructionsSources, [SHARED, "<dir>/home/project/AGENTS.md"]);
  assert.match(three.metrics.instructionsHash, /^[0-9a-f]{16}$/);

  // jai@1 and none@1 record what they sent too, for route details.
  assert.deepEqual(one.metrics.instructionsSources, [SHARED, "<dir>/home/project/AGENTS.md"]);
  const none = await requestFor("shared and project guides", { instructions: "none@1" });
  assert.deepEqual(none.metrics.instructionsSources, [SHARED, "<dir>/home/project/AGENTS.md"]);
  assert.match(none.metrics.instructionsHash, /^[0-9a-f]{16}$/);

  // Without a folder only the shared guide is sent, and recorded. (A reply that sends no file records none: kept-messages.test.mjs pins
  // such replies' metrics.)
  const alone = await requestFor("no workspace", { instructions: "none@1" });
  assert.deepEqual(alone.metrics.instructionsSources, [SHARED]);

  // No shared guide: as none@1, with the reason recorded, like jai@1.
  const missing = await requestFor("project guide only", { instructions: "jai@3" });
  assert.deepEqual(missing.messages, recorded["project guide only"].messages);
  assert.equal(missing.metrics.instructionsFallback, "no shared guide, or a blank one");
});

test("an agent gets the snapshot's guides as none@1 places them, whatever the choice", () => {
  const sharedGuide = { source: "/home/.agents/AGENTS.md", text: "guide" };
  const guides = [sharedGuide, { source: "/home/p/AGENTS.md", text: "project" }];
  const input = (role, guide = sharedGuide) => ({
    role,
    folder: "/home/p",
    files: [{ source: "/home/.codex/AGENTS.md", text: "codex", tier: "user", kind: "guide" }],
    guides: guide ? [guide, guides[1]] : [guides[1]],
    sharedGuide: guide,
  });
  for (const [tag, instructions] of Object.entries(instructionSets)) {
    assert.deepEqual(placeFor(instructions, input("agent")), guidePlacement(guides), tag);
    assert.equal(`${instructions.id}@${instructions.version}`, tag);
  }
  assert.deepEqual(placeFor(instructionSets["jai@1"], input("chat")), [
    { where: "first", text: "guide", sources: ["/home/.agents/AGENTS.md"] },
    ...guidePlacement([guides[1]]),
  ]);
  assert.deepEqual(
    placeFor(instructionSets["jai@1"], input("chat", null)),
    guidePlacement([guides[1]]),
  );
  // A blank shared guide is no operating text: the chat falls back as without one, and the guide stays among the others.
  for (const text of ["", "  \n"]) {
    const blank = { source: "/home/.agents/AGENTS.md", text };
    assert.deepEqual(
      placeFor(instructionSets["jai@1"], input("chat", blank)),
      guidePlacement([blank, guides[1]]),
      JSON.stringify(text),
    );
  }
  assert.deepEqual(placeFor(instructionSets["none@1"], input("chat")), guidePlacement(guides));
});

test("the app runs jai@1 unless told otherwise, the engine alone stays on none@1, and JAI's own texts are gone", () => {
  assert.equal(APP_INSTRUCTIONS, "jai@1");
  assert.deepEqual(Object.keys(instructionSets), [
    "none@1",
    "jai@1",
    "jai@3",
    "claude-code@1",
    "codex@1",
    "gemini-cli@1",
  ]);
  assert.ok(Object.hasOwn(instructionSets, APP_INSTRUCTIONS));
  assert.equal(DEFAULT_INSTRUCTIONS, "none@1");
});

test("an unknown choice refuses to open the engine, and names the known ones", async () => {
  assert.throws(
    () => instructionsByTag("jai@9"),
    /Unknown instructions jai@9\. Known instructions: none@1, jai@1, jai@3, claude-code@1, codex@1, gemini-cli@1\./,
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-unknown-"));
  try {
    assert.throws(
      () =>
        new FixtureChatEngine({
          dbPath: path.join(dir, "db"),
          routes: [],
          transport: { run: async () => "" },
          instructions: "nobody@1",
        }),
      /Unknown instructions nobody@1/,
    );
    // An inherited property name is not a choice.
    assert.throws(() => instructionsByTag("constructor"), /Unknown instructions/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("the choice is the last part of the prompt-cache epoch key, so engines with different choices never share a prefix", async () => {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-epoch-")),
  );
  const home = path.join(dir, "home");
  await fs.mkdir(home, { recursive: true });
  const route = { id: "one", provider: "test", account: "A", model: "model", efforts: ["low"] };
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const keys = [];
  try {
    for (const instructions of ["none@1", "jai@1"]) {
      const engine = new FixtureChatEngine({
        dbPath: path.join(dir, `db-${instructions}`),
        routes: [route],
        memory: memorySystems["learned-v3"],
        workspaceKnowledge: createWorkspaceKnowledge({ home }),
        transport: { run: async () => "Done." },
        instructions,
      });
      try {
        const chat = engine.createChat("Epoch");
        await engine.setChatWorkspace(chat.id, home);
        await engine.send(chat.id, "Hello.", route.id);
        await engine.whenIdle();
        keys.push(engine.chatPrefixCache.get(chat.id)?.epochKey);
      } finally {
        engine.close();
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  assert.ok(keys[0]?.endsWith("|none@1"), keys[0]);
  assert.ok(keys[1]?.endsWith("|jai@1"), keys[1]);
  assert.equal(keys[0].replace(/none@1$/, ""), keys[1].replace(/jai@1$/, ""));
});

test("when the instructions alone leave no room, the capacity error names the operating text's source first", async () => {
  const cm = new ContextManager();
  const route = { id: "r", provider: "test", model: "m", contextWindow: 2_000 };
  const big = "word ".repeat(4_000);
  await assert.rejects(
    cm.prepare({
      messages: [{ role: "user", content: "Hello." }],
      route,
      chatId: "c",
      operating: { text: big, source: "/home/.agents/AGENTS.md" },
      workspace: { folder: "/w", guides: [{ source: "/w/AGENTS.md", text: "Project guide." }] },
    }),
    /^Error: Operating text and workspace instructions exceed this model's context capacity \(estimated \d+ tokens\): \/home\/\.agents\/AGENTS\.md, \/w\/AGENTS\.md$/,
  );
  // Without an operating text the error is today's.
  await assert.rejects(
    cm.prepare({
      messages: [{ role: "user", content: "Hello." }],
      route,
      chatId: "c",
      workspace: { folder: "/w", guides: [{ source: "/w/AGENTS.md", text: big }] },
    }),
    /^Error: Workspace instructions exceed this model's context capacity/,
  );
});

test("a managed session is sent no operating text, and its reply records why instead of the choice's text", async () => {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-managed-")),
  );
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "Shared guide.");
  for (const [rel, text] of [
    [".codex/AGENTS.md", "Codex global."],
    [".claude/CLAUDE.md", "Claude global."],
    [".gemini/GEMINI.md", "Gemini global."],
  ]) {
    await fs.mkdir(path.dirname(path.join(home, rel)), { recursive: true });
    await fs.writeFile(path.join(home, rel), text);
  }
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const route = {
    id: "one",
    provider: "test",
    account: "A",
    model: "model",
    efforts: ["low"],
    managedSession: true,
  };
  try {
    for (const instructions of ["jai@1", "jai@3", "codex@1", "claude-code@1", "gemini-cli@1"]) {
      let sent = null;
      const engine = new FixtureChatEngine({
        dbPath: path.join(dir, `db-${instructions}`),
        routes: [route],
        workspaceKnowledge: createWorkspaceKnowledge({ home }),
        transport: {
          async run({ messages }) {
            sent ??= messages.map((m) => ({ ...m }));
            return "Done.";
          },
        },
        instructions,
      });
      try {
        const chat = engine.createChat("Managed");
        await engine.setChatWorkspace(chat.id, home);
        await engine.send(chat.id, "Hello.", route.id);
        await engine.whenIdle();
        const { metrics } = engine.getChat(chat.id).messages.at(-1);
        assert.ok(!sent.some((m) => m.operating || m.choice || m.userInstructions), instructions);
        assert.equal(metrics.instructionsSources, undefined, instructions);
        assert.equal(metrics.instructions, instructions);
        assert.equal(metrics.operatingSource, undefined, instructions);
        assert.equal(metrics.operatingHash, undefined, instructions);
        assert.equal(metrics.instructionsFallback, "managed session", instructions);
      } finally {
        engine.close();
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a loader's files replace JAI's guides in a plain chat, as one trusted user message after the stable context, and the reply names them", async () => {
  const codex = await requestFor("shared and project guides", { instructions: "codex@1" });
  const files = {
    role: "system",
    content:
      "# AGENTS.md instructions for <dir>/home/project\n\n<INSTRUCTIONS>\nProject guide.\n</INSTRUCTIONS>",
    instructions: true,
    choice: true,
    userInstructions: true,
  };
  assert.deepEqual(codex.messages.slice(-2), [
    files,
    { role: "user", content: "Please check the plan." },
  ]);
  // Codex doesn't read ~/.agents/AGENTS.md, and JAI's labelled guides aren't sent.
  assert.ok(!codex.messages.some((m) => /Workspace instructions|Shared guide/.test(m.content)));
  assert.equal(codex.metrics.instructions, "codex@1");
  assert.deepEqual(codex.metrics.instructionsSources, ["<dir>/home/project/AGENTS.md"]);
  // A hash of the text as sent, with the real temp folder in it.
  assert.match(codex.metrics.instructionsHash, /^[0-9a-f]{16}$/);
  assert.equal(codex.metrics.instructionsSkipped, undefined);
  assert.equal(codex.metrics.operatingSource, undefined);
  assert.equal(codex.metrics.instructionsFallback, undefined);
  // Everything else in the request is as none@1 sends it.
  const none = recorded["shared and project guides"].messages.filter(
    (m) => !String(m.content).startsWith("Workspace instructions"),
  );
  assert.deepEqual(
    codex.messages.filter((m) => m !== codex.messages.at(-2) && !m.userInstructions),
    none,
  );
});

/** An engine over a home whose shared guide says "Shared guide.", with a transport that records each request and can act mid-turn. */
async function settingEngine(t, options = {}, during) {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-setting-")),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "Shared guide.");
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const route = { id: "one", provider: "test", account: "A", model: "model", efforts: ["low"] };
  const requests = [];
  const dbPath = path.join(dir, "db");
  const engine = new FixtureChatEngine({
    dbPath,
    routes: [route],
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      async run({ messages }) {
        requests.push(messages.map((m) => ({ ...m })));
        during?.(engine);
        return "Done.";
      },
    },
    ...options,
  });
  t.after(() => engine.close());
  const chat = engine.createChat("Setting");
  await engine.setChatWorkspace(chat.id, home);
  const send = async (text) => {
    await engine.send(chat.id, text, route.id);
    await engine.whenIdle();
    return {
      first: requests.at(-1)[0],
      metrics: engine.getChat(chat.id).messages.at(-1).metrics,
    };
  };
  return { engine, send, dbPath, home };
}

test("the saved Instructions setting wins over the engine's default from the next turn, and null goes back", async (t) => {
  const { engine, send } = await settingEngine(t, { instructions: "none@1" });
  assert.equal(engine.getSettings().instructions, null);
  assert.deepEqual(engine.instructionsStatus().value, "none@1");
  let turn = await send("One.");
  assert.equal(turn.metrics.instructions, "none@1");
  assert.ok(!turn.first.operating);

  assert.equal(engine.setSetting("instructions", "jai@1").instructions, "jai@1");
  turn = await send("Two.");
  assert.equal(turn.metrics.instructions, "jai@1");
  assert.deepEqual(turn.first, {
    role: "system",
    content: "Shared guide.",
    instructions: true,
    operating: true,
  });

  engine.setSetting("instructions", null);
  turn = await send("Three.");
  assert.equal(turn.metrics.instructions, "none@1");
  assert.throws(() => engine.setSetting("instructions", "jai@9"), /Unknown instructions/);
  assert.throws(() => engine.setSetting("instructions", "constructor"), /Unknown instructions/);
  assert.throws(() => engine.setSetting("instructions", 1), /Unknown instructions/);
});

test("a turn keeps the choice it started with when the setting changes mid-turn", async (t) => {
  let changed = false;
  const { send } = await settingEngine(t, { instructions: "none@1" }, (engine) => {
    if (!changed) engine.setSetting("instructions", "jai@1");
    changed = true;
  });
  const turn = await send("One.");
  assert.equal(turn.metrics.instructions, "none@1");
  assert.equal(turn.metrics.operatingSource, undefined);
  assert.equal((await send("Two.")).metrics.instructions, "jai@1");
});

test("an override wins over the saved setting, which can't be changed while it holds", async (t) => {
  const { engine, send } = await settingEngine(t, {
    instructions: "jai@1",
    instructionsOverride: "none@1",
  });
  engine.db
    .prepare("INSERT INTO settings(key,value) VALUES('instructions',?)")
    .run(JSON.stringify("jai@1"));
  assert.deepEqual(
    { ...engine.instructionsStatus(), instructions: undefined },
    { instructions: undefined, value: "none@1", defaultTag: "jai@1", override: "none@1" },
  );
  assert.equal((await send("One.")).metrics.instructions, "none@1");
  assert.throws(() => engine.setSetting("instructions", "jai@1"), /fixed for this launch/);
  assert.throws(
    () =>
      new FixtureChatEngine({
        dbPath: ":memory:",
        routes: [],
        transport: { run: async () => "" },
        instructionsOverride: "jai@9",
      }),
    /Unknown instructions jai@9/,
  );
});

test("a saved choice this version doesn't have falls back to the default and is reported, never thrown", async (t) => {
  const { engine, send } = await settingEngine(t, { instructions: "jai@1" });
  engine.db
    .prepare("INSERT INTO settings(key,value) VALUES('instructions',?)")
    .run(JSON.stringify("jai@9"));
  const status = engine.instructionsStatus();
  assert.equal(status.value, "jai@1");
  assert.equal(status.unknownSaved, "jai@9");
  assert.equal((await send("One.")).metrics.instructions, "jai@1");
});

test("instructionsFound lists the files every chat gets under the choice and scope in use, and what was skipped", async (t) => {
  const { engine, home } = await settingEngine(t, { instructions: "jai@1" });
  assert.deepEqual(await engine.instructionsFound(), {
    files: [{ source: path.join(home, ".agents", "AGENTS.md"), kind: "guide" }],
    skipped: [],
  });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "  \n");
  assert.deepEqual((await engine.instructionsFound()).files, []);

  // Claude Code: the user's CLAUDE.md and what it imports, as a turn reads them; a chat's folder files aren't listed.
  await fs.mkdir(path.join(home, ".claude"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "Shared guide.");
  await fs.writeFile(path.join(home, ".claude", "CLAUDE.md"), "@~/.agents/AGENTS.md\n");
  await fs.writeFile(path.join(home, "CLAUDE.md"), "Home's project file.");
  engine.setSetting("instructions", "claude-code@1");
  assert.deepEqual(await engine.instructionsFound(), {
    files: [
      { source: path.join(home, ".claude", "CLAUDE.md"), kind: "guide" },
      { source: path.join(home, ".agents", "AGENTS.md"), kind: "import" },
    ],
    skipped: [],
  });

  // A blank file Claude Code still sends is listed too.
  await fs.mkdir(path.join(home, ".claude", "rules"), { recursive: true });
  await fs.writeFile(path.join(home, ".claude", "rules", "blank.md"), "<!-- nothing yet -->\n");
  const withRule = await engine.instructionsFound();
  assert.deepEqual(withRule.files.at(-1), {
    source: path.join(home, ".claude", "rules", "blank.md"),
    kind: "rule",
  });
  await fs.rm(path.join(home, ".claude", "rules"), { recursive: true });

  // Gemini CLI drops a blank GEMINI.md, so it isn't listed.
  await fs.mkdir(path.join(home, ".gemini"), { recursive: true });
  await fs.writeFile(path.join(home, ".gemini", "GEMINI.md"), "  \n");
  engine.setSetting("instructions", "gemini-cli@1");
  assert.deepEqual(await engine.instructionsFound(), { files: [], skipped: [] });
  await fs.rm(path.join(home, ".gemini", "GEMINI.md"));
  engine.setSetting("instructions", "claude-code@1");

  // Gemini CLI: a GEMINI.md linked from outside its folder is skipped and named.
  const elsewhere = path.join(path.dirname(home), "dotfiles");
  await fs.mkdir(elsewhere, { recursive: true });
  await fs.writeFile(path.join(elsewhere, "GEMINI.md"), "Linked.");
  await fs.mkdir(path.join(home, ".gemini"), { recursive: true });
  await fs.symlink(path.join(elsewhere, "GEMINI.md"), path.join(home, ".gemini", "GEMINI.md"));
  engine.setSetting("instructions", "gemini-cli@1");
  const gemini = await engine.instructionsFound();
  assert.deepEqual(gemini.files, []);
  assert.deepEqual(
    gemini.skipped.map((s) => s.source),
    [path.join(home, ".gemini", "GEMINI.md")],
  );

  // JAI: a shared guide linked from outside its folder is skipped and named too.
  engine.setSetting("instructions", "jai@1");
  await fs.rm(path.join(home, ".agents", "AGENTS.md"));
  await fs.writeFile(path.join(elsewhere, "AGENTS.md"), "Linked.");
  await fs.symlink(path.join(elsewhere, "AGENTS.md"), path.join(home, ".agents", "AGENTS.md"));
  const linked = await engine.instructionsFound();
  assert.deepEqual(linked.files, []);
  assert.deepEqual(
    linked.skipped.map((s) => s.source),
    [path.join(home, ".agents", "AGENTS.md")],
  );

  // Local: no home files, whatever the choice.
  engine.setSetting("instructionsScope", "local");
  assert.deepEqual(await engine.instructionsFound(), { files: [], skipped: [] });

  const bare = new FixtureChatEngine({
    dbPath: ":memory:",
    routes: [],
    transport: { run: async () => "" },
  });
  t.after(() => bare.close());
  assert.equal(await bare.instructionsFound(), null);
});

test("a saved persona setting from before the rename moves to instructions once, agents-md@1 as jai@1", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-rename-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "db");
  const options = {
    dbPath,
    routes: [],
    transport: { run: async () => "" },
    instructions: "none@1",
  };
  const first = new FixtureChatEngine(options);
  first.db
    .prepare("INSERT INTO settings(key,value) VALUES('persona',?)")
    .run(JSON.stringify("agents-md@1"));
  first.close();
  const second = new FixtureChatEngine(options);
  t.after(() => second.close());
  assert.equal(second.getSettings().instructions, "jai@1");
  assert.equal(second.getSettings().persona, undefined);
  assert.equal(second.instructionsStatus().value, "jai@1");
});

test("Scope: global reads home down to the chat's folder and its subfolders; local only the folder and its subfolders", async (t) => {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-scope-")),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const home = path.join(dir, "home");
  const project = path.join(home, "projects", "app");
  await fs.mkdir(path.join(home, ".agents"), { recursive: true });
  await fs.mkdir(path.join(project, "web"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "AGENTS.md"), "Shared guide.");
  await fs.writeFile(path.join(home, "projects", "AGENTS.md"), "Projects guide.");
  await fs.writeFile(path.join(project, "AGENTS.md"), "App guide.");
  await fs.writeFile(path.join(project, "web", "AGENTS.md"), "Web guide.");
  const { createWorkspaceKnowledge } = await import("../src/workspace-knowledge.ts");
  const route = { id: "one", provider: "test", account: "A", model: "model", efforts: ["low"] };
  let sent = [];
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "db"),
    routes: [route],
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      async run({ messages }) {
        sent = messages.map((m) => m.content);
        return "Done.";
      },
    },
    instructions: "jai@1",
  });
  t.after(() => engine.close());
  const chat = engine.createChat("Scope");
  await engine.setChatWorkspace(chat.id, project);
  const turn = async () => {
    await engine.send(chat.id, "Hello.", route.id);
    await engine.whenIdle();
    return engine.getChat(chat.id).messages.at(-1).metrics;
  };
  const has = (text) => sent.some((c) => c.includes(text));

  assert.equal(engine.instructionsScope(), "global");
  let metrics = await turn();
  assert.equal(metrics.instructionsScope, "global");
  assert.equal(sent[0], "Shared guide.");
  for (const text of ["Projects guide.", "App guide.", "Web guide."]) assert.ok(has(text), text);
  assert.ok(
    sent.findIndex((c) => c.includes("App guide.")) <
      sent.findIndex((c) => c.includes("Web guide.")),
  );

  engine.setSetting("instructionsScope", "local");
  metrics = await turn();
  assert.equal(metrics.instructionsScope, "local");
  assert.ok(!has("Shared guide.") && !has("Projects guide."));
  assert.ok(has("App guide.") && has("Web guide."));
  assert.equal(metrics.instructionsFallback, "local scope");
  assert.deepEqual(await engine.instructionsFound(), { files: [], skipped: [] });
  // A subfolder's guide says which folder it governs.
  assert.ok(
    sent.some((c) =>
      c.startsWith(`Workspace instructions for files under ${path.join(project, "web")}, from `),
    ),
  );
  assert.throws(() => engine.setSetting("instructionsScope", "everywhere"), /Invalid setting/);
});

test("a turn keeps the scope it started with when Scope changes mid-turn", async (t) => {
  let changed = false;
  const { send } = await settingEngine(t, { instructions: "jai@1" }, (engine) => {
    if (!changed) engine.setSetting("instructionsScope", "local");
    changed = true;
  });
  const first = await send("One.");
  assert.equal(first.metrics.instructionsScope, "global");
  assert.equal(first.metrics.instructions, "jai@1");
  assert.equal(first.first.content, "Shared guide.");
  const second = await send("Two.");
  assert.equal(second.metrics.instructionsScope, "local");
  assert.equal(second.metrics.instructionsFallback, "local scope");
});

test("an old persona setting that isn't JSON is dropped instead of stopping the engine", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jai-instructions-badrow-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const options = {
    dbPath: path.join(dir, "db"),
    routes: [],
    transport: { run: async () => "" },
    instructions: "jai@1",
  };
  const first = new FixtureChatEngine(options);
  first.db.prepare("INSERT INTO settings(key,value) VALUES('persona','not json')").run();
  first.close();
  const second = new FixtureChatEngine(options);
  t.after(() => second.close());
  assert.equal(second.getSettings().persona, undefined);
  assert.equal(second.instructionsStatus().value, "jai@1");
});
