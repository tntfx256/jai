import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { pluginSecretStore } from "../../src/plugin-secret-store.ts";
import { startReviewedInstalledCore } from "../../src/reviewed-installed-core.ts";

export const admission = { apiVersion: "1.1.0" };

/** The desktop's own host for installed plugins, with real plugin processes, over a temporary profile. */
export async function reviewedHost(t, extra = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-reviewed-host-")));
  const profile = join(directory, "profile");
  const root = generateKeyPairSync("ed25519").publicKey;
  // Turned around, so a key in the clear on disk would be found.
  const turn = (text) => [...text].reverse().join("");
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(turn(text)),
    decryptStringAsync: async (bytes) => ({ result: turn(bytes.toString()) }),
  };
  let host;
  const approve = async (review) => host.marketplace.approve("test", (await review).token);
  t.after(async () => {
    for (const { lineage } of host.marketplace.listInstalled().lineages)
      await approve(host.marketplace.prepareLifecycle("test", { kind: "remove", target: lineage }));
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    profile,
    approve,
    host: () => host,
    /** Starts JAI, or starts it again on the same profile. */
    async open(options = {}) {
      await host?.close();
      host = await startReviewedInstalledCore({
        profile,
        root,
        marketplaceOrigin: new URL("https://fixture.example"),
        fetch: async () => assert.fail("No network"),
        launcher: nodeLauncher(
          fileURLToPath(
            new URL("../../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
          ),
        ),
        admission,
        authorizeJournal() {},
        askOperationPermission: async () => assert.fail("a plugin's own data needs no question"),
        onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
        secrets: pluginSecretStore(profile, safeStorage),
        models: {
          review: () => undefined,
          consent: () => assert.fail("no model"),
          settingsAllowed: () => false,
        },
        ...extra,
        ...options,
      });
      return host;
    },
    lineage: (id) =>
      host.ledger.read().lineages.find((item) => item.current && item.id === id)?.lineage,
    keyFiles: () => readdir(join(profile, "plugin-secrets")),
    async install(bytes, reuse) {
      const file = join(directory, "plugin.jaiplugin");
      await writeFile(file, bytes);
      await approve(host.marketplace.prepareLocalSelection("test", file, false, reuse));
    },
  };
}
