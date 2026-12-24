import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildPlugin, readArchive } from "@jai/plugin-store/archive";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { createWorkspaceKnowledge } from "@jai/engine/workspace-knowledge";
import { startReviewedInstalledCore } from "../src/reviewed-installed-core.ts";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";

const route = {
  id: "fixture:one",
  provider: "fixture",
  model: "one",
  account: "synthetic",
  efforts: ["low"],
  contextWindow: 65536,
};
const admission = { apiVersion: "1.1.0" };

test("installed Files tool enters the D19 gate before a real file edit; allow once, revoke, and deny", async (t) => {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "jai-installed-operation-permissions-")),
  );
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  let answer = false;
  let waitForAnswer;
  let outsideAllowed = true;
  const prompts = [];
  const host = await startReviewedInstalledCore({
    unsignedJaiNames: true,
    profile: join(directory, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://fixture.example"),
    fetch: async () => assert.fail("No network"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission,
    engine: {
      workspaceKnowledge: createWorkspaceKnowledge({ home: directory }),
      reflectChats: false,
    },
    authorizeJournal() {},
    askOperationPermission: async (request) => {
      prompts.push(request.operation);
      return waitForAnswer ? waitForAnswer(request.signal) : answer;
    },
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    models: {
      review: () => undefined,
      consent: () => ({
        allowed: false,
        billingConsent: false,
        backgroundConsent: false,
        automaticKeyBilling: false,
        incomingEmail: false,
      }),
      settingsAllowed: () => false,
    },
    tools: {
      grants: (_binding, manifest) => new Set(manifest.operations.map(({ id }) => id)),
      host: () => ({
        workspaceRoot: workspace,
        allowPath: ({ canonical }) => outsideAllowed && canonical.startsWith(workspace + "/"),
      }),
    },
  });
  t.after(async () => {
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const install = async (name, artifact, lineage) => {
    const file = join(directory, name + ".jaiplugin");
    await writeFile(file, artifact);
    const review = await host.marketplace.prepareLocalSelection("fixture", file, false, lineage);
    await host.marketplace.approve("fixture", review.token);
  };
  await install("context", (await buildContextLogger("context")).bytes);
  const files = await buildNativeTool("files");
  await install("files", files.bytes);
  const lineage = host.marketplace
    .listInstalled()
    .lineages.find((entry) => entry.id === "jai/files");
  assert.ok(lineage);
  const file = join(workspace, "file.txt");
  await writeFile(file, "before");
  const chat = host.engine.createChat("Permission fixture");
  await host.engine.setChatWorkspace(chat.id, workspace);
  async function run(oldText, newText) {
    let called = false;
    let serial = 0;
    host.transport.replaceProviders([
      {
        ids: ["fixture"],
        routes: async () => [route],
        run: async (request) => {
          if (called) return "done";
          called = true;
          assert.ok(request.tools.definitions.some(({ name }) => name === "edit_file"));
          await request.tools.call({
            id: `file-${++serial}`,
            name: "edit_file",
            arguments: { path: file, old_text: oldText, new_text: newText },
          });
          return "done";
        },
      },
    ]);
    await host.engine.send(chat.id, "Edit the fixture", route.id);
    assert.ok(called);
  }
  await run("before", "denied");
  assert.equal(await readFile(file, "utf8"), "before");
  assert.deepEqual(prompts, ["native.fileAuthorize"]);
  answer = true;
  await run("before", "allowed");
  assert.equal(await readFile(file, "utf8"), "allowed");
  assert.deepEqual(
    prompts,
    ["native.fileAuthorize", "native.fileAuthorize"],
    "one prompt for each semantic call, not a duplicate reverse call",
  );
  outsideAllowed = false;
  await run("allowed", "blocked by mandatory scope");
  assert.equal(await readFile(file, "utf8"), "allowed");
  outsideAllowed = true;
  // Cancel a real Core turn while its native operation awaits the person's approval. A late
  // dialog response must not revive the invocation or send the protected call to the child.
  let prompted, respond;
  const prompting = new Promise((resolve) => {
    prompted = resolve;
  });
  waitForAnswer = (signal) =>
    new Promise((resolve) => {
      respond = resolve;
      prompted(signal);
    });
  const interrupted = run("allowed", "cancelled");
  const promptSignal = await prompting;
  assert.equal(host.engine.stopReply(chat.id, host.engine.runs.get(chat.id).replyId), true);
  await assert.rejects(interrupted, /Stopped/);
  assert.equal(promptSignal.aborted, true);
  respond(true);
  waitForAnswer = undefined;
  assert.equal(await readFile(file, "utf8"), "allowed");
  // The installed supervisor also closes the exact generation's pending approvals on revocation.
  const revoking = new Promise((resolve) => {
    prompted = resolve;
  });
  waitForAnswer = (signal) =>
    new Promise((resolve) => {
      respond = resolve;
      prompted(signal);
    });
  const revoked = run("allowed", "revoked");
  const revokedSignal = await revoking;
  await host.runtime.supervisor.revoke("jai/files");
  respond(true);
  await revoked;
  assert.equal(revokedSignal.aborted, true);
  waitForAnswer = undefined;
  assert.equal(await readFile(file, "utf8"), "allowed");
  const edited = await readArchive(files.bytes);
  const manifest = JSON.parse(edited.get("plugin.json"));
  manifest.version = "1.1.0";
  const declaration = manifest.extensions["io.tntfx.jai"];
  declaration.version = "1.1.0";
  declaration.operations[0].default = "deny";
  edited.set("plugin.json", Buffer.from(JSON.stringify(manifest)));
  await install("denied-files", await buildPlugin(edited, admission), lineage.lineage);
  const previousPrompts = prompts.length;
  await run("allowed", "denied by declaration");
  assert.equal(await readFile(file, "utf8"), "allowed");
  assert.equal(prompts.length, previousPrompts);
  assert.ok(
    host.permissions
      .activity()
      .some(
        (item) =>
          item.operation === "native.fileAuthorize" &&
          item.decision === "deny" &&
          item.outcome === "denied",
      ),
  );
  assert.ok(
    host.permissions
      .activity()
      .some((item) => item.operation === "native.fileAuthorize" && item.outcome === "completed"),
  );
  // A deleted chat's permission audit is removed even when Logger was never installed.
  await host.engine.deleteChat(chat.id);
  assert.equal(
    host.permissions.activity().filter((item) => item.operation === "native.fileAuthorize").length,
    0,
  );
  for (const item of host.marketplace.listInstalled().lineages) {
    const review = await host.marketplace.prepareLifecycle("fixture", {
      kind: "remove",
      target: item.lineage,
    });
    await host.marketplace.approve("fixture", review.token);
  }
});
