import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ChatEngine } from "@jai/engine";
import { createTransport } from "@jai/engine/provider-transport";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";
import { buildPlugin } from "@jai/plugin-store/archive";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { initializeTrust } from "@jai/plugin-store/trust";
import {
  approvalDigest,
  prepareInstallation,
  prepareDesiredState,
} from "@jai/plugin-store/planner";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { fixture, fixtureFiles, namespace, options } from "../../plugin-store/test/fixtures.mjs";
import { ContextHostServices, contextMethods, contextProxy } from "../src/context-proxy.ts";
import { CorePluginRegistry } from "../src/core-registry.ts";
import { InstalledRuntime } from "../src/installed-runtime.ts";
import { InstallSettings } from "../src/install-settings.ts";
import { nodeLauncher } from "../src/node-launcher.ts";

const host = { chatId: "host", ownerChatId: "host", turnId: "host", permissions: new Set() };
const route = {
  id: "fixture:one",
  provider: "fixture",
  model: "one",
  account: "synthetic",
  efforts: ["low"],
  contextWindow: 65536,
};

test("a fresh neutral Core becomes usable through installed processes and returns to setup when Models is disabled", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-verified-core-")));
  const { publicKey } = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(profile, initializeTrust(publicKey));
  const transport = createTransport();
  const engine = new ChatEngine({
    dbPath: join(profile, "core.sqlite"),
    transport,
    pluginInvocationStorage: new AsyncLocalStorage(),
  });
  const settings = new InstallSettings(engine.db);
  const services = new ContextHostServices();
  const text = (value) => typeof value === "string";
  const authorityFor = (id) => {
    const scope = engine.currentPluginInvocation();
    assert.equal(scope?.chatId, id, "context receives an actual Core turn");
    return {
      authority: {
        chatId: id,
        ownerChatId: id,
        turnId: scope.turnId,
        permissions: new Set([
          "context.modelCall",
          "context.retrieve",
          "context.loadToolCalls",
          "context.loadAttachmentText",
        ]),
      },
      signal: scope.signal,
    };
  };
  const providerScopes = [];
  let runtime;
  const registry = new CorePluginRegistry(engine, transport, async (binding, manifest) => {
    if (manifest.kinds.includes("context")) {
      const slots = {};
      for (const choice of manifest.choices)
        slots[choice.tag] = await contextProxy({
          supervisor: runtime.supervisor,
          binding,
          tag: choice.tag,
          services,
          hostAuthority: host,
          authorityFor,
        });
      return { slots: { context: slots } };
    }
    return {
      providers: [
        {
          ids: ["fixture"],
          routes: async () => [route],
          run: async (request) => {
            const scope = engine.currentPluginInvocation();
            assert.ok(scope?.userTurn);
            providerScopes.push(scope);
            const lease = runtime.supervisor.acquire(binding.id, binding);
            try {
              return await lease.call(
                "provider.reply",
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
    };
  });
  runtime = new InstalledRuntime({
    ledger,
    settings,
    launcher: nodeLauncher(fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url))),
    admission: options,
    policy: {
      outbound: (binding) =>
        binding.id === "jai/context"
          ? contextMethods
          : new Map([["provider.reply", { args: text, result: text }]]),
      services: (binding) => (binding.id === "jai/context" ? services.services() : new Map()),
      onStatus() {},
    },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: (held) => engine.holdPluginAdmission(held),
    publish: (state, values, ready) => registry.publish(state, values, ready),
    withdraw() {},
    authorizeJournal() {},
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  t.after(async () => {
    await engine.shutdown();
    const managed = new ManagedFiles(profile);
    for (const lineage of ledger.read().lineages)
      for (const version of [lineage.current, lineage.previous])
        if (version) await managed.removeVersion(lineage.lineage, version.sha256);
    await runtime.close();
    engine.close();
    await rm(profile, { recursive: true, force: true });
  });
  await runtime.initialize();
  const chat = engine.createChat();
  engine.saveDraft(chat.id, "hello");
  await assert.rejects(engine.send(chat.id, "hello"), { code: "MODEL_PLUGIN_REQUIRED" });
  const manifest = fixture();
  manifest.name = "provider";
  Object.assign(manifest.extensions[namespace], {
    id: "example/provider",
    kinds: ["provider"],
    choices: [],
    routes: ["fixture"],
    accountPrefix: "fixture",
  });
  const files = fixtureFiles(manifest);
  files.set(
    `${namespace}/entry.mjs`,
    Buffer.from(
      'export function activate() { return {version:1,hostMethods:[],methods:{"provider.reply":{args:v=>typeof v==="string",result:v=>typeof v==="string",run:v=>"Native fixture: "+v}}}; }',
    ),
  );
  const provider = await buildPlugin(files, options);
  const context = await buildContextLogger("context", options);
  const snapshot = () => ({
    installed: ledger.read(),
    trust: ledger.trust(),
    settings: settings.snapshot(),
    root: publicKey,
    now: Date.now(),
    admission: options,
  });
  const plan = await prepareInstallation(snapshot(), [
    { source: "local-copy", bytes: provider },
    { source: "local-copy", bytes: context.bytes },
  ]);
  await runtime.apply(plan, approvalDigest(plan));
  assert.equal(engine.contextStatus().value, "jai@1");
  const other = engine.createChat();
  const [result, second] = await Promise.all([
    engine.send(chat.id, "hello"),
    engine.send(other.id, "second"),
  ]);
  assert.equal(result.messages.at(-1).content, "Native fixture: hello");
  assert.equal(second.messages.at(-1).content, "Native fixture: second");
  assert.deepEqual(
    new Set(providerScopes.map((scope) => scope.chatId)),
    new Set([chat.id, other.id]),
  );
  assert.equal(new Set(providerScopes.map((scope) => scope.turnId)).size, 2);
  assert.equal(engine.currentPluginInvocation(), undefined);
  const providerId = ledger
    .read()
    .lineages.find((lineage) => lineage.id === "example/provider").lineage;
  const off = prepareDesiredState(snapshot(), providerId, "off");
  await runtime.apply(off, approvalDigest(off));
  await assert.rejects(engine.send(chat.id, "again"), { code: "MODEL_PLUGIN_REQUIRED" });
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "Native fixture: hello");
});
