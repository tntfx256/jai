import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { startInstalledCore } from "../src/installed-core.ts";

test("clean desktop Core owns a separate empty profile and preserves data on reopen", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-clean-desktop-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = join(dir, "old-profile");
  await mkdir(old);
  await writeFile(join(old, "credential"), "synthetic old account");
  const options = {
    profile: join(dir, "clean-profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("startup must not contact Marketplace"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.0.0" },
    prepare: async () => assert.fail("no plugin installed"),
    policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable: () => assert.fail("no plugin installed"),
  };
  const core = await startInstalledCore(options);
  const chat = core.engine.createChat("Fresh chat");
  try {
    assert.equal(core.transport.hasProviders(), false);
    assert.deepEqual(core.marketplace.listInstalled().lineages, []);
    await assert.rejects(core.engine.send(chat.id, "hello"), { code: "MODEL_PLUGIN_REQUIRED" });
    await assert.rejects(startInstalledCore(options), /Close the app using this profile/);
  } finally {
    await core.close();
  }
  const reopened = await startInstalledCore(options);
  try {
    assert.equal(reopened.engine.getChat(chat.id).title, "Fresh chat");
    assert.equal(await readFile(join(old, "credential"), "utf8"), "synthetic old account");
  } finally {
    await reopened.close();
  }
});
