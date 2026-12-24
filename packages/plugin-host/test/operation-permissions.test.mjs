import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { OperationPermissions, operationForCall } from "../src/operation-permissions.ts";

const binding = { id: "jai/files", principal: "fixture", sha256: "1".repeat(64) };
const context = { chatId: "chat", planner: false, present: true };
const signal = new AbortController().signal;
const operation = "native.fileAuthorize";
const manifest = (decision = "ask", overrides = {}) => ({
  label: "Files",
  operations: [{ id: operation, effect: "change", default: decision, overrides }],
});

test("declaration mode and planner overrides, redacted persistent audit, chat deletion, exact artifact checks", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-operation-permissions-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let current = manifest("ask", { auto: "allow", bypass: "deny", planner: "deny" });
  let approvedHash = binding.sha256;
  const prompts = [];
  const options = {
    profile,
    manifest: (candidate) => {
      assert.equal(candidate.sha256, approvedHash);
      return current;
    },
    prompt: async (request) => {
      prompts.push(request.operation);
      return true;
    },
  };
  let gate = new OperationPermissions(options);
  let grant = await gate.authorize(binding, operation, context, signal);
  grant.check();
  grant.finish(true);
  assert.deepEqual(prompts, [operation]);
  gate.setMode("auto");
  assert.throws(() => grant.check());
  grant = await gate.authorize(binding, operation, context, signal);
  grant.finish(true);
  await assert.rejects(gate.authorize(binding, operation, { ...context, planner: true }, signal), {
    code: "PERMISSION_DENIED",
  });
  gate.setMode("bypass", context.chatId);
  await assert.rejects(gate.authorize(binding, operation, context, signal), {
    code: "PERMISSION_DENIED",
  });
  assert.deepEqual(prompts, [operation]);
  gate.close();
  gate = new OperationPermissions(options);
  try {
    assert.equal(gate.mode(context.chatId), "bypass");
    assert.equal(gate.mode("other"), "auto");
    const activity = gate.activity();
    assert.deepEqual(
      activity.map(({ mode, decision, override, outcome }) => ({
        mode,
        decision,
        override,
        outcome,
      })),
      [
        { mode: "bypass", decision: "deny", override: "bypass", outcome: "denied" },
        { mode: "auto", decision: "deny", override: "planner", outcome: "denied" },
        { mode: "auto", decision: "allow", override: "auto", outcome: "completed" },
        { mode: "ask", decision: "ask", override: null, outcome: "completed" },
      ],
    );
    assert.ok(
      activity.every((row) => !Object.hasOwn(row, "chatId") && !Object.hasOwn(row, "args")),
    );
    gate.deleteChat(context.chatId);
    assert.deepEqual(gate.activity(), []);
    assert.equal(gate.mode(context.chatId), "auto");
    grant = await gate.authorize(binding, operation, context, signal);
    approvedHash = "2".repeat(64);
    assert.throws(() => grant.check());
  } finally {
    gate.close();
  }
});

test("deny, absent person, missing declaration and aborted approval never grant a permission", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-operation-denials-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let current = manifest("deny");
  let answer;
  let prompted = 0;
  const gate = new OperationPermissions({
    profile,
    manifest: () => current,
    prompt: () => {
      prompted++;
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
  });
  try {
    await assert.rejects(gate.authorize(binding, operation, context, signal), {
      code: "PERMISSION_DENIED",
    });
    current = manifest();
    await assert.rejects(
      gate.authorize(binding, operation, { ...context, present: false }, signal),
      { code: "PERMISSION_DENIED" },
    );
    await assert.rejects(gate.authorize(binding, "missing", context, signal), {
      code: "PERMISSION_DENIED",
    });
    assert.equal(prompted, 0);
    const cancellation = new AbortController();
    const awaiting = gate.authorize(binding, operation, context, cancellation.signal);
    cancellation.abort();
    answer(true);
    await assert.rejects(awaiting, { code: "PERMISSION_DENIED" });
    const stale = gate.authorize(binding, operation, context, signal);
    current = manifest("deny");
    answer(true);
    await assert.rejects(stale, { code: "PERMISSION_DENIED" });
    assert.ok(gate.activity().every((entry) => entry.outcome === "denied"));
  } finally {
    gate.close();
  }
});

test("semantic methods map to declared operations, internal slot protocols keep separate fences", () => {
  for (const name of ["provider.send", "provider.managed"])
    assert.equal(operationForCall(name, null, "out"), "provider.send");
  assert.equal(operationForCall("tool.execute", { name: "edit_file" }, "out"), operation);
  assert.equal(operationForCall("tool.execute", { name: "web_search" }, "out"), "search");
  assert.equal(operationForCall("tool.execute", { name: "web_fetch" }, "out"), "read");
  assert.equal(operationForCall("tool.search", null, "out"), "search");
  assert.equal(operationForCall("tool.read", null, "out"), "read");
  assert.equal(operationForCall("planner.approved", null, "in"), "planner.change");
  assert.equal(operationForCall("planner.accountRead", null, "in"), "planner.read");
  assert.equal(operationForCall("planner.commit", null, "out"), "planner.change");
  for (const name of [
    operation,
    "native.webKey",
    "native.webRequest",
    "native.browser",
    "native.browserPaths",
    "native.browserPicture",
    "native.image",
    "native.shell",
    "nativeModel.describe",
    "nativeModel.start",
    "nativeModel.discover",
    "nativeModel.read",
    "nativeModel.write",
    "nativeModel.close",
    "nativeModel.permission",
    "chatgpt.list",
    "chatgpt.accounts",
    "chatgpt.token",
    "chatgpt.signIn",
    "chatgpt.use",
    "chatgpt.signOut",
    "secrets.get",
    "secrets.set",
    "secrets.delete",
    "instructions.read",
    "instructions.size",
    "instructions.subfolderFiles",
    "instructions.markdownUnder",
    "instructions.gitRoot",
  ])
    assert.equal(operationForCall(name, null, "in"), name);
  for (const name of ["context.modelCall", "context.retrieve", "memory.embed"])
    assert.equal(operationForCall(name, null, "in"), null);
  assert.throws(() => operationForCall("native.unknown", null, "in"), {
    code: "PERMISSION_DENIED",
  });
});

test("Skills Save approval cannot survive mode, generation, choice, chat or process changes", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-skill-save-permissions-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const options = {
    profile,
    manifest: () => ({
      label: "Skills",
      operations: [
        { id: "skill.write", effect: "change", default: "ask", overrides: { auto: "deny" } },
      ],
    }),
    prompt: async () => true,
  };
  let gate = new OperationPermissions(options);
  async function proposal(id, chat = context.chatId) {
    const grant = await gate.authorize(
      binding,
      "skill.write",
      { ...context, chatId: chat },
      signal,
    );
    grant.rememberSkillSave(id);
    grant.finish(true);
    return grant;
  }
  const save = (id, chat = context.chatId) => gate.takeSkillSave(id, chat, true, () => true);
  try {
    await proposal("once");
    assert.equal(save("once"), true);
    assert.equal(save("once"), false);
    let grant = await proposal("mode");
    gate.setMode("auto");
    gate.setMode("ask");
    assert.throws(() => grant.check());
    assert.equal(save("mode"), false);
    grant = await proposal("lifecycle");
    gate.invalidateLineage(binding.principal);
    // Fresh activation uses the same artifact identity but a different live generation.
    await proposal("reactivated");
    assert.throws(() => grant.check());
    assert.equal(save("lifecycle"), false);
    assert.equal(save("reactivated"), true);
    grant = await proposal("choice");
    gate.invalidateSkillSaves();
    gate.invalidateSkillSaves();
    assert.throws(() => grant.check());
    assert.equal(save("choice"), false);
    const otherChat = await proposal("other", "other chat");
    grant = await proposal("deleted");
    gate.deleteChat(context.chatId);
    assert.throws(() => grant.check());
    assert.equal(save("deleted"), false);
    otherChat.check();
    assert.equal(save("other", "other chat"), true);
    await proposal("restart");
    gate.close();
    gate = new OperationPermissions(options);
    assert.equal(save("restart"), false);
    await proposal("fresh");
    assert.equal(save("fresh"), true);
  } finally {
    gate.close();
  }
});

test("audit v2 migration preserves historic rows and binds new entries to redacted host authority", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { writeFile } = await import("node:fs/promises");
  const profile = await mkdtemp(join(tmpdir(), "jai-permission-audit-migration-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const path = join(profile, "permissions.sqlite");
  await writeFile(path, "", { mode: 0o600 });
  let db = new DatabaseSync(path);
  db.exec(`CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, chat TEXT, lineage TEXT NOT NULL,
    pluginId TEXT NOT NULL, operation TEXT NOT NULL, mode TEXT NOT NULL, decision TEXT NOT NULL,
    override TEXT, outcome TEXT NOT NULL, reason TEXT NOT NULL);
    INSERT INTO audit(time,chat,lineage,pluginId,operation,mode,decision,override,outcome,reason)
      VALUES(1,'chat','fixture','jai/files','native.fileAuthorize','ask','allow',NULL,'completed','Allowed');
    PRAGMA user_version=1`);
  db.close();
  const gate = new OperationPermissions({ profile, manifest: () => manifest("allow") });
  try {
    const grant = await gate.authorize(
      binding,
      operation,
      {
        ...context,
        callId: "host-call",
        turnId: "private-turn",
        invocationId: "private-invocation",
        activationGeneration: 3,
      },
      signal,
    );
    grant.finish(true);
    const [current, historic] = gate.activity();
    assert.equal(current.artifactHash, binding.sha256);
    assert.equal(current.callId, "host-call");
    assert.equal(current.activationGeneration, 3);
    assert.ok(current.lifecycleEpoch && current.policyEpoch);
    assert.equal(historic.time, 1);
    assert.equal(historic.artifactHash, null);
    for (const row of [current, historic]) {
      assert.equal(Object.hasOwn(row, "chat"), false);
      assert.equal(Object.hasOwn(row, "turnId"), false);
      assert.equal(Object.hasOwn(row, "invocationId"), false);
    }
    db = new DatabaseSync(path);
    try {
      const privateRow = db
        .prepare("SELECT chat,turnId,invocationId FROM audit WHERE id=?")
        .get(current.id);
      assert.equal(privateRow.chat, context.chatId);
      assert.equal(privateRow.turnId, "private-turn");
      assert.equal(privateRow.invocationId, "private-invocation");
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
    } finally {
      db.close();
    }
    gate.deleteChat(context.chatId);
    assert.deepEqual(gate.activity(), []);
  } finally {
    gate.close();
  }
});

test("sending a message is permission for its reply's model requests, and for nothing else", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-operation-permissions-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let send = "ask";
  const prompts = [];
  const gate = new OperationPermissions({
    profile,
    manifest: () => ({
      label: "Provider",
      operations: [
        { id: "provider.send", effect: "reaches-others", default: send, overrides: {} },
        { id: operation, effect: "change", default: "ask", overrides: {} },
      ],
    }),
    prompt: async (request) => {
      prompts.push(request.operation);
      return true;
    },
  });
  t.after(() => gate.close());
  const sent = { ...context, userSent: true };
  const grant = await gate.authorize(binding, "provider.send", sent, signal);
  grant.finish(true);
  assert.deepEqual(prompts, []);
  assert.equal(gate.activity()[0].reason, "Sent by the user");
  await gate.authorize(binding, operation, sent, signal);
  await gate.authorize(binding, "provider.send", context, signal);
  assert.deepEqual(prompts, [operation, "provider.send"]);
  await assert.rejects(
    gate.authorize(binding, "provider.send", { ...context, present: false }, signal),
    { code: "PERMISSION_DENIED" },
  );
  send = "deny";
  await assert.rejects(gate.authorize(binding, "provider.send", sent, signal), {
    code: "PERMISSION_DENIED",
  });
});
