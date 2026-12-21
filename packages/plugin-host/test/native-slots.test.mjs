import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildNativeSlot } from "../../../plugins/jai/build-native-slot.mjs";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { createWorkspaceKnowledge } from "../../engine/src/workspace-knowledge.ts";
import { instructionsByTag } from "../../plugins/instructions/src/instructions.ts";
import { routers } from "../../plugins/router/src/routers.ts";
import { workspaceSkillsV2 } from "../../plugins/skills/src/skills.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { DiscoveryScopes, INSTRUCTION_SERVICES } from "../src/instruction-scopes.ts";
import {
  acquireSlotInvocation,
  createInstructionsProxy,
  createRouterProxy,
  createSkillsProxy,
  INSTRUCTIONS_METHODS,
  ROUTER_METHODS,
  SKILLS_METHODS,
} from "../src/slot-proxies.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const apiVersion = "1.0.0";
const base = {
  chatId: "fixture-chat",
  ownerChatId: "fixture-chat",
  turnId: "fixture-turn",
  permissions: new Set(),
};

async function setup(t, name) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-native-slot-")));
  const scopes = new DiscoveryScopes();
  const artifact = await buildNativeSlot(name, { apiVersion });
  const repeated = await buildNativeSlot(name, { apiVersion });
  assert.deepEqual(artifact.bytes, repeated.bytes);
  assert.equal(artifact.inspected.manifest.id, "jai/" + name);
  const staged = await stagePlugin(artifact.bytes, { apiVersion }, root);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "synthetic-publisher",
    sha256: staged.sha256,
    cwd: root,
    entry: join(staged.directory, staged.manifest.entry),
    environment: { HOME: root, TMPDIR: root },
  };
  const states = [];
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: (candidate) =>
      candidate.id === binding.id &&
      candidate.sha256 === binding.sha256 &&
      candidate.principal === binding.principal,
    outbound: () =>
      ({ router: ROUTER_METHODS, skills: SKILLS_METHODS, instructions: INSTRUCTIONS_METHODS })[
        name
      ],
    services: () => (name === "instructions" ? scopes.services() : new Map()),
    onStatus: (_binding, status) => states.push(status),
  });
  t.after(async () => {
    await supervisor.close();
    await rm(root, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  assert.equal(supervisor.status(binding.id), "ready");
  const authority = {
    ...base,
    permissions: new Set(name === "instructions" ? INSTRUCTION_SERVICES : []),
  };
  assert.throws(
    () => acquireSlotInvocation(supervisor, { ...binding, sha256: "wrong" }, authority),
    { code: "CAPABILITY_UNAVAILABLE" },
  );
  const invocation = acquireSlotInvocation(supervisor, binding, authority);
  t.after(() => invocation.lease.release());
  return { root, scopes, artifact, lease: invocation.lease, invocation, states };
}

function route(id, model, extra = {}) {
  return {
    id,
    provider: "codex",
    model,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    ...extra,
  };
}

test("installed Router ESM delegates the real catalog logic and returns exact admitted host routes", async (t) => {
  const { invocation } = await setup(t, "router");
  const router = createRouterProxy("cards@1", invocation);
  const a = route("a", "gpt-6.2-sol", {
    identity: "first",
    profileId: "private-outside-router-facts",
  });
  const b = route("b", "gpt-6.2-sol", { identity: "second" });
  const c = route("c", "gpt-6-luna");
  const key = route("key", "gpt-6.2-sol", { billing: "key" });
  const messages = [{ role: "user", content: "Fix src/index.ts" }];
  const facts = { folder: true };
  const plan = await router.plan({
    messages,
    factsData: facts,
    facts: () => {
      throw new Error("callback must remain local");
    },
  });
  assert.deepEqual(plan, await routers["cards@1"].plan({ messages, facts: () => facts }));
  const admission = await router.admit(plan, [a, b, c], [], {
    chat: { messages },
    defaults: {},
    useDefault: true,
    keys: false,
    requested: null, // An unset effort from a stored chat serializes as an omitted field.
  });
  assert.strictEqual(admission.current[0], a);
  const choice = await router.route({
    routes: [a, b, c, key],
    preferred: "automatic",
    plan,
    quotaMap: { a: { usedPercent: 90 }, b: { usedPercent: 10 } },
    inFlightMap: { a: 1, b: 0, c: 0, key: 0 },
    maxRunsPerAccount: 2,
    quotaFor: () => {
      throw new Error("must use serialized quota snapshot");
    },
    inFlightFor: () => {
      throw new Error("must use serialized in-flight snapshot");
    },
  });
  assert.strictEqual(choice.route, b);
  assert.equal(await router.effortFor(b, plan), "medium");
  assert.equal(await router.keepsModel(b, plan, "medium"), true);
  assert.deepEqual(await router.record(plan), await routers["cards@1"].record(plan));
  assert.strictEqual(
    (await router.route({ routes: [key, b], preferred: "automatic", plan, keys: true })).route,
    key,
  );
  const pinned = await router.route({ routes: [a, b], preferred: a.id });
  assert.strictEqual(pinned.route, a);

  const keywords = createRouterProxy("keywords@1", invocation);
  assert.equal(await keywords.plan({ messages }), null);
  const result = await keywords.route({
    routes: [a, c],
    preferred: "automatic",
    chat: { messages: [{ role: "user", content: "translate this sentence" }] },
  });
  assert.strictEqual(result.route, c);
});

test("installed Skills ESM preserves selection identity and actual declared capabilities", async (t) => {
  const { invocation, artifact } = await setup(t, "skills");
  const capabilities = {
    search: artifact.inspected.manifest.operations.some((op) => op.id === "skill.search"),
    write: artifact.inspected.manifest.operations.some((op) => op.id === "skill.write"),
  };
  const proxy = await createSkillsProxy("workspace@2", invocation, capabilities);
  assert.deepEqual(proxy.listBudget, workspaceSkillsV2.listBudget);
  assert.equal(proxy.search, workspaceSkillsV2.search);
  assert.equal(proxy.write, workspaceSkillsV2.write);
  const found = [
    { name: "one", description: "first", source: "/fixture/skill-one", revision: "a" },
    { name: "two", description: "second", source: "/fixture/skill-two", error: "unreadable" },
  ];
  const selected = await proxy.select(found);
  assert.strictEqual(selected[0], found[0]);
  assert.strictEqual(selected[1], found[1]);
  await assert.rejects(
    createSkillsProxy("workspace@2", invocation, { search: true, write: false }),
    { code: "PERMISSION_DENIED" },
  );
});

async function write(root, files) {
  for (const [relative, text] of Object.entries(files)) {
    const file = join(root, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}
async function readSnapshot(instructions, home, folder, scope) {
  const snapshot = await createWorkspaceKnowledge({ home, fts: false }).snapshot({
    folder,
    scope,
    instructions,
    selectSkills: workspaceSkillsV2.select,
  });
  const discovered = snapshot.instructionFiles;
  const placed = await instructions.place({
    role: "chat",
    folder,
    files: discovered?.files ?? [],
    ...(discovered?.meta ? { meta: discovered.meta } : {}),
    guides: snapshot.guides,
    sharedGuide: snapshot.sharedGuide,
  });
  return { discovered, placed };
}

test("installed Instructions ESM calls guarded host discovery; output matches each existing loader", async (t) => {
  const { root, scopes, invocation } = await setup(t, "instructions");
  const home = join(root, "home");
  const folder = join(home, "repo");
  await write(home, {
    ".codex/AGENTS.md": "Codex global guide",
    ".codex/config.toml": 'project_doc_fallback_filenames = ["EXAMPLE.md"]',
    ".claude/CLAUDE.md": "Claude global guide",
    ".claude/rules/style.md": "Claude global rule",
    ".gemini/GEMINI.md": "Gemini global guide",
    ".gemini/settings.json": JSON.stringify({ context: { fileName: "GEMINI.md" } }),
    ".agents/AGENTS.md": "Shared guidance",
    "repo/AGENTS.md": "Project guide",
    "repo/CLAUDE.md": "Claude project guide\n@reference.md",
    "repo/reference.md": "Imported reference",
    "repo/GEMINI.md": "Gemini project\n@reference.md",
    "repo/.claude/rules/types.md": "---\npaths: [src/**]\n---\nTypes guidance",
    "repo/src/AGENTS.md": "Subfolder guide",
    "repo/src/CLAUDE.md": "Claude subfolder",
    "repo/src/GEMINI.md": "Gemini subfolder",
  });
  for (const tag of ["jai@1", "codex@1", "claude-code@1", "gemini-cli@1"]) {
    const proxy = createInstructionsProxy(tag, invocation, scopes);
    for (const scope of ["global", "local"]) {
      const actual = await readSnapshot(proxy, home, folder, scope);
      const expected = await readSnapshot(instructionsByTag(tag), home, folder, scope);
      assert.deepEqual(actual, expected, tag + " " + scope);
    }
  }
  // A filesystem link outside the allowed directory never supplies text.
  const outside = join(root, "outside.md");
  await writeFile(outside, "outside secret");
  await symlink(outside, join(folder, "AGENTS.override.md"));
  const proxy = createInstructionsProxy("codex@1", invocation, scopes);
  const result = await readSnapshot(proxy, home, folder, "local");
  assert.ok(!JSON.stringify(result).includes("outside secret"));
  assert.ok(result.discovered.files.some((file) => file.text === "Project guide"));
});

test("host rejects invented routes, skill sources and placement sources", async () => {
  const malicious = {
    authority: base,
    lease: {
      async call(method) {
        if (method === "router.route") return { id: "forged" };
        if (method === "router.admit") return { current: ["forged"], saved: [], effort: null };
        if (method === "skills.describe") return {};
        if (method === "skills.select") return ["/not/offered"];
        if (method === "instructions.place")
          return [{ where: "user", text: "invented", sources: ["/not/offered"] }];
        throw new Error(method);
      },
    },
  };
  const router = createRouterProxy("cards@1", malicious);
  const routes = [route("actual", "gpt-6.2-sol")];
  await assert.rejects(router.route({ routes }), { code: "PERMISSION_DENIED" });
  await assert.rejects(
    router.admit(null, routes, [], { chat: {}, defaults: {}, useDefault: true, keys: false }),
    { code: "PERMISSION_DENIED" },
  );
  const skills = await createSkillsProxy("workspace@1", malicious, { search: false, write: false });
  await assert.rejects(skills.select([{ name: "actual", description: "", source: "/offered" }]), {
    code: "PERMISSION_DENIED",
  });
  const instructions = createInstructionsProxy("jai@1", malicious, new DiscoveryScopes());
  await assert.rejects(
    instructions.place({ role: "chat", folder: null, files: [], guides: [], sharedGuide: null }),
    { code: "PERMISSION_DENIED" },
  );
});

test("instruction discovery rejects outside reads, undeclared grants, stale sessions and forged sources", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-instruction-scope-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const folder = join(home, "repo");
  await write(home, { "repo/AGENTS.md": "local", ".codex/AGENTS.md": "global" });
  await writeFile(join(root, "outside.md"), "outside");
  const calls = [];
  const io = {
    home,
    folder,
    chain: [folder],
    scope: "local",
    async read(file) {
      calls.push(file);
      return { text: "local", real: file };
    },
    async size() {
      return 5;
    },
    async subfolderFiles() {
      return [];
    },
    async markdownUnder() {
      return [];
    },
    async gitRoot() {
      return null;
    },
  };
  const scopes = new DiscoveryScopes();
  const authority = { ...base, permissions: new Set(INSTRUCTION_SERVICES) };
  const scope = scopes.open("codex@1", io, authority);
  const service = scopes.services().get("instructions.read");
  const binding = { id: "jai/instructions" };
  const invocation = {
    handle: "handle-one",
    signal: new AbortController().signal,
    check() {},
    async emit() {},
  };
  const request = { session: scope.id, file: join(folder, "AGENTS.md") };
  assert.equal(service.allowed(binding, authority, request), false);
  assert.equal(service.allowed(binding, scope.authority, request), true);
  assert.deepEqual(await service.run(request, invocation, scope.authority, binding), {
    text: "local",
    real: request.file,
  });
  assert.deepEqual(
    await service.run(
      { session: scope.id, file: join(root, "outside.md") },
      invocation,
      scope.authority,
      binding,
    ),
    { error: "Source outside instruction discovery scope" },
  );
  assert.deepEqual(
    await service.run(
      { session: scope.id, file: join(home, ".codex", "AGENTS.md") },
      invocation,
      scope.authority,
      binding,
    ),
    { error: "Source outside instruction discovery scope" },
  );
  assert.deepEqual(calls, [request.file]);
  await assert.rejects(
    service.run(request, { ...invocation, handle: "handle-two" }, scope.authority, binding),
    { code: "PERMISSION_DENIED" },
  );
  assert.throws(
    () =>
      scope.checkResult({
        files: [
          { source: join(root, "outside.md"), text: "invented", tier: "project", kind: "guide" },
        ],
        skipped: [],
      }),
    { code: "PERMISSION_DENIED" },
  );
  scope.close();
  assert.equal(service.allowed(binding, scope.authority, request), false);
});

test("instruction source grants do not expose tool credentials or arbitrary project imports", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-instruction-grants-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const folder = join(home, "repo");
  await write(home, {
    ".codex/auth.json": "private tool credentials",
    "repo/CLAUDE.md": "@reference.md\n`@secret.txt`",
    "repo/reference.md": "explicit reference",
    "repo/secret.txt": "unreferenced secret",
  });
  const calls = [];
  const io = {
    home,
    folder,
    chain: [home, folder],
    scope: "global",
    async read(file) {
      calls.push(file);
      return {
        text: file.endsWith("CLAUDE.md") ? "@reference.md\n`@secret.txt`" : "explicit reference",
        real: file,
      };
    },
    async size() {
      return 1;
    },
    async subfolderFiles() {
      return [];
    },
    async markdownUnder() {
      return [];
    },
    async gitRoot() {
      return null;
    },
  };
  const authority = { ...base, permissions: new Set(INSTRUCTION_SERVICES) };
  const scopes = new DiscoveryScopes();
  const service = scopes.services().get("instructions.read");
  const binding = { id: "jai/instructions" };
  const invocation = {
    handle: "test-handle",
    signal: new AbortController().signal,
    check() {},
    async emit() {},
  };
  const codex = scopes.open("codex@1", io, authority);
  const denied = { error: "Source outside instruction discovery scope" };
  assert.deepEqual(
    await service.run(
      { session: codex.id, file: join(home, ".codex", "auth.json") },
      invocation,
      codex.authority,
      binding,
    ),
    denied,
  );
  codex.close();
  const claude = scopes.open("claude-code@1", io, authority);
  const guide = join(folder, "CLAUDE.md");
  const reference = join(folder, "reference.md");
  const secret = join(folder, "secret.txt");
  await service.run({ session: claude.id, file: guide }, invocation, claude.authority, binding);
  assert.deepEqual(
    await service.run(
      { session: claude.id, file: reference, within: folder },
      invocation,
      claude.authority,
      binding,
    ),
    { text: "explicit reference", real: reference },
  );
  assert.deepEqual(
    await service.run(
      { session: claude.id, file: secret, within: folder },
      invocation,
      claude.authority,
      binding,
    ),
    denied,
  );
  assert.deepEqual(calls, [guide, reference]);
  claude.close();
});
