import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { signedMarketplaceCatalog } from "../test/fixtures/signed-marketplace-catalog.mjs";
import { readArchive } from "@jai/plugin-store/archive";
import { artifactInventory } from "./artifact-inventory.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = process.argv[2];
if (!output || !isAbsolute(output) || !process.env.JAI_SIGN_IDENTITY)
  throw new Error("Supply an absolute new evidence folder and a local JAI_SIGN_IDENTITY");
await mkdir(output, { mode: 0o700 });
const temporary = await realpath(await mkdtemp(join(tmpdir(), "jai-signed-marketplace-")));
const profile = join(temporary, "profile"),
  input = join(profile, "fixture-input");
await mkdir(input, { recursive: true, mode: 0o700 });
const forkId = `com.jai.fork.acceptance.f${randomBytes(6).toString("hex")}`;
const app = join(root, "release", `JAI Fork (${forkId}).app`);
let now = Date.now(),
  fixture,
  current;
const report = { forkId, checks: [] };
let control = { now, allow: ["provider.send", "secrets.set", "secrets.delete", "planner.read"] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (name, detail) => {
  report.checks.push({ name, ...(detail ? { detail } : {}) });
  console.log(name);
};
async function setControl(changes = {}) {
  control = { ...control, ...changes };
  const path = join(profile, "fixture-control.json");
  await writeFile(path + ".new", JSON.stringify(control), { mode: 0o600 });
  await rename(path + ".new", path);
}
async function until(fn, process, ms = 30_000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    if (process && (process.exitCode !== null || process.signalCode !== null))
      throw Error(`Fixture process exited: ${process.exitCode ?? process.signalCode}`);
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await wait(100);
  }
  throw Error(`Timed out: ${last?.message ?? "condition did not become true"}`);
}
async function launch({ trusted = true, link } = {}) {
  await rm(join(profile, "DevToolsActivePort"), { force: true });
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  if (trusted) env.NODE_EXTRA_CA_CERTS = fixture.cert;
  const child = spawn(
    join(app, "Contents/MacOS/Electron"),
    [
      "--jai-hidden-test",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      ...(link ? [link] : []),
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "",
    socket,
    next = 0;
  const pending = new Map();
  const append = (chunk) => {
    log = (log + chunk).slice(-50_000);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  const exit = new Promise((resolve) => child.once("exit", resolve));
  const handle = {
    child,
    exit,
    log: () => log,
    async stop() {
      socket?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([exit, wait(3000)]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exit;
        }
      }
    },
  };
  current = handle;
  const port = await until(
    async () =>
      Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]),
    child,
  );
  const target = await until(async () => {
    const list = await (
      await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
    ).json();
    return list.find((item) => item.type === "page" && item.url.endsWith("/renderer.html"));
  }, child);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    pending.get(msg.id)?.resolve(msg);
  };
  socket.onclose = () => {
    for (const item of pending.values()) item.reject(Error("Fixture renderer closed"));
  };
  handle.cdp = async (method, params = {}) => {
    const id = ++next;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`CDP timeout: ${method}`));
        }, 30_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            if (msg.error) reject(Error(msg.error.message));
            else resolve(msg.result);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    } finally {
      pending.delete(id);
    }
  };
  handle.evaluate = async (expression) => {
    const result = await handle.cdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await until(() => handle.evaluate("window.jai?.marketplace.readiness()"), child);
  return handle;
}
const evaluate = (expression) => current.evaluate(expression);
const api = (method, value) =>
  evaluate(`window.jai.marketplace.${method}(${value === undefined ? "" : JSON.stringify(value)})`);
const list = () => api("list");
const readiness = () => api("readiness");
async function refresh() {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await api("refresh", true);
    } catch (error) {
      if (!String(error).includes("Marketplace refresh already running") || Date.now() >= deadline)
        throw error;
      await wait(100);
    }
  }
}
const installed = async (id) => (await list()).lineages.find((item) => item.id === id);
const pack = async (id) => (await list()).packs.find((item) => item.pack.id === id);
const entry = (id) => fixture.initial.find((item) => item.id === id);
const pin = ({ kind, id, version, sha256 }) => ({ kind, id, version, sha256 });
const approve = (review) => api("approve", review.token);
const prepare = (entry) => api("prepare", pin(entry));
const lifecycle = (kind, target) => api("lifecycle", { kind, target });
const apply = async (kind, target) => approve(await lifecycle(kind, target));
const body = () => evaluate("document.body.innerText");
async function button(label, { top = false, row } = {}) {
  const expression = `(()=>{let scope=${top ? "[...document.querySelectorAll('[data-slot=dialog-content]')].filter(el=>el.getClientRects().length).at(-1)" : "document"};${row ? `scope=[...scope?.querySelectorAll('div.text-sm.font-medium')??[]].find(el=>el.textContent.trim()===${JSON.stringify(row)})?.parentElement?.parentElement;` : ""}const target=[...scope?.querySelectorAll('button')??[]].find(b=>b.textContent.trim()===${JSON.stringify(label)}&&!b.disabled&&b.getClientRects().length);if(!target)return false;target.click();return true;})()`;
  try {
    await until(() => evaluate(expression), current.child, 15_000);
  } catch {
    throw Error(
      `Missing enabled button ${label}${row ? ` in ${row}` : ""}: ${(await body()).slice(-2500)}`,
    );
  }
}
async function screenshot(name) {
  const result = await current.cdp("Page.captureScreenshot", { format: "png" });
  await writeFile(join(output, name + ".png"), Buffer.from(result.data, "base64"), { mode: 0o600 });
}
async function waitBody(text) {
  await until(async () => (await body()).includes(text), current.child);
}
async function turn(chat, route, reply, tool) {
  fixture.turn(reply, tool);
  const before = fixture.requests();
  await evaluate(
    `window.jai.send(${JSON.stringify(chat)},${JSON.stringify(`Fixture request for ${reply}`)},${JSON.stringify(route)})`,
  );
  await until(
    async () =>
      (await evaluate(`window.jai.getChat(${JSON.stringify(chat)})`)).messages?.some(
        (message) => message.content === reply && message.role !== "user",
      ),
    current.child,
  );
  assert.ok(fixture.requests() > before, "fake upstream received actual model request");
}
async function removeTree(folder) {
  try {
    await chmod(folder, 0o700);
    for (const item of await readdir(folder, { withFileTypes: true }))
      if (item.isDirectory()) await removeTree(join(folder, item.name));
  } catch {}
}
try {
  fixture = await signedMarketplaceCatalog(temporary, now);
  await setControl();
  report.rootFingerprint = fixture.rootId;
  // The trust root is pinned before the normal production entry is built and signed.
  const env = {
    ...process.env,
    JAI_MARKETPLACE_CONFIG: fixture.config,
    JAI_SIGNED_FIXTURE: "1",
    JAI_FORK_ID: forkId,
    JAI_OFFICIAL_PACKAGE: "0",
    JAI_UNSIGNED_PACKAGE: "0",
    JAI_VERIFY_ARTIFACT_LICENSES: "1",
  };
  execFileSync("pnpm", ["--filter", "@jai/desktop", "build"], {
    cwd: root,
    env,
    stdio: "inherit",
    timeout: 300_000,
  });
  execFileSync(process.execPath, ["apps/desktop/scripts/package-mac.mjs"], {
    cwd: root,
    env,
    stdio: "inherit",
    timeout: 300_000,
  });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  const signature = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", app], {
    encoding: "utf8",
  });
  assert.equal(signature.status, 0);
  assert.match(signature.stderr, /Authority=Apple Development:/);
  report.developmentSigned = true;
  // Do not weaken TLS to make the loopback catalog work. First try without the fixture CA.
  await launch({ trusted: false });
  await assert.rejects(refresh, /fetch failed/);
  assert.equal((await list()).lineages.length, 0);
  await current.stop();
  record("Signed normal entry rejects untrusted HTTPS certificate");
  fixture.wrongRoot(true);
  await launch();
  await assert.rejects(refresh, /signature|root/i);
  assert.deepEqual((await list()).lineages, []);
  await current.stop();
  fixture.wrongRoot(false);
  record("Trusted HTTPS still refuses catalogue signed by an untrusted root");
  await launch({ link: "jai://install/jai/unknown-fixture" });
  await refresh();
  assert.equal(await api("intent"), null);
  assert.deepEqual((await list()).lineages, []);
  await current.stop();
  record("Unknown cold install link never installs a package");
  await launch({ link: "jai://install/jai/openrouter" });
  assert.equal((await readiness()).requiredReady, false);
  assert.equal((await list()).lineages.length, 0);
  const chat = (await evaluate('window.jai.createChat("Synthetic signed fixture")')).id;
  await assert.rejects(
    evaluate(`window.jai.send(${JSON.stringify(chat)},"Blocked before setup","automatic")`),
    /Models plugin/,
  );
  const loaded = await refresh();
  assert.equal(loaded.indexError, null);
  assert.equal(loaded.catalog.length, fixture.initial.length);
  await waitBody("Opened from Marketplace");
  await screenshot("01-empty-setup");
  await button("Review");
  await waitBody("Runs with your access");
  assert.equal((await list()).lineages.length, 0);
  await screenshot("02-provider-install-review");
  await button("Install", { top: true });
  await until(() => installed("jai/openrouter"), current.child);
  assert.equal((await readiness()).modelsConnected, false);
  await button("Installed", { top: true });
  await waitBody("Connect");
  await button("Connect", { row: "OpenRouter" });
  await waitBody("Connect OpenRouter");
  await until(
    () => evaluate("Boolean(document.querySelector('input[aria-label=\"OpenRouter API key\"]'))"),
    current.child,
  );
  await evaluate(
    `(()=>{const field=document.querySelector('input[aria-label="OpenRouter API key"]');if(!field)throw Error('key field missing');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(fixture.fixtureKey)});field.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  );
  await button("Connect", { top: true });
  await until(async () => (await readiness()).modelsConnected, current.child);
  await waitBody("Manage OpenRouter");
  await button("Close", { top: true });
  await assert.rejects(
    evaluate(`window.jai.send(${JSON.stringify(chat)},"Blocked without context","automatic")`),
    /Context plugin/,
  );
  record("Actual signed provider setup starts disconnected and stores a synthetic key");
  await button("Marketplace", { top: true });
  await waitBody("Starter Pack");
  await button("Review Pack", { row: "Starter Pack" });
  await waitBody("Changes to your setup");
  await screenshot("03-starter-review");
  await button("Install", { top: true });
  await until(async () => (await pack("jai/starter-pack"))?.status === "installed", current.child);
  assert.equal((await pack("jai/starter-pack")).pack.members.length, 7);
  await until(async () => (await readiness()).requiredReady, current.child);
  const routes = await evaluate("window.jai.routes()");
  const route = routes.find((item) => item.provider === "openrouter");
  assert.ok(route);
  await turn(chat, "automatic", "Starter sole model reply");
  await button("Review Pack", { row: "Pro Pack" });
  await waitBody("Changes to your setup");
  await screenshot("04-pro-review");
  await button("Install", { top: true });
  await until(async () => (await pack("jai/pro-pack"))?.status === "installed", current.child);
  assert.equal((await pack("jai/pro-pack")).pack.members.length, 12);
  await until(async () => {
    const state = await list();
    return state.lineages.length === 13 && state.lineages.every((item) => item.status === "ready");
  }, current.child);
  await screenshot("05-ready-to-chat");
  await button("Close", { top: true });
  record(
    "Starter and Pro installed via the real Plugins dialog and all required capabilities reported ready",
  );
  await turn(chat, route.id, "synthetic streaming reply");
  await turn(chat, "automatic", "Pro automatic Router reply");
  await current.stop();
  await launch();
  await until(async () => (await readiness()).requiredReady, current.child);
  const persisted = await evaluate(`window.jai.getChat(${JSON.stringify(chat)})`);
  assert.ok(
    persisted.messages.some(
      (message) => message.content === "Starter sole model reply" && message.status === "complete",
    ),
  );
  assert.ok(
    persisted.messages.some(
      (message) =>
        message.content === "Pro automatic Router reply" && message.status === "complete",
    ),
  );
  assert.equal((await installed("jai/router")).status, "ready");
  assert.ok((await evaluate("window.jai.routes()")).some((model) => model.id === route.id));
  record(
    "Starter sole-model Automatic, Pro Router Automatic and persisted completed transcript and connection across restart",
  );
  const work = join(profile, "data", "workspaces", chat);
  await mkdir(work, { recursive: true, mode: 0o700 });
  const sample = join(work, "fixture.txt");
  await writeFile(sample, "before");
  const edit = (oldText, newText) => ({
    name: "edit_file",
    args: { path: sample, old_text: oldText, new_text: newText },
  });
  await turn(chat, route.id, "denied file reply", edit("before", "denied"));
  assert.equal(await readFile(sample, "utf8"), "before");
  await setControl({ allow: [...control.allow, "native.fileAuthorize"] });
  await turn(chat, route.id, "allowed file reply", edit("before", "allowed"));
  assert.equal(await readFile(sample, "utf8"), "allowed");
  assert.ok((await list()).activity.some((item) => item.action.includes("native.fileAuthorize")));
  record(
    "Streaming provider turn and Pro Files permission denial/approval exercised through the signed runtime",
  );
  // Refresh publishes an eligible newer version but its badge is delayed for 12 hours.
  const versions = [...fixture.initial, fixture.filesV2, fixture.packV2];
  fixture.publish(now, versions);
  await refresh();
  let update = (await list()).updates.find((item) => item.entry.sha256 === fixture.filesV2.sha256);
  assert.ok(update);
  assert.equal(update.badge, false);
  now += 12 * 3600000 - 1;
  await setControl({ now });
  await refresh();
  assert.equal(
    (await list()).updates.find((item) => item.entry.sha256 === fixture.filesV2.sha256).badge,
    false,
  );
  now++;
  await setControl({ now });
  await refresh();
  assert.equal(
    (await list()).updates.find((item) => item.entry.sha256 === fixture.filesV2.sha256).badge,
    true,
  );
  const widened = await prepare(fixture.filesV2);
  assert.ok(
    widened.plugins.some(
      (item) => item.approvalReset && item.declarationChanges.some((change) => change.widened),
    ),
  );
  await approve(widened);
  assert.equal((await installed("jai/files")).version, "2.0.0");
  assert.equal((await list()).rollbackAvailable, true);
  await apply("rollback");
  assert.equal((await installed("jai/files")).version, "1.0.0");
  await approve(await prepare(fixture.filesV2));
  const beforeRetirement = (await list()).revision;
  await turn(chat, route.id, "new files used", edit("allowed", "updated"));
  assert.equal(await readFile(sample, "utf8"), "updated");
  await until(async () => {
    const state = await list();
    return state.revision > beforeRetirement && !state.rollbackAvailable && !state.rollbackReason;
  }, current.child);
  await approve(await prepare(fixture.packV2));
  assert.equal((await pack("jai/pro-pack")).pack.version, "2.0.0");
  record(
    "Exact pinned update, 12-hour badge, widening/reset, rollback, successful-use retirement and signed pack rotation",
  );
  // Withdraw a real active provider while its synthetic upstream is still streaming.
  const providerEntry = entry("jai/openrouter");
  const providerWithdrawn = {
    target: {
      kind: "version",
      id: providerEntry.id,
      version: providerEntry.version,
      sha256: providerEntry.sha256,
    },
    action: "revoke",
    reason: "Synthetic active provider withdrawal",
  };
  fixture.holdTurn();
  const beforeWithdrawal = fixture.requests();
  const inFlight = evaluate(
    `window.jai.send(${JSON.stringify(chat)},"Revoke in flight",${JSON.stringify(route.id)})`,
  ).then(
    () => null,
    (error) => error,
  );
  await until(() => fixture.requests() > beforeWithdrawal, current.child);
  fixture.publish(now, versions, [providerWithdrawn]);
  await refresh();
  assert.equal((await installed("jai/openrouter")).status, "revoked");
  await until(async () => {
    const messages = (await evaluate(`window.jai.getChat(${JSON.stringify(chat)})`)).messages;
    const last = messages.filter((message) => message.role === "assistant").at(-1);
    return last?.status === "error" || last?.status === "stopped";
  }, current.child);
  await inFlight;
  fixture.publish(now, versions, [
    { ...providerWithdrawn, action: "restore", reason: "Synthetic restoration" },
  ]);
  await refresh();
  const restored = await installed("jai/openrouter");
  assert.ok(restored.reapprovalRequired);
  await apply("reapprove", restored.lineage);
  await until(async () => (await readiness()).modelsConnected, current.child);
  record(
    "Actual in-flight streaming provider withdrawal aborts the turn and requires explicit reapproval",
  );
  // A restored revision remains inactive without fresh consent.
  const revoked = {
    target: {
      kind: "version",
      id: fixture.filesV2.id,
      version: fixture.filesV2.version,
      sha256: fixture.filesV2.sha256,
    },
    action: "revoke",
    reason: "Synthetic withdrawal",
  };
  fixture.publish(now, versions, [revoked]);
  await refresh();
  assert.equal((await installed("jai/files")).status, "revoked");
  fixture.publish(now, versions, [
    { ...revoked, action: "restore", reason: "Synthetic restoration" },
  ]);
  await refresh();
  const filePlugin = await installed("jai/files");
  assert.ok(filePlugin.reapprovalRequired);
  await apply("reapprove", filePlugin.lineage);
  record("Withdrawal and explicit same-hash reapproval");
  // A direct re-selection and the other pack both preserve the shared member across removal.
  const chosenContext = await installed("jai/context");
  await api("choice", {
    lineage: chosenContext.lineage,
    kind: "context",
    tag: "jai@1",
    revision: (await readiness()).settingsRevision,
  });
  await apply("remove-pack", (await pack("jai/starter-pack")).key);
  assert.ok((await installed("jai/context")).owners.includes("user"));
  assert.equal((await readiness()).contextReady, true);
  const starter = entry("jai/starter-pack");
  const starterData = JSON.parse(Buffer.from(fixture.bytes(starter)).toString());
  const starterMembers = starterData.members.map((pin) =>
    fixture.initial.find((entry) => entry.sha256 === pin.sha256),
  );
  const offlineNames = await fixture.offline(join(input, "signed-offline"), [
    starter,
    ...starterMembers,
  ]);
  await setControl({ offline: offlineNames.map((name) => join("signed-offline", name)) });
  const signedOffline = await api("local", { mode: "offline", linked: false });
  assert.equal(signedOffline.personalList, false);
  assert.ok(signedOffline.packs.some((item) => item.pack.id === starter.id));
  await approve(signedOffline);
  record("Shared pack removal preserves manual Context and verified offline pack reinstalls");
  // JAI's own name needs JAI's signature: a local copy of its Files plugin is refused, and so is a link to it.
  const unpack = async (folder, files) => {
    for (const [name, bytes] of files) {
      const dest = join(folder, name);
      await mkdir(resolve(dest, ".."), { recursive: true, mode: 0o700 });
      await writeFile(dest, bytes, { mode: 0o600 });
    }
  };
  await unpack(join(input, "copied-files"), await readArchive(fixture.bytes(fixture.filesV1)));
  await setControl({ local: "copied-files" });
  for (const isLinked of [false, true])
    await assert.rejects(
      api("local", { mode: "folder", linked: isLinked }),
      /only plugins signed by JAI/,
    );
  record("An unsigned copy of an official plugin is refused in the packaged app");
  // Local link is a verified snapshot, never a path supplied by renderer or a source to delete.
  const linked = join(input, "linked-context");
  const files = new Map(await readArchive(fixture.bytes(entry("jai/context"))));
  const manifest = JSON.parse(files.get("plugin.json").toString("utf8"));
  Object.assign(manifest.extensions["io.tntfx.jai"], {
    id: "example/context",
    publisher: "Example",
    choices: [{ kind: "context", tag: "example@1" }],
  });
  files.set("plugin.json", Buffer.from(JSON.stringify(manifest)));
  files.set(
    "io.tntfx.jai/entry.mjs",
    Buffer.from(`const ok = () => true;
export const activate = () => ({ version: 1, hostMethods: [], methods: {
  "context.describe": { args: ok, result: ok, run: () => ({ id: "example", version: 1, label: "Example", hint: "Fixture", retriesRefused: false, records: { share: null, keepLabels: false } }) },
} });
`),
  );
  await unpack(linked, files);
  await setControl({ local: "linked-context" });
  await approve(await api("local", { mode: "folder", linked: false }));
  const copied = await installed("example/context");
  assert.equal(copied.source, "local-copy");
  const replacement = await api("local", { mode: "folder", linked: true });
  assert.ok(
    replacement.warnings.some((warning) => warning.includes("different source or publisher")),
  );
  await approve(replacement);
  let linkedPlugin = await installed("example/context");
  assert.equal(linkedPlugin.source, "local-link");
  assert.equal(linkedPlugin.status, "ready");
  assert.notEqual(linkedPlugin.lineage, copied.lineage);
  const sourceEntry = join(linked, "io.tntfx.jai/entry.mjs");
  const original = await readFile(sourceEntry);
  const edited = Buffer.concat([original, Buffer.from("\n// fixture edit\n")]);
  await writeFile(sourceEntry, edited);
  await current.stop();
  await launch();
  linkedPlugin = await installed("example/context");
  assert.notEqual(linkedPlugin.status, "ready");
  await apply("refresh-link", linkedPlugin.lineage);
  assert.equal((await installed("example/context")).status, "ready");
  await apply("remove", linkedPlugin.lineage);
  assert.deepEqual(await readFile(sourceEntry), edited);
  record(
    "Default local copy, explicit linked replacement, change reapproval and source-preserving removal",
  );
  // Offline personal list carries independently authenticated member bytes and exact proof.
  const contextEntry = entry("jai/context");
  const personal = {
    format: 1,
    source: "personal",
    id: "person/context-list",
    version: "1.0.0",
    label: "Fixture personal list",
    line: "One verified member",
    members: [
      {
        id: contextEntry.id,
        version: contextEntry.version,
        sha256: contextEntry.sha256,
        identity: contextEntry.identity,
      },
    ],
    choices: [{ member: contextEntry.id, kind: "context", tag: "jai@1" }],
    settings: [],
  };
  const downloads = await fixture.offline(input, [contextEntry], personal);
  await setControl({ offline: downloads });
  const offline = await api("local", { mode: "offline", linked: false });
  assert.equal(offline.personalList, true);
  await approve(offline);
  assert.ok(await pack(personal.id));
  record("Offline unchecked personal list verifies its signed member independently");
  // Keep provider credentials across removal/reinstall, then delete only that retained lineage.
  const provider = await installed("jai/openrouter");
  const providerRemoval = await lifecycle("remove", provider.lineage);
  assert.ok(
    providerRemoval.warnings.some((warning) => /last (?:connected )?model provider/.test(warning)),
  );
  await approve(providerRemoval);
  assert.equal((await readiness()).modelsConnected, false);
  await approve(await prepare(entry("jai/openrouter")));
  assert.equal((await installed("jai/openrouter")).lineage, provider.lineage);
  assert.equal((await readiness()).modelsConnected, true);
  await apply("remove", provider.lineage);
  const deletion = await lifecycle("delete-data", provider.lineage);
  assert.ok(deletion.deleteData.includes("jai/openrouter"));
  await approve(deletion);
  await approve(await prepare(entry("jai/openrouter")));
  assert.notEqual((await installed("jai/openrouter")).lineage, provider.lineage);
  assert.equal((await readiness()).modelsConnected, false);
  record(
    "Removal keeps data by default; explicit deletion removes only the retained lineage and key",
  );
  // Kill the real package after a committed operation, then advance beyond the current metadata expiry.
  fixture.publish(now, versions, [], 600000);
  await refresh();
  await setControl({ crashAt: "committed" });
  const pending = await prepare(fixture.filesV2);
  try {
    await approve(pending);
  } catch {}
  await Promise.race([current.exit, wait(10000)]);
  assert.equal(current.child.signalCode, "SIGKILL");
  now += 601000;
  await setControl({ now, crashAt: undefined });
  await launch();
  assert.ok(await installed("jai/files"));
  assert.equal((await installed("jai/files")).metadataStale, true);
  await current.stop();
  await launch();
  assert.ok(await installed("jai/files"));
  fixture.publish(now, versions);
  await refresh();
  record("Actual committed-process kill, expired metadata recovery and repeated restart");
  fixture.publish(now, versions, [], 600000);
  await refresh();
  await setControl({ crashAt: "effects" });
  const pendingOff = await lifecycle("off", (await installed("jai/files")).lineage);
  try {
    await approve(pendingOff);
  } catch {}
  await Promise.race([current.exit, wait(10000)]);
  assert.equal(current.child.signalCode, "SIGKILL");
  now += 601000;
  await setControl({ now, crashAt: undefined });
  await launch();
  assert.equal((await installed("jai/files")).desired, "off");
  fixture.publish(now, versions);
  await refresh();
  await apply("on", (await installed("jai/files")).lineage);
  record("Actual effects-phase kill recovers the committed Off state with expired metadata");
  // Remove every owner, checking last required readiness and only intentional retained data.
  for (const currentPack of (await list()).packs) await apply("remove-pack", currentPack.key);
  for (const plugin of (await list()).lineages) {
    const review = await lifecycle("remove", plugin.lineage);
    if (plugin.id === "jai/context" && (await readiness()).contextReady)
      assert.ok(review.warnings.some((warning) => warning.includes("Context is required")));
    await approve(review);
  }
  assert.equal((await readiness()).requiredReady, false);
  assert.deepEqual((await list()).lineages, []);
  assert.deepEqual((await list()).packs, []);
  const intentional = (await list()).retained.length;
  await current.stop();
  current = undefined;
  const ledger = new DatabaseSync(join(profile, "installed.sqlite"), { readOnly: true });
  assert.equal(ledger.prepare("SELECT COUNT(*) AS count FROM journal").get().count, 0);
  ledger.close();
  const contents = await readdir(join(profile, "plugins"), { recursive: true });
  assert.ok(!contents.some((name) => name.endsWith("entry.mjs") || name.endsWith("plugin.json")));
  assert.deepEqual(await readdir(join(profile, "plugins", ".incoming")), []);
  assert.deepEqual(await readFile(sourceEntry), edited);
  const processes = execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(join(app, "Contents")));
  assert.deepEqual(processes, []);
  record(
    "No installed packages, managed executable bytes, unfinished installer journal or fork processes",
    { retainedData: intentional },
  );
  const inventory = await artifactInventory(app, {
    requireRenderer: true,
    cleanSlate: true,
    allowFixture: true,
  });
  await writeFile(join(output, "artifact-inventory.json"), JSON.stringify(inventory, null, 2), {
    mode: 0o600,
  });
  report.source = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  report.passed = true;
} catch (error) {
  console.error(error);
  if (current) {
    console.error(current.log());
    try {
      const state = await list();
      report.failureState = {
        readiness: await readiness(),
        lineages: state.lineages.map(({ id, status, desired }) => ({ id, status, desired })),
        packs: state.packs.map(({ pack, status }) => ({ id: pack.id, status })),
      };
      console.error(JSON.stringify(report.failureState));
      await screenshot("failure");
    } catch {}
  }
  report.error = String(error);
  process.exitCode = 1;
} finally {
  await current?.stop();
  await fixture?.close();
  await writeFile(join(output, "result.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  await removeTree(temporary);
  await rm(temporary, { recursive: true, force: true });
  await rm(app, { recursive: true, force: true });
}
