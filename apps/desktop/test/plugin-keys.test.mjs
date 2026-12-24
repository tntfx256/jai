import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { buildPlugin } from "@jai/plugin-store/archive";
import { fixture, fixtureFiles, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { declarationChanges } from "../src/plugin-marketplace.ts";
import { pluginSecretStore } from "../src/plugin-secret-store.ts";
import { startReviewedInstalledCore } from "../src/reviewed-installed-core.ts";

// Another author's Skills and Logger plugins, in the real host with real processes: each keeps a key of its own.
const admission = { apiVersion: "1.1.0" };
const kinds = {
  skills: {
    method: "skills.describe",
    args: { tag: "workspace@2" },
    answer: {},
    tag: "workspace@2",
  },
  logs: {
    method: "logger.usage",
    args: null,
    answer: { bytes: 0, days: 0 },
    tag: "file@1",
  },
};
/** On each call it does what `todo.json` in its own folder says, and writes the answer beside it. */
const entry = ({ method, answer }) => `
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const yes = () => true;
let kept;
async function work({ host }) {
  if (!existsSync("todo.json")) return;
  const [name, args] = JSON.parse(readFileSync("todo.json", "utf8"));
  rmSync("todo.json");
  const call = name === "later" ? kept : host;
  kept = host;
  const result = await call.call(name === "later" ? "secrets.get" : name, args)
    .then((value) => ({ value }), (error) => ({ code: error.code }));
  writeFileSync("process.json", String(process.pid));
  writeFileSync("done.json", JSON.stringify(result));
}
export const activate = () => ({
  version: 1,
  hostMethods: ["settings.get", "secrets.get", "secrets.set", "secrets.delete", "storage.get"],
  methods: {
    ${JSON.stringify(method)}: { args: yes, result: yes, run: async (_, context) => {
      await work(context);
      return ${JSON.stringify(answer)};
    } },
  },
});`;
async function plugin(kind, version = "1.0.0", settings = []) {
  const manifest = fixture();
  Object.assign(manifest, { name: kind, version });
  Object.assign(manifest.extensions[namespace], {
    id: `example/${kind}`,
    version,
    kinds: [kind],
    choices: [{ kind, tag: kinds[kind].tag }],
    operations: [],
    settings,
  });
  const files = fixtureFiles(manifest);
  files.set(`${namespace}/entry.mjs`, Buffer.from(entry(kinds[kind])));
  return buildPlugin(files, admission);
}

async function setup(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-plugin-keys-")));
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
  t.after(async () => {
    for (const { lineage } of host.marketplace.listInstalled().lineages)
      await approve(host.marketplace.prepareLifecycle("test", { kind: "remove", target: lineage }));
    await host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const approve = async (review) => host.marketplace.approve("test", (await review).token);
  const open = async (oldKeys) => {
    await host?.close();
    host = await startReviewedInstalledCore({
      profile,
      root,
      marketplaceOrigin: new URL("https://fixture.example"),
      fetch: async () => assert.fail("No network"),
      launcher: nodeLauncher(
        fileURLToPath(
          new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
        ),
      ),
      admission,
      authorizeJournal() {},
      askOperationPermission: async () => assert.fail("a plugin's own key needs no question"),
      onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
      secrets: pluginSecretStore(profile, safeStorage),
      oldKeys,
      models: {
        review: () => undefined,
        consent: () => assert.fail("no model"),
        settingsAllowed: () => false,
      },
    });
    return host;
  };
  const lineage = (kind) =>
    host.ledger.read().lineages.find((item) => item.current && item.id === `example/${kind}`)
      ?.lineage;
  return {
    profile,
    open,
    approve,
    lineage,
    keyFiles: () => readdir(join(profile, "plugin-secrets")),
    host: () => host,
    async install(bytes, reuse) {
      const file = join(directory, "plugin.jaiplugin");
      await writeFile(file, bytes);
      await approve(host.marketplace.prepareLocalSelection("test", file, false, reuse));
    },
    /** The process that answered last. */
    starts: (kind) =>
      readFileSync(join(profile, "plugins-data", lineage(kind), "process.json"), "utf8"),
    /** Has JAI call the plugin, which makes one call of its own. */
    async ask(kind, ...todo) {
      const folder = join(profile, "plugins-data", lineage(kind));
      await writeFile(join(folder, "todo.json"), JSON.stringify(todo));
      const { method, args } = kinds[kind];
      const lease = host.runtime.supervisor.acquire(`example/${kind}`);
      try {
        await lease.call(method, args, {
          chatId: "chat",
          ownerChatId: "chat",
          turnId: "turn",
          permissions: new Set(),
        });
      } finally {
        lease.release();
      }
      return JSON.parse(await readFile(join(folder, "done.json"), "utf8"));
    },
  };
}

test("a Skills and a Logger plugin each keep a key that only they can read, through a restart and an update", async (t) => {
  const jai = await setup(t);
  await jai.open();
  for (const kind of ["skills", "logs"]) await jai.install(await plugin(kind));
  const key = { key: "token" };
  assert.deepEqual(await jai.ask("skills", "secrets.set", { ...key, value: "skills-canary" }), {
    value: null,
  });
  assert.deepEqual(await jai.ask("skills", "secrets.get", key), { value: "skills-canary" });
  // The same name in another plugin is another key.
  assert.deepEqual(await jai.ask("logs", "secrets.get", key), { value: null });
  await jai.ask("logs", "secrets.set", { ...key, value: "logs-canary" });
  // Only while JAI calls the plugin: a call kept from an earlier one is refused.
  assert.deepEqual(await jai.ask("skills", "later", key), { code: "CANCELLED" });
  assert.deepEqual(await jai.ask("skills", "storage.get", key), { code: "PERMISSION_DENIED" });

  await jai.open();
  assert.deepEqual(await jai.ask("skills", "secrets.get", key), { value: "skills-canary" });
  await jai.install(await plugin("skills", "1.1.0"), jai.lineage("skills"));
  assert.deepEqual(await jai.ask("skills", "secrets.get", key), { value: "skills-canary" });
  // What the person types in the form is the key the plugin reads.
  const binding = jai.host().runtime.bindingFor(jai.lineage("skills"));
  assert.equal(await jai.host().key(binding, "token", () => {}), "skills-canary");

  assert.equal((await jai.keyFiles()).length, 2);
  const target = jai.lineage("skills");
  const { marketplace } = jai.host();
  await jai.approve(marketplace.prepareLifecycle("test", { kind: "remove", target }));
  assert.equal((await jai.keyFiles()).length, 2);
  await jai.approve(marketplace.prepareLifecycle("test", { kind: "delete-data", target }));
  assert.equal((await jai.keyFiles()).length, 1);
  assert.deepEqual(await jai.ask("logs", "secrets.get", key), { value: "logs-canary" });
  // Installed again, it starts without the old key.
  await jai.install(await plugin("skills"));
  assert.deepEqual(await jai.ask("skills", "secrets.get", key), { value: null });
});

test("a key an older JAI kept elsewhere is the plugin's after a start", async (t) => {
  const jai = await setup(t);
  await jai.open();
  await jai.install(await plugin("skills"));
  const from = `jai.plugin.${"0".repeat(64)}`;
  await writeFile(join(jai.profile, "plugin-secrets", from), "yek-dlo", { mode: 0o600 });
  await jai.open((owner) => [{ owner, name: "token", from }]);
  assert.deepEqual(await jai.ask("skills", "secrets.get", { key: "token" }), { value: "old-key" });
  assert.deepEqual(
    (await jai.keyFiles()).filter((name) => name === from),
    [],
  );
});

test("the form's values reach the plugin on its next call, and stay through a restart and an update", async (t) => {
  const jai = await setup(t);
  await jai.open();
  const settings = [
    { id: "token", type: "secret", packSettable: false, needed: true },
    { id: "team", type: "string", packSettable: false, needed: true },
    {
      id: "region",
      type: "string",
      packSettable: false,
      choices: ["eu", "us"].map((value) => ({ value, label: value.toUpperCase() })),
      default: "eu",
    },
    { id: "loud", type: "boolean", packSettable: false },
    { id: "limit", type: "number", packSettable: false },
  ];
  for (const kind of ["skills", "logs"]) await jai.install(await plugin(kind, "1.0.0", settings));
  const host = () => jai.host();
  const needs = async () =>
    Object.fromEntries(
      (await host().marketplace.listInstalledForReview()).lineages.map(({ id, needs }) => [
        id.split("/")[1],
        needs,
      ]),
    );
  const set = (id, value) => host().setPluginSetting(jai.lineage("skills"), id, value);
  const empty = { team: null, region: "eu", loud: false, limit: null };
  assert.deepEqual(await jai.ask("skills", "settings.get", null), { value: empty });
  assert.deepEqual(await needs(), { skills: "key", logs: "key" });
  const process = jai.starts("skills");
  await set("token", "form-canary");
  assert.deepEqual(await needs(), { skills: "setting", logs: "key" });
  // Two at once: neither may push the other out.
  await Promise.all([set("team", "blue"), set("region", "us")]);
  await set("loud", true);
  await set("limit", 2.5);
  assert.deepEqual(await needs(), { skills: null, logs: "key" });
  const saved = { team: "blue", region: "us", loud: true, limit: 2.5 };
  assert.deepEqual(await jai.ask("skills", "settings.get", null), { value: saved });
  assert.deepEqual(await jai.ask("skills", "secrets.get", { key: "token" }), {
    value: "form-canary",
  });
  assert.equal(jai.starts("skills"), process, "a changed setting must not restart the plugin");
  // The other plugin has the same names, and nothing in them. The form never gets a key back.
  assert.deepEqual(await jai.ask("logs", "settings.get", null), { value: empty });
  assert.deepEqual(await host().marketplace.pluginSettings(jai.lineage("skills")), {
    values: saved,
    keys: { token: "saved" },
  });
  for (const [id, value] of [
    ["region", "asia"],
    ["limit", "2"],
    ["loud", "yes"],
    ["token", 5],
    ["unknown", "x"],
  ])
    await assert.rejects(set(id, value), undefined, id);

  // A key that can't be read, as after a Keychain reset, leaves the rest of the form and can be removed.
  const [file] = await jai.keyFiles();
  const path = join(jai.profile, "plugin-secrets", file);
  const good = await readFile(path);
  await writeFile(path, "?".repeat(300_000));
  assert.deepEqual(await host().marketplace.pluginSettings(jai.lineage("skills")), {
    values: saved,
    keys: { token: "unreadable" },
  });
  assert.deepEqual(await needs(), { skills: null, logs: "key" });
  await writeFile(path, good);

  await jai.open();
  assert.deepEqual(await jai.ask("skills", "settings.get", null), { value: saved });
  // The new version no longer has the chosen region, so its default counts again.
  const [token, team, region, loud, limit] = settings;
  const next = [token, team, { ...region, choices: [region.choices[0]] }, loud, limit];
  await jai.install(await plugin("skills", "1.1.0", next), jai.lineage("skills"));
  assert.deepEqual(await jai.ask("skills", "settings.get", null), {
    value: { ...saved, region: "eu" },
  });
  assert.deepEqual(await needs(), { skills: null, logs: "key" });
  await set("team", "");
  await set("token", null);
  assert.deepEqual(await needs(), { skills: "key", logs: "key" });
  assert.deepEqual((await jai.ask("skills", "settings.get", null)).value.team, null);
});

test("an update's review shows a new default, new help and a new ID, and calls only a new setting more access", () => {
  const share = {
    id: "share",
    type: "boolean",
    packSettable: false,
    title: "Share usage",
    help: "Off keeps everything on this Mac.",
    default: false,
  };
  const manifest = (...settings) => ({
    ...fixture().extensions[namespace],
    settings,
  });
  const changes = (next) => declarationChanges(manifest(share), manifest(...next));
  assert.deepEqual(changes([share]), []);
  const [turned] = changes([{ ...share, default: true, help: "Sends your chats." }]);
  assert.match(turned.before, /default false.*Off keeps everything/);
  assert.match(turned.after, /default true.*Sends your chats/);
  assert.equal(turned.widened, false);
  assert.match(changes([{ ...share, id: "share2" }])[0].after, /\[share2\]/);
  assert.equal(changes([{ ...share, type: "secret", default: undefined }])[0].widened, true);
  assert.equal(changes([{ ...share, packSettable: true }])[0].widened, true);
  assert.equal(changes([share, { ...share, id: "token", type: "secret" }])[0].widened, true);
});
