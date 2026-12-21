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
