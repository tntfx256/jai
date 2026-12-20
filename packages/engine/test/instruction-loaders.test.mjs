// The three tool loaders of the Instructions slot (docs/harness-loaders-plan.md, PR 2): Codex, Claude Code and Gemini CLI find their files
// in the folders Scope allows and place them as each tool does. Each test builds a home on disk and reads it through the workspace snapshot.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { workspaceSkills } from "../../plugins/skills/src/skills.ts";
import { instructionsByTag, placeFor } from "../../plugins/instructions/src/instructions.ts";
import { codexConfig } from "../../plugins/instructions/src/loaders/codex.ts";
import {
  claudeMode,
  importPaths,
  stripComments,
} from "../../plugins/instructions/src/loaders/claude-code.ts";
import { geminiNames } from "../../plugins/instructions/src/loaders/gemini-cli.ts";

/** A home with these files (paths relative to it), the folders in `git` made repositories. */
async function home(t, files, { git = [] } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-loaders-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "home");
  await fs.mkdir(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
  for (const rel of git)
    execFileSync("git", ["init", "-q", path.join(root, rel)], { stdio: "ignore" });
  return root;
}

/** What a choice sends a plain chat in this folder, and what its loader skipped. */
async function load(tag, homeDir, folder, scope = "global") {
  const instructions = instructionsByTag(tag);
  const snapshot = await createWorkspaceKnowledge({ home: homeDir }).snapshot({
    selectSkills: workspaceSkills.select,
    ...(folder ? { folder } : {}),
    scope,
    instructions,
  });
  const found = snapshot.instructionFiles;
  const placed = placeFor(instructions, {
    role: "chat",
    folder: folder ?? null,
    files: found?.files ?? [],
    ...(found?.meta ? { meta: found.meta } : {}),
    guides: snapshot.guides,
    sharedGuide: snapshot.sharedGuide,
  });
  return { placed, files: found?.files ?? [], skipped: found?.skipped ?? [] };
}

const user = (placed) => placed.filter((p) => p.where === "user").map((p) => p.text);

// Codex: expectations ported from codex-rs/core/src/agents_md_tests.rs and the world_state snapshot at 4a7cc49.

test("codex@1 joins the global file and the project files with Codex's separator, in one user message", async (t) => {
  const h = await home(t, {
    ".codex/AGENTS.md": "\n  base doc  \n",
    "repo/AGENTS.md": "proj doc",
  });
  const folder = path.join(h, "repo");
  const { placed } = await load("codex@1", h, folder);
  assert.deepEqual(placed, [
    {
      where: "user",
      text: `# AGENTS.md instructions for ${folder}\n\n<INSTRUCTIONS>\nbase doc\n\n--- project-doc ---\n\nproj doc\n</INSTRUCTIONS>`,
      sources: [path.join(h, ".codex/AGENTS.md"), path.join(folder, "AGENTS.md")],
      choice: true,
    },
  ]);
});

test("codex@1: parent then child, one file per folder, the override first, fallback names from config.toml", async (t) => {
  const h = await home(
    t,
    {
      "repo/AGENTS.md": "parent doc",
      "repo/sub/AGENTS.md": "child doc",
      "repo/sub/AGENTS.override.md": "local",
      "other/EXAMPLE.md": "example instructions",
      ".codex/config.toml": 'project_doc_fallback_filenames = ["EXAMPLE.md", "a/b.md", ".."]\n',
    },
    { git: ["repo"] },
  );
  const sub = await load("codex@1", h, path.join(h, "repo/sub"));
  assert.deepEqual(user(sub.placed), [
    `# AGENTS.md instructions for ${path.join(h, "repo/sub")}\n\n<INSTRUCTIONS>\nparent doc\n\nlocal\n</INSTRUCTIONS>`,
  ]);
  const other = await load("codex@1", h, path.join(h, "other"));
  assert.match(user(other.placed)[0], /<INSTRUCTIONS>\nexample instructions\n<\/INSTRUCTIONS>$/);
});

test("codex@1 truncates the project file that crosses project_doc_max_bytes and says so; the global file has no budget", async (t) => {
  const h = await home(t, {
    ".codex/AGENTS.md": "global",
    ".codex/config.toml":
      'project_doc_max_bytes = 4\n[projects."/elsewhere"]\ntrust_level = "untrusted"\n',
    "repo/AGENTS.md": "project doc",
    "repo/sub/AGENTS.md": "never read",
  });
  const { placed, skipped } = await load("codex@1", h, path.join(h, "repo"));
  assert.match(
    user(placed)[0],
    /<INSTRUCTIONS>\nglobal\n\n--- project-doc ---\n\nproj\n<\/INSTRUCTIONS>$/,
  );
  assert.deepEqual(
    skipped.map((s) => s.reason),
    [
      "loaded only 4 of 11 bytes under the 4-byte project instruction budget",
      "the 4-byte project instruction budget was exhausted",
    ],
  );
});

test("codex@1 without project files has no folder in its heading; nothing at all sends nothing; Local leaves ~/.codex out", async (t) => {
  const h = await home(t, { ".codex/AGENTS.override.md": "  ", ".codex/AGENTS.md": "global" });
  // A blank override is passed over for AGENTS.md, as Codex does.
  assert.deepEqual(user((await load("codex@1", h, null)).placed), [
    "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nglobal\n</INSTRUCTIONS>",
  ]);
  await fs.mkdir(path.join(h, "empty"));
  assert.deepEqual((await load("codex@1", h, path.join(h, "empty"), "local")).placed, []);
});

test("codex@1 reads a subfolder's file up front and says where it applies; a folder marked untrusted gets no project files", async (t) => {
  const h = await home(t, { "repo/AGENTS.md": "root", "repo/api/AGENTS.md": "api rules" });
  const folder = path.join(h, "repo");
  assert.deepEqual(user((await load("codex@1", h, folder, "local")).placed), [
    `# AGENTS.md instructions for ${folder}\n\n<INSTRUCTIONS>\nroot\n\nfor files under ${path.join(folder, "api")}\n\napi rules\n</INSTRUCTIONS>`,
  ]);
  await fs.mkdir(path.join(h, ".codex"));
  await fs.writeFile(
    path.join(h, ".codex/config.toml"),
    `[projects."${folder}"]\ntrust_level = "untrusted"\n`,
  );
  const untrusted = await load("codex@1", h, folder, "local");
  assert.deepEqual(untrusted.placed, []);
  assert.deepEqual(untrusted.skipped, [
    { source: folder, reason: "Codex reads no project files in a folder marked untrusted" },
  ]);
  assert.deepEqual(codexConfig(null, []), { fallbacks: [], maxBytes: 32768, untrusted: false });
});

// Claude Code: the documented rules (code.claude.com/docs/en/memory) and the message seen in this app's sessions.

const claudeMessage = (blocks) =>
  `<system-reminder>\nCodebase and user instructions are shown below.\n\n${blocks.join("\n\n")}\n</system-reminder>`;
const USER = "user's private global instructions for all projects";
const PROJECT = "project instructions, checked into the codebase";

test("claude-code@1: the user's file, its import as its own block, then AGENTS.md where no CLAUDE.md is above", async (t) => {
  const h = await home(t, {
    ".claude/CLAUDE.md": "@~/.agents/AGENTS.md\n\n## Adapter\n",
    ".agents/AGENTS.md": "Shared guide.\n",
    "AGENTS.md": "Read ~/.agents/AGENTS.md.\n",
    "Projects/AGENTS.md": "Projects guide.",
  });
  const folder = path.join(h, "Projects");
  const { placed } = await load("claude-code@1", h, folder);
  // The user's own ~/.claude/CLAUDE.md doesn't count as a CLAUDE.md above the folder, so the AGENTS.md files load (and the home shim).
  assert.deepEqual(user(placed), [
    claudeMessage([
      `Contents of ${h}/.claude/CLAUDE.md (${USER}):\n\n@~/.agents/AGENTS.md\n\n## Adapter`,
      `Contents of ${h}/.agents/AGENTS.md (${USER}):\n\nShared guide.`,
      `Contents of ${h}/AGENTS.md (${PROJECT}):\n\nRead ~/.agents/AGENTS.md.`,
      `Contents of ${folder}/AGENTS.md (${PROJECT}):\n\nProjects guide.`,
    ]),
  ]);
});

test("claude-code@1: a CLAUDE.md anywhere above stops every AGENTS.md by default; claude-md-and-agents-md reads both, CLAUDE.md first", async (t) => {
  const h = await home(t, {
    "Projects/CLAUDE.local.md": "local notes",
    "Projects/AGENTS.md": "projects agents",
    "Projects/app/AGENTS.md": "app agents",
    "Projects/app/CLAUDE.md": "app claude",
    "Projects/app/web/AGENTS.md": "web agents",
  });
  const folder = path.join(h, "Projects/app");
  const sources = async () =>
    (await load("claude-code@1", h, folder)).files.map((f) => path.relative(h, f.source));
  assert.deepEqual(await sources(), ["Projects/CLAUDE.local.md", "Projects/app/CLAUDE.md"]);
  await fs.mkdir(path.join(h, ".claude"));
  await fs.writeFile(
    path.join(h, ".claude/settings.json"),
    JSON.stringify({
      pluginConfigs: {
        "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } },
      },
    }),
  );
  assert.deepEqual(await sources(), [
    "Projects/CLAUDE.local.md",
    "Projects/AGENTS.md",
    "Projects/app/CLAUDE.md",
    "Projects/app/AGENTS.md",
    "Projects/app/web/AGENTS.md",
  ]);
  const local = (await load("claude-code@1", h, folder)).placed[0].text;
  assert.match(
    local,
    /Contents of \S+CLAUDE\.local\.md \(user's private project instructions, not checked in\):\n\nlocal notes/,
  );
  assert.equal(
    claudeMode({
      pluginConfigs: { "agents-md@builtin": { options: { instructionFiles: "claude-md" } } },
    }),
    "claude-md",
  );
  assert.equal(claudeMode(null), "claude-md-or-agents-md");
});

test("claude-code@1 imports: four hops, each file once, inside home only, never from code", async (t) => {
  const h = await home(t, {
    "p/CLAUDE.md":
      "Start @one.md and `@skipped.md`\n\n```\n@fenced.md\n```\n@/etc/hosts\n@my\\ notes.md",
    "p/one.md": "one @two.md",
    "p/two.md": "two @three.md @one.md",
    "p/three.md": "three @four.md",
    "p/four.md": "four @five.md",
    "p/five.md": "five",
    "p/my notes.md": "spaced",
    "p/skipped.md": "never",
    "p/fenced.md": "never",
  });
  const { files, skipped } = await load("claude-code@1", h, path.join(h, "p"), "local");
  assert.deepEqual(
    files.map((f) => [path.basename(f.source), f.kind]),
    [
      ["CLAUDE.md", "guide"],
      ["one.md", "import"],
      ["two.md", "import"],
      ["three.md", "import"],
      ["four.md", "import"],
      ["my notes.md", "import"],
    ],
  );
  assert.deepEqual(skipped, [
    { source: "/etc/hosts", reason: `Import outside ${path.join(h, "p")}` },
  ]);
  assert.deepEqual(importPaths('a@b.com @x.md\n`@y.md` @"q.md"'), ["x.md"]);
});

test("claude-code@1: rules load up front, a rule with paths says where it applies; block comments are removed", async (t) => {
  const h = await home(t, {
    "p/CLAUDE.md":
      "Keep.\n<!-- maintainer note\nspanning lines -->\nAlso keep.\n```\n<!-- kept in code -->\n```\n",
    "p/.claude/rules/api.md": '---\npaths:\n  - "src/api/**/*.ts"\n---\n\nValidate input.',
    "p/.claude/rules/style/plain.md": "Two spaces.",
  });
  const folder = path.join(h, "p");
  const { files } = await load("claude-code@1", h, folder, "local");
  assert.deepEqual(
    files.map((f) => [path.relative(folder, f.source), f.text]),
    [
      ["CLAUDE.md", "Keep.\nAlso keep.\n```\n<!-- kept in code -->\n```\n"],
      [
        ".claude/rules/api.md",
        `Applies to files matching src/api/**/*.ts under ${folder}.\n\n---\npaths:\n  - "src/api/**/*.ts"\n---\n\nValidate input.`,
      ],
      [".claude/rules/style/plain.md", "Two spaces."],
    ],
  );
  assert.equal(stripComments("<!-- a -->\nb"), "b");
});

// Gemini CLI: memoryDiscovery.ts, memoryImportProcessor.ts and snippets.ts at 8ba1fdb.

test("gemini-cli@1: the global file in the system instructions, the folders' files sorted by path in the user message", async (t) => {
  const h = await home(t, {
    ".gemini/GEMINI.md": "global",
    ".gemini/settings.json": JSON.stringify({ context: { fileName: ["AGENTS.md", "GEMINI.md"] } }),
    "repo/GEMINI.md": "repo gemini",
    "repo/AGENTS.md": "repo agents",
    "repo/sub/AGENTS.md": "sub agents",
  });
  const folder = path.join(h, "repo");
  const { placed } = await load("gemini-cli@1", h, folder);
  assert.equal(placed.length, 2);
  assert.equal(placed[0].where, "system");
  assert.ok(
    placed[0].text.startsWith(
      "# Contextual Instructions (AGENTS.md, GEMINI.md)\nThe following content",
    ),
  );
  assert.ok(
    placed[0].text.endsWith(
      `<loaded_context>\n--- Context from: ${h}/.gemini/GEMINI.md ---\nglobal\n--- End of Context from: ${h}/.gemini/GEMINI.md ---\n</loaded_context>`,
    ),
  );
  const block = (rel, text) =>
    `--- Context from: ${h}/${rel} ---\n${text}\n--- End of Context from: ${h}/${rel} ---`;
  assert.deepEqual(placed[1], {
    where: "user",
    text: `<loaded_context>\n<project_context>\n${[
      block("repo/AGENTS.md", "repo agents"),
      block("repo/GEMINI.md", "repo gemini"),
      block("repo/sub/AGENTS.md", "sub agents"),
    ].join("\n\n")}\n</project_context>\n</loaded_context>`,
    sources: [`${h}/repo/AGENTS.md`, `${h}/repo/GEMINI.md`, `${h}/repo/sub/AGENTS.md`],
    choice: true,
  });
  assert.deepEqual(geminiNames({}), ["GEMINI.md"]);
  assert.deepEqual(geminiNames({ context: { fileName: "X.md" } }), ["X.md"]);
});

test("gemini-cli@1 imports in place, inside the project root, each file once on a path", async (t) => {
  const h = await home(
    t,
    {
      "repo/GEMINI.md": "Top @./a.md `@./b.md` @../outside.md @./a.md",
      "repo/a.md": "A @./missing.md",
      "outside.md": "never",
    },
    { git: ["repo"] },
  );
  const { files } = await load("gemini-cli@1", h, path.join(h, "repo"), "local");
  assert.equal(
    files[0].text,
    `Top <!-- Imported from: ./a.md -->\nA <!-- Import failed: ./missing.md - ENOENT: no such file or directory, access '${h}/repo/missing.md' -->\n<!-- End of import from: ./a.md --> \`@./b.md\` <!-- Import failed: ../outside.md - Path traversal attempt --> <!-- Imported from: ./a.md -->\nA <!-- Import failed: ./missing.md - ENOENT: no such file or directory, access '${h}/repo/missing.md' -->\n<!-- End of import from: ./a.md -->`,
  );
});

// The review's findings on a37c60042.

test("no loader follows a link out of its folder, and a project's file never imports from elsewhere in home", async (t) => {
  const h = await home(t, {
    ".ssh/config": "secret",
    ".aws/credentials": "secret",
    "repo/notes.md": "notes",
    "user/CLAUDE.md": "@~/.aws/credentials\n@notes.md",
    "gem/GEMINI.md": "@./link.md",
  });
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"])
    await fs.symlink(path.join(h, ".ssh/config"), path.join(h, "repo", name));
  await fs.symlink(path.join(h, ".aws/credentials"), path.join(h, "gem/link.md"));
  const repo = path.join(h, "repo");
  for (const tag of ["codex@1", "claude-code@1", "gemini-cli@1"]) {
    const { placed, skipped } = await load(tag, h, repo, "local");
    assert.ok(!JSON.stringify(placed).includes("secret"), tag);
    assert.ok(
      skipped.some((s) => s.reason === "Source follows a link outside its folder"),
      tag,
    );
  }
  // A project's CLAUDE.md imports only inside its project: not ~/.aws, but its own notes.
  const claude = await load("claude-code@1", h, path.join(h, "user"), "local");
  assert.deepEqual(
    claude.files.map((f) => path.basename(f.source)),
    ["CLAUDE.md"],
  );
  assert.equal(claude.skipped[0].reason, `Import outside ${path.join(h, "user")}`);
  // Gemini CLI resolves the link before it checks the project root, as validateImportPath does.
  const gemini = await load("gemini-cli@1", h, path.join(h, "gem"), "local");
  assert.equal(gemini.files[0].text, "<!-- Import failed: ./link.md - Path traversal attempt -->");
});

test("imports work for a workspace outside home", async (t) => {
  const h = await home(t, {});
  const outside = path.join(path.dirname(h), "outside");
  await fs.mkdir(path.join(outside, "docs"), { recursive: true });
  await fs.writeFile(path.join(outside, "CLAUDE.md"), "@docs/a.md");
  await fs.writeFile(path.join(outside, "GEMINI.md"), "@./docs/a.md");
  await fs.writeFile(path.join(outside, "docs/a.md"), "imported");
  const claude = await load("claude-code@1", h, outside, "local");
  assert.deepEqual(
    claude.files.map((f) => f.text),
    ["@docs/a.md", "imported"],
  );
  const gemini = await load("gemini-cli@1", h, outside, "local");
  assert.match(gemini.files[0].text, /<!-- Imported from: \.\/docs\/a\.md -->\nimported\n/);
});

test("subfolder guides keep the order they always had, by whole path, for none@1 and jai@1", async (t) => {
  const names = ["app", "app-web", "api", "api.v2"];
  const h = await home(t, Object.fromEntries(names.map((n) => [`repo/${n}/AGENTS.md`, n])), {
    git: ["repo"],
  });
  const snapshot = await createWorkspaceKnowledge({ home: h }).snapshot({
    selectSkills: workspaceSkills.select,
    folder: path.join(h, "repo"),
    scope: "local",
  });
  const old = names
    .map((n) => `${n}/AGENTS.md`)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  assert.deepEqual(
    snapshot.guides.map((g) => path.relative(path.join(h, "repo"), g.source)),
    old,
  );
});

test("claude-code@1: a subfolder's .claude/CLAUDE.md is its own, read in a git repository, and keeps that subfolder's AGENTS.md out", async (t) => {
  const h = await home(
    t,
    {
      "repo/sub/.claude/CLAUDE.md": "sub claude",
      "repo/sub/AGENTS.md": "sub agents",
      "repo/other/AGENTS.md": "other agents",
    },
    { git: ["repo"] },
  );
  const { files } = await load("claude-code@1", h, path.join(h, "repo"), "local");
  assert.deepEqual(
    files.map((f) => [
      path.relative(path.join(h, "repo"), f.source),
      f.under && path.basename(f.under),
    ]),
    [
      ["other/AGENTS.md", "other"],
      ["sub/.claude/CLAUDE.md", "sub"],
    ],
  );
});

test("codex@1 reads TOML numbers with underscores and trims fallback names", () => {
  const config = codexConfig(
    'project_doc_max_bytes = 65_536\nproject_doc_fallback_filenames = [" NOTES.md ", "A\\u0042.md"]\n',
    [],
  );
  assert.equal(config.maxBytes, 65536);
  assert.deepEqual(config.fallbacks, ["NOTES.md", "AB.md"]);
});
