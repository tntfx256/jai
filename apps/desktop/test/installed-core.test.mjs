import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { startInstalledCore } from "../src/installed-core.ts";
import { schemaVersion } from "@jai/engine/schema";
import { seedOldProfile } from "./fixtures/old-profile.mjs";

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
    admission: { apiVersion: "1.1.0" },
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

test("the installed composition backs up an older database before it updates it", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-installed-backup-")));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await seedOldProfile(profile);
  const options = {
    profile,
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("startup must not contact Marketplace"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.1.0" },
    prepare: async () => assert.fail("no plugin installed"),
    policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable: () => assert.fail("no plugin installed"),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const core = await startInstalledCore(options);
    assert.equal(core.engine.getChat("chat").title, "Fixture");
    assert.equal(core.engine.db.prepare("PRAGMA user_version").get().user_version, schemaVersion);
    await core.close();
  }
  const backups = join(profile, "data", "backups");
  assert.deepEqual(await readdir(backups), ["jai-v12.sqlite"]);
  const copy = new DatabaseSync(join(backups, "jai-v12.sqlite"), { readOnly: true });
  assert.equal(copy.prepare("PRAGMA user_version").get().user_version, 12);
  assert.equal(copy.prepare("SELECT title FROM chats WHERE id='chat'").get().title, "Fixture");
  copy.close();
});

test("a verified plugin with an invalid host contribution stays unavailable and cannot brick profile reopen", async (t) => {
  const { buildPlugin } = await import("@jai/plugin-store/archive");
  const { fixtureFiles, namespace } =
    await import("../../../packages/plugin-store/test/fixtures.mjs");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-unavailable-core-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reports = [];
  const options = {
    profile: join(dir, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline fixture"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.1.0" },
    prepare: async () => {
      throw new Error("invalid Context declaration");
    },
    policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable: (...args) => reports.push(args),
  };
  const files = fixtureFiles();
  files.set(
    `${namespace}/entry.mjs`,
    Buffer.from("export function activate() { return { version:1, hostMethods:[], methods:{} }; }"),
  );
  const file = join(dir, "example.jaiplugin");
  await writeFile(file, await buildPlugin(files, options.admission));
  const host = await startInstalledCore(options);
  try {
    const review = await host.marketplace.prepareLocalSelection("renderer", file, false);
    const installed = await host.marketplace.approve("renderer", review.token);
    assert.equal(installed.lineages[0].status, "unavailable");
    assert.equal(host.engine.contextStatus().system, undefined);
    assert.equal(host.ledger.journal(), null);
    assert.deepEqual(reports, [["example/context", "unavailable"]]);
  } finally {
    await host.close();
  }
  const reopened = await startInstalledCore(options);
  try {
    const item = reopened.marketplace.listInstalled().lineages[0];
    assert.equal(item.status, "unavailable");
    const review = await reopened.marketplace.prepareLifecycle("renderer", {
      kind: "remove",
      target: item.lineage,
    });
    await reopened.marketplace.approve("renderer", review.token);
    assert.deepEqual(reopened.marketplace.listInstalled().lineages, []);
  } finally {
    await reopened.close();
  }
});

test("only a completed Core turn retires the previous installed provider version", async (t) => {
  const { buildPlugin } = await import("@jai/plugin-store/archive");
  const { fixture, fixtureFiles, namespace } =
    await import("../../../packages/plugin-store/test/fixtures.mjs");
  const { buildContextLogger } = await import("../../../plugins/jai/build-context-logger.mjs");
  const { StandardSlots } = await import("@jai/plugin-host/standard-slots");
  const { ManagedFiles } = await import("@jai/plugin-store/managed-files");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-successful-turn-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = generateKeyPairSync("ed25519").publicKey;
  const route = {
    id: "fixture:one",
    provider: "fixture",
    model: "one",
    account: "synthetic",
    efforts: ["low"],
    contextWindow: 65536,
  };
  const text = (value) => typeof value === "string";
  let slots;
  const host = await startInstalledCore({
    unsignedJaiNames: true,
    profile: join(dir, "profile"),
    root,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline fixture"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.1.0" },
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
    prepare: async (engine, supervisor, binding, manifest) =>
      manifest.kinds.includes("context")
        ? slots.prepare(supervisor, binding, manifest)
        : {
            providers: [
              {
                ids: ["fixture"],
                routes: async () => [route],
                run: async (request) => {
                  const scope = engine.currentPluginInvocation();
                  assert.ok(scope?.userTurn);
                  const lease = supervisor.acquire(binding.id, binding);
                  try {
                    return await lease.call(
                      "provider.send",
                      request.messages.findLast((item) => item.role === "user").content,
                      {
                        chatId: scope.chatId,
                        ownerChatId: scope.chatId,
                        turnId: scope.turnId,
                        permissions: new Set(),
                      },
                      { signal: request.signal },
                    );
                  } finally {
                    lease.release();
                  }
                },
              },
            ],
          },
    withdraw() {},
    // The person sent the message: its model request asks nothing.
    askOperationPermission: async ({ operation }) => assert.fail(`asked for ${operation}`),
    authorizeJournal() {},
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  const install = async (file, bytes, reuse) => {
    await writeFile(file, bytes);
    const review = await host.marketplace.prepareLocalSelection("renderer", file, false, reuse);
    await host.marketplace.approve("renderer", review.token);
  };
  const provider = async (version) => {
    const raw = fixture();
    raw.name = "provider";
    raw.version = version;
    Object.assign(raw.extensions[namespace], {
      id: "example/provider",
      version,
      kinds: ["provider"],
      choices: [],
      routes: ["fixture"],
      operations: [
        { id: "provider.send", effect: "reaches-others", default: "ask", overrides: {} },
      ],
      accountPrefix: "fixture",
    });
    const files = fixtureFiles(raw);
    files.set(
      `${namespace}/entry.mjs`,
      Buffer.from(
        `export function activate(){return {version:1,hostMethods:[],methods:{"provider.send":{args:v=>typeof v==="string",result:v=>typeof v==="string",run:v=>${JSON.stringify(version + ": ")}+v}}};}`,
      ),
    );
    return buildPlugin(files, { apiVersion: "1.1.0" });
  };
  try {
    await install(join(dir, "context.jaiplugin"), (await buildContextLogger("context")).bytes);
    await install(join(dir, "provider-1.jaiplugin"), await provider("1.0.0"));
    const prior = host.ledger.read().lineages.find((item) => item.id === "example/provider");
    await install(join(dir, "provider-2.jaiplugin"), await provider("1.1.0"), prior.lineage);
    const retained = host.ledger.read().lineages.find((item) => item.id === "example/provider");
    assert.equal(retained.previous.sha256, prior.current.sha256);
    const managed = new ManagedFiles(join(dir, "profile"));
    assert.equal(await managed.hasVersion(prior.lineage, prior.current.sha256), true);
    await host.transport.routes(); // discovery alone is never a qualifying completed turn
    assert.equal(
      host.ledger.read().lineages.find((item) => item.id === "example/provider").previous.sha256,
      prior.current.sha256,
    );
    const chat = host.engine.createChat();
    assert.equal(
      (await host.engine.send(chat.id, "hello")).messages.at(-1).content,
      "1.1.0: hello",
    );
    await host.runtime.underAdmissionBarrier(async () => {}); // wait for the queued maintenance transaction
    assert.equal(
      host.ledger.read().lineages.find((item) => item.id === "example/provider").previous,
      null,
    );
    assert.equal(await managed.hasVersion(prior.lineage, prior.current.sha256), false);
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

test("the reviewed desktop composition admits a generic Context but does not trust a locally copied provider by name", async (t) => {
  const { startReviewedInstalledCore } = await import("../src/reviewed-installed-core.ts");
  const { buildProvider } = await import("../../../plugins/jai/build-provider.mjs");
  const { buildContextLogger } = await import("../../../plugins/jai/build-context-logger.mjs");
  const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-reviewed-desktop-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const unavailable = [];
  const host = await startReviewedInstalledCore({
    unsignedJaiNames: true,
    profile: join(directory, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.1.0" },
    authorizeJournal() {},
    onUnavailable: (id) => unavailable.push(id),
    secrets: {
      get: async () => assert.fail("no secret access"),
      set: async () => assert.fail("no secret mutation"),
      delete: async () => assert.fail("no secret deletion"),
    },
    models: {
      review: (_binding, version) => {
        assert.equal(version.source, "local-copy");
        return undefined;
      },
      consent: () => ({
        allowed: false,
        backgroundConsent: false,
        billingConsent: false,
        automaticKeyBilling: false,
        incomingEmail: false,
      }),
      settingsAllowed: () => false,
    },
  });
  try {
    for (const artifact of [
      await buildContextLogger("context"),
      await buildProvider("openrouter"),
    ]) {
      const file = join(directory, artifact.inspected.manifest.id.split("/")[1] + ".jaiplugin");
      await writeFile(file, artifact.bytes);
      const review = await host.marketplace.prepareLocalSelection("renderer", file, false);
      await host.marketplace.approve("renderer", review.token);
    }
    assert.equal(host.engine.contextStatus().value, "jai@1");
    assert.equal(host.transport.hasProviders(), false);
    assert.deepEqual(unavailable, ["jai/openrouter"]);
    const refused = host.marketplace.listInstalled().lineages.find((item) => item.failure);
    assert.equal(refused.id, "jai/openrouter");
    assert.equal(refused.failure, "provider-review");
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

test("profile ownership remains held until a stopped turn's delayed finalizer actually completes", async (t) => {
  const { TestContextSlot } =
    await import("../../../packages/engine/test/fixtures/test-context.mjs");
  const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-shutdown-ownership-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = {
    profile: join(directory, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("offline"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.1.0" },
    prepare: async () => assert.fail("no installed packages"),
    policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable() {},
  };
  const host = await startInstalledCore(options);
  let releaseLog, enteredLog, enteredProvider;
  const providerStarted = new Promise((resolve) => {
    enteredProvider = resolve;
  });
  const loggerClosing = new Promise((resolve) => {
    enteredLog = resolve;
  });
  const loggerReleased = new Promise((resolve) => {
    releaseLog = resolve;
  });
  const logger = {
    id: "delayed",
    version: 1,
    open: () => ({
      paths: [],
      write() {},
      async close() {
        enteredLog();
        await loggerReleased;
      },
    }),
  };
  const route = {
    id: "fixture:one",
    provider: "fixture",
    model: "one",
    account: "synthetic",
    efforts: ["low"],
  };
  host.engine.holdPluginAdmission(true);
  host.engine.publishPluginSlots(
    { contextSlots: { "test-context@1": TestContextSlot }, loggerSlots: { "delayed@1": logger } },
    {
      context: "test-context@1",
      router: null,
      memory: null,
      skills: null,
      logger: "delayed@1",
      instructions: null,
    },
  );
  host.transport.replaceProviders([
    {
      ids: ["fixture"],
      routes: async () => [route],
      run: async ({ signal }) => {
        enteredProvider();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    },
  ]);
  host.engine.holdPluginAdmission(false);
  const turn = host.engine.send(host.engine.createChat().id, "wait");
  void turn.catch(() => {});
  await providerStarted;
  const closing = host.close();
  try {
    await loggerClosing;
    assert.equal(host.engine.db.isOpen, true);
    await assert.rejects(startInstalledCore(options), /Close the app using this profile/);
  } finally {
    releaseLog();
    await closing;
    await Promise.allSettled([turn]);
  }
  assert.equal(host.engine.db.isOpen, false);
  const reopened = await startInstalledCore(options);
  await reopened.close();
});
