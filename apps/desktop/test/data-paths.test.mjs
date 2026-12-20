import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareDataPaths } from "../src/data-paths.ts";

const main = readFileSync(fileURLToPath(new URL("../src/main.ts", import.meta.url)), "utf8");

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-data-paths-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Every file and folder under `dir` (not `dir` itself, which gets a new entry), with its mode, its mtime and a file's bytes. */
function snapshot(dir, from = dir, found = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    const { mode, mtimeMs, ino } = statSync(file);
    found[relative(from, file)] = {
      mode,
      mtimeMs,
      ino,
      bytes: entry.isFile() ? readFileSync(file).toString("hex") : null,
    };
    if (entry.isDirectory()) snapshot(file, from, found);
  }
  return found;
}

const oldFiles = [
  "chats.sqlite",
  "chats.sqlite-wal",
  "chats.sqlite-shm",
  "knowledge/.owner",
  "knowledge/playbook.md",
  "attachments/.owner",
  "attachments/a1/original.png",
  "spills/c1/out.txt",
  "workspaces/c1/notes.txt",
  "accounts/claude/accounts.json",
  "router-keys/openrouter.bin",
  "usage-log.jsonl",
  "browser-history.json",
];

test("the database and the private workspaces are in data, which is made for this user alone", (t) => {
  const userData = temp(t);
  const paths = prepareDataPaths(userData);
  assert.deepEqual(paths, {
    database: join(userData, "data", "jai.sqlite"),
    workspaces: join(userData, "data", "workspaces"),
  });
  assert.equal(statSync(join(userData, "data")).mode & 0o777, 0o700);
  // Only the folder: the engine makes the database, the tools a workspace.
  assert.deepEqual(readdirSync(join(userData, "data")), []);
  assert.deepEqual(prepareDataPaths(userData), paths);
});

test("a user-data folder that is not there yet is made too", (t) => {
  const userData = join(temp(t), "new", "jai");
  prepareDataPaths(userData);
  assert.ok(statSync(join(userData, "data")).isDirectory());
});

test("the files of an older version are left as they were", (t) => {
  const userData = temp(t);
  const long = new Date("2026-01-02T03:04:05Z");
  for (const file of oldFiles) {
    mkdirSync(dirname(join(userData, file)), { recursive: true });
    writeFileSync(join(userData, file), `old ${file}`);
  }
  for (const entry of readdirSync(userData, { recursive: true }))
    utimesSync(join(userData, entry), long, long);
  const before = snapshot(userData);
  assert.ok(Object.keys(before).length > oldFiles.length);

  prepareDataPaths(userData);
  const { database, workspaces } = prepareDataPaths(userData);
  // What the engine and the tools then write is beside none of them.
  writeFileSync(database, "new");
  mkdirSync(join(workspaces, "c1"), { recursive: true });

  const after = snapshot(userData);
  for (const name of Object.keys(after))
    if (name === "data" || name.startsWith("data/")) delete after[name];
  assert.deepEqual(after, before);
});

test("one folder is touched, and it is data", () => {
  const touched = [];
  prepareDataPaths("/Users/test/jai", (folder) => touched.push(folder));
  assert.deepEqual(touched, ["/Users/test/jai/data"]);
});

test("preview sign-ins and keys stay beside data and installed plugins use protected profile storage", () => {
  assert.match(main, /const accountsPath = path\.join\(userDataPath, "accounts"\);/);
  for (const made of ["createRouterKeyStore", "createToolKeyStore"])
    assert.match(main, new RegExp(`${made}\\(\\{ userDataPath, safeStorage, readLegacy \\}[,)]`));
  assert.match(main, /createAntigravity!\(\{\s*workspaceRoot: dataPaths\.workspaces,/);
  for (const made of ["createChatGPTAccounts"])
    assert.match(main, new RegExp(`${made}!\\(\\{\\s*home: accountsPath,`));
  assert.match(main, /const userDataPath = app\.getPath\("userData"\);/);
  assert.equal(main.match(/userDataPath = /g).length, 1, "and userDataPath is the app's own");
  assert.match(main, /const importLegacy =\s*!installedPluginConfig/);
  assert.match(main, /installedHost = await startInstalledDesktop\(\{[^]*?profile: userDataPath,/);
  const host = readFileSync(new URL("../src/start-installed-desktop.ts", import.meta.url), "utf8");
  assert.match(host, /pluginSecretStore\(options.profile, options.safeStorage\)/);
  assert.match(
    host,
    /createChatGPTAccountBackend\(\{\s*profile: options.profile,\s*lineage: binding.principal,/,
  );
});

test("the app opens its database and its workspaces there, and nowhere else", () => {
  assert.match(main, /const dataPaths = prepareDataPaths\(userDataPath\);/);
  assert.match(main, /dbPath: dataPaths\.database,/);
  assert.match(main, /workspaceRoot: dataPaths\.workspaces,/);
  assert.doesNotMatch(main, /chats\.sqlite|"workspaces"|"knowledge"|"attachments"|"spills"/);
  // The folder is there before the engine opens the file.
  const made = main.indexOf("engine = createEngine!({");
  assert.ok(made > main.indexOf("prepareDataPaths(userDataPath)"));
  assert.match(main, /import\("@tntfx\/jai-core\/host"\)/);
  const coreHost = readFileSync(
    fileURLToPath(new URL("../../../packages/core/src/host.ts", import.meta.url)),
    "utf8",
  );
  const installedHost = readFileSync(new URL("../src/installed-core.ts", import.meta.url), "utf8");
  assert.match(installedHost, /import \{ createEngine \} from "@jai\/core-host"/);
  assert.match(
    installedHost,
    /createEngine\(\{\s*\.\.\.options.engine,\s*dbPath: prepareDataPaths\(profile\).database,/,
  );
  const neutralHost = readFileSync(
    new URL("../../../packages/core-host/src/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    neutralHost,
    /function createEngine\(options: ChatEngineOptions\): ChatEngine \{\s*return new ChatEngine\(\{[^]*?\.\.\.options,\s*\}\)/,
  );
  // The preview host forwards the desktop's exact database path without replacing it.
  assert.match(
    coreHost,
    /function createEngine\(options: ChatEngineOptions\): ChatEngine \{\s*return createNeutralEngine\(\{ \.\.\.engineDefaults\(options.transport, options\), \.\.\.options \}\)/,
  );
});
