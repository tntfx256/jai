import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { StandardSlots } from "@jai/plugin-host/standard-slots";
import { approvalDigest, prepareInstallation } from "@jai/plugin-store/planner";
import { buildPlugin, readArchive } from "@jai/plugin-store/archive";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";
import { buildMemory } from "../../../plugins/jai/build-memory.mjs";
import { buildNativeSlot } from "../../../plugins/jai/build-native-slot.mjs";
import {
  fixture,
  fixtureFiles,
  json,
  namespace,
} from "../../../packages/plugin-store/test/fixtures.mjs";
import { startInstalledCore } from "../src/installed-core.ts";

const admission = { apiVersion: "1.0.0" };

/** JAI's own slot code under another author's ID, so only the identity differs. */
async function asThirdParty({ bytes }) {
  const files = new Map(await readArchive(bytes));
  const manifest = JSON.parse(files.get("plugin.json").toString("utf8"));
  const own = manifest.extensions[namespace];
  Object.assign(own, { id: "example/" + manifest.name, publisher: "Example" });
  files.set("plugin.json", json(manifest));
  return buildPlugin(files, admission);
}

test("another author's Context, Router, Logger and Memory plugins are called in a turn, and a Skills plugin installs", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-third-party-slots-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const route = {
    id: "fixture:one",
    provider: "fixture",
    model: "one",
    account: "synthetic",
    efforts: ["low"],
    contextWindow: 65536,
  };
  const text = (value) => typeof value === "string";
  const called = new Map();
  const given = new Map();
  let slots;
  let watched = false;
  const host = await startInstalledCore({
    profile: join(dir, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline fixture"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission,
    policy: (engine, manifestFor) => {
      slots = new StandardSlots(engine);
      return {
        outbound: (binding) =>
          binding.id === "example/provider"
            ? new Map([["provider.send", { args: text, result: text }]])
            : slots.outbound(manifestFor(binding)),
        services: (binding) => slots.services(manifestFor(binding)),
        onStatus() {},
      };
    },
    prepare: async (engine, supervisor, binding, manifest) => {
      if (!watched) {
        watched = true;
        const acquire = supervisor.acquire.bind(supervisor);
        supervisor.acquire = (id, expected) => {
          const lease = acquire(id, expected);
          const call = lease.call.bind(lease);
          lease.call = (...args) => {
            called.set(id, (called.get(id) ?? new Set()).add(args[0]));
            given.set(id, (given.get(id) ?? "") + JSON.stringify(args[1]));
            return call(...args);
          };
          return lease;
        };
      }
      if (!manifest.kinds.includes("provider")) return slots.prepare(supervisor, binding, manifest);
      return {
        providers: [
          {
            ids: ["fixture"],
            routes: async () => [route],
            run: async () => "done",
          },
        ],
      };
    },
    withdraw() {},
    askOperationPermission: async () => true,
    authorizeJournal() {},
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  try {
    const provider = fixture();
    provider.name = "provider";
    Object.assign(provider.extensions[namespace], {
      id: "example/provider",
      kinds: ["provider"],
      choices: [],
      routes: ["fixture"],
      accountPrefix: "fixture",
    });
    const files = fixtureFiles(provider);
    files.set(
      `${namespace}/entry.mjs`,
      Buffer.from("export function activate(){return {version:1,hostMethods:[],methods:{}}}"),
    );
    const artifacts = [
      await buildPlugin(files, admission),
      await asThirdParty(await buildContextLogger("context")),
      await asThirdParty(await buildMemory()),
      await asThirdParty(await buildNativeSlot("router")),
      await asThirdParty(await buildNativeSlot("skills")),
      await asThirdParty(await buildContextLogger("logger")),
    ];
    for (const [index, bytes] of artifacts.entries()) {
      const file = join(dir, index + ".jaiplugin");
      await writeFile(file, bytes);
      const review = await host.marketplace.prepareLocalSelection("renderer", file, false);
      await host.marketplace.approve("renderer", review.token);
    }
    const chat = host.engine.createChat();
    // What a person turns on with "Use". Context is used without it.
    for (const [name, kind, tag] of [
      ["router", "router", "cards@1"],
      ["memory", "memory", "learned@4"],
      ["skills", "skills", "workspace@2"],
      ["logger", "logs", "file@1"],
    ]) {
      const { lineage } = host.ledger.read().lineages.find((item) => item.id === "example/" + name);
      await host.marketplace.changeChoice({ lineage, kind, tag });
    }
    called.clear();
    await host.engine.send(chat.id, "a very particular sentence");
    for (const [name, method] of [
      ["context", "context.prepare"],
      ["router", "router.route"],
      ["logger", "logger.write"],
      ["memory", "memory.lessonBlock"],
    ])
      assert.ok(called.get("example/" + name)?.has(method), `${name} was not asked ${method}`);
    // The install page says that these get the person's messages (GIVEN in marketplace-controls.tsx).
    for (const name of ["context", "router", "logger"])
      assert.match(given.get("example/" + name), /a very particular sentence/, name);
    // Installed versions are read-only on disk, so remove them before the profile is deleted.
    for (const item of host.marketplace.listInstalled().lineages) {
      const review = await host.marketplace.prepareLifecycle("renderer", {
        kind: "remove",
        target: item.lineage,
      });
      await host.marketplace.approve("renderer", review.token);
    }
  } finally {
    await host.close();
  }
});

test("another author's tool plugin is refused at install, and one installed earlier still opens", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-third-party-tool-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = generateKeyPairSync("ed25519").publicKey;
  const options = {
    profile: join(dir, "profile"),
    root,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline fixture"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission,
    prepare: async () => ({}),
    policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable: () => {},
  };
  const bytes = await asThirdParty(await buildNativeTool("files"));
  const file = join(dir, "files.jaiplugin");
  await writeFile(file, bytes);
  const host = await startInstalledCore(options);
  try {
    await assert.rejects(
      host.marketplace.prepareLocalSelection("renderer", file, false),
      /JAI cannot use this plugin: example\/files: it adds a tool/,
    );
    assert.deepEqual(host.ledger.read().lineages, []);
    // What an older JAI would have left behind: the same package, approved without this rule.
    const plan = await prepareInstallation(
      {
        installed: host.ledger.read(),
        trust: host.ledger.trust(),
        settings: await host.runtime.settings(),
        root,
        now: Date.now(),
        admission,
      },
      [{ source: "local-copy", bytes }],
    );
    await host.runtime.apply(plan, approvalDigest(plan));
  } finally {
    await host.close();
  }
  const reopened = await startInstalledCore(options);
  try {
    const [item] = reopened.marketplace.listInstalled().lineages;
    assert.equal(item.id, "example/files");
    const review = await reopened.marketplace.prepareLifecycle("renderer", {
      kind: "remove",
      target: item.lineage,
    });
    await reopened.marketplace.approve("renderer", review.token);
  } finally {
    await reopened.close();
  }
});
