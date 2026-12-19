import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  accountFolders,
  hiddenTerminal,
  importedMarker,
  migrateAccountFiles,
} from "../src/account-files.ts";

// Fake JSON only; the tests check presence, placeholder contents and file modes, never real tokens.
function setup(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-accounts-")),
    from = join(dir, "dot-jai"),
    to = join(dir, "userData", "accounts");
  mkdirSync(from);
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(from, name), JSON.stringify(value), { mode: 0o644 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  return { from, to, logs, run: () => migrateAccountFiles({ from, to, log: (m) => logs.push(m) }) };
}
const all = {
  "openai-oauth.json": { o: 1 },
  "openai-host.json": { h: 1 },
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const mode = (path) => statSync(path).mode & 0o777;
const markers = ["chatgpt"].map(importedMarker);
const visible = (dir) =>
  readdirSync(dir)
    .filter((name) => !name.startsWith("."))
    .sort();

test("imports every group into a private folder, marks each done and leaves the source untouched", async (t) => {
  const s = setup(t, { ...all, "jai.lock": { pid: 1 } });
  mkdirSync(join(s.from, ".openai-oauth.lock"));
  const result = await s.run();
  assert.deepEqual(result.done, ["chatgpt"]);
  for (const name of Object.keys(all)) {
    assert.deepEqual(read(join(s.to, name)), all[name]);
    assert.equal(mode(join(s.to, name)), 0o600);
    assert.equal(statSync(join(s.to, name)).nlink, 1);
  }
  assert.equal(mode(s.to), 0o700);
  assert.deepEqual(readdirSync(s.to).sort(), [...markers, ...Object.keys(all)].sort());
  assert.deepEqual(
    readdirSync(s.from).sort(),
    [".openai-oauth.lock", "jai.lock", ...Object.keys(all)].sort(),
  );
  for (const name of Object.keys(all)) assert.equal(mode(join(s.from, name)), 0o644);
  assert.deepEqual(s.logs, []);
});

test("never overwrites a file JAI has, and a finished group is never imported again", async (t) => {
  const s = setup(t, all);
  mkdirSync(s.to, { recursive: true });
  writeFileSync(join(s.to, "openai-oauth.json"), JSON.stringify({ mine: true }));
  await s.run();
  assert.deepEqual(read(join(s.to, "openai-oauth.json")), { mine: true });
  assert.equal(existsSync(join(s.to, "openai-host.json")), false);
  rmSync(join(s.to, "openai-oauth.json"));
  assert.deepEqual((await s.run()).copied.sort(), Object.keys(all).sort());
  rmSync(join(s.to, "openai-oauth.json"));
  const again = await s.run();
  assert.deepEqual(again.copied, []);
  assert.equal(
    existsSync(join(s.to, "openai-oauth.json")),
    false,
    "a removed sign-in is not brought back",
  );
});

test("an absent source imports nothing and stays open for a later start", async (t) => {
  const s = setup(t);
  rmSync(s.from, { recursive: true });
  assert.deepEqual(await s.run(), { done: [], copied: [] });
  mkdirSync(s.from);
  for (const [name, data] of Object.entries(all))
    writeFileSync(join(s.from, name), JSON.stringify(data));
  assert.deepEqual((await s.run()).copied.sort(), Object.keys(all).sort());
});

for (const only of ["openai-host.json", "openai-oauth.json"]) {
  test(`a source with only ${only} publishes nothing for ChatGPT and imports the pair once it is complete`, async (t) => {
    const s = setup(t, { [only]: all[only] });
    const first = await s.run();
    assert.equal(first.done.includes("chatgpt"), false);
    assert.equal(existsSync(join(s.to, only)), false);
    assert.equal(existsSync(join(s.to, importedMarker("chatgpt"))), false);
    writeFileSync(join(s.from, "openai-oauth.json"), JSON.stringify(all["openai-oauth.json"]));
    writeFileSync(join(s.from, "openai-host.json"), JSON.stringify(all["openai-host.json"]));
    const second = await s.run();
    assert.ok(second.done.includes("chatgpt"));
    assert.deepEqual(read(join(s.to, "openai-host.json")), all["openai-host.json"]);
  });
}

// Simulates a start that staged the ChatGPT pair, wrote its journal and linked only openai-oauth.json before dying.
function interruptedAfterFirstLink(s) {
  const staging = join(s.to, ".import-chatgpt");
  mkdirSync(staging, { recursive: true });
  for (const name of ["openai-oauth.json", "openai-host.json"]) {
    copyFileSync(join(s.from, name), join(staging, name));
    chmodSync(join(staging, name), 0o600);
  }
  writeFileSync(
    join(staging, "journal.json"),
    JSON.stringify({ files: ["openai-oauth.json", "openai-host.json"] }),
  );
  linkSync(join(staging, "openai-oauth.json"), join(s.to, "openai-oauth.json"));
}

test("a restart finishes a ChatGPT import that was interrupted between the two links", async (t) => {
  const s = setup(t, all);
  interruptedAfterFirstLink(s);
  const result = await s.run();
  assert.ok(result.done.includes("chatgpt"));
  assert.deepEqual(read(join(s.to, "openai-host.json")), all["openai-host.json"]);
  assert.equal(existsSync(join(s.to, ".import-chatgpt")), false);
  assert.equal(statSync(join(s.to, "openai-oauth.json")).nlink, 1);
  assert.equal(mode(join(s.to, "openai-host.json")), 0o600);
});

test("if JAI wrote its own host file meanwhile, the restart rolls back only what the import created", async (t) => {
  const s = setup(t, all);
  interruptedAfterFirstLink(s);
  writeFileSync(join(s.to, "openai-host.json"), JSON.stringify({ mine: true }));
  const result = await s.run();
  assert.equal(result.done.includes("chatgpt"), false);
  assert.equal(existsSync(join(s.to, "openai-oauth.json")), false, "the imported half is removed");
  assert.deepEqual(read(join(s.to, "openai-host.json")), { mine: true }, "JAI's own file is kept");
  assert.equal(existsSync(join(s.to, ".import-chatgpt")), false);
  assert.match(s.logs.join("\n"), /JAI already has its own openai-host\.json/);
});

test("a staging folder without a journal never published anything and is discarded", async (t) => {
  const s = setup(t, all);
  mkdirSync(join(s.to, ".import-chatgpt"), { recursive: true });
  writeFileSync(join(s.to, ".import-chatgpt", "openai-oauth.json"), '{"partial":true}');
  const result = await s.run();
  assert.ok(result.done.includes("chatgpt"));
  assert.deepEqual(read(join(s.to, "openai-oauth.json")), all["openai-oauth.json"]);
});

test("an unreadable source is logged, publishes nothing for its group, and is retried on the next start", async (t) => {
  const s = setup(t, all);
  chmodSync(join(s.from, "openai-host.json"), 0o000);
  const first = await s.run();
  assert.equal(first.done.includes("chatgpt"), false);
  assert.match(s.logs.join("\n"), /will retry/);
  assert.deepEqual(visible(s.to), []);
  chmodSync(join(s.from, "openai-host.json"), 0o644);
  const second = await s.run();
  assert.ok(second.done.includes("chatgpt"));
  assert.equal(mode(join(s.to, "openai-host.json")), 0o600);
  assert.equal(existsSync(join(s.to, ".import-chatgpt")), false);
});

test("a journal whose staged copy is gone is discarded, and the group is staged afresh", async (t) => {
  const s = setup(t, all);
  interruptedAfterFirstLink(s);
  rmSync(join(s.to, ".import-chatgpt", "openai-host.json"));
  const result = await s.run();
  assert.ok(result.done.includes("chatgpt"));
  assert.deepEqual(read(join(s.to, "openai-host.json")), all["openai-host.json"]);
  assert.equal(existsSync(join(s.to, ".import-chatgpt")), false);
});

test("tightens an existing accounts folder", async (t) => {
  const s = setup(t, all);
  mkdirSync(s.to, { recursive: true, mode: 0o755 });
  chmodSync(s.to, 0o755);
  await s.run();
  assert.equal(mode(s.to), 0o700);
});

test("old Google grants are left dormant and never imported", async (t) => {
  const s = setup(t, { "google-oauth.json": { old: true } });
  assert.deepEqual((await s.run()).copied, []);
  assert.equal(existsSync(join(s.to, "google-oauth.json")), false);
  assert.deepEqual(read(join(s.from, "google-oauth.json")), { old: true });
});

test("old Claude grants stay dormant and are never imported", async (t) => {
  const s = setup(t, { "claude-oauth.json": { old: true } });
  assert.deepEqual(await s.run(), { done: [], copied: [] });
  assert.equal(existsSync(join(s.to, "claude-oauth.json")), false);
  assert.deepEqual(read(join(s.from, "claude-oauth.json")), { old: true });
});

test("an accounts folder lists its account folders and whether the Terminal's sign-in is hidden", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "jai-account-folders-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.deepEqual(await accountFolders(join(home, "absent")), { hidden: false, names: [] });
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  await mkdir(join(home, id));
  await mkdir(join(home, "not-an-account"));
  await writeFile(join(home, "11234567-89ab-cdef-0123-456789abcdef"), "a file");
  await writeFile(join(home, hiddenTerminal), "");
  assert.deepEqual(await accountFolders(home), { hidden: true, names: [id] });
});
