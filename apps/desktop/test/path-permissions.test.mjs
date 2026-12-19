import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, unlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPathPermissions } from "../src/path-permissions.ts";
import { createFiles, registerFilesIpc } from "../src/files-ipc.ts";

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "jai-paths-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace);
  const inside = path.join(workspace, "inside.txt");
  const outside = path.join(dir, "outside.txt");
  const other = path.join(dir, "other.txt");
  for (const name of [inside, outside, other]) await writeFile(name, name);
  return { dir, workspace, inside, outside, other };
}

test("folder assignments require a native selection or the existing exact folder", async (t) => {
  const { workspace, dir } = await fixture(t);
  const grants = createPathPermissions({ folder: () => null, confirm: async () => false });
  await assert.rejects(grants.allowedFolder(workspace), /folder picker/);
  assert.equal(await grants.allowedFolder(workspace, workspace), workspace);
  assert.equal(await grants.selectFolder(workspace), workspace);
  assert.equal(await grants.allowedFolder(workspace), workspace);
  await assert.rejects(grants.allowedFolder(dir), /folder picker/);
  const ticket = grants.selection();
  grants.clear();
  assert.equal(await grants.selectFolder(workspace, ticket), null);
  await assert.rejects(grants.allowedFolder(workspace), /folder picker/);
  assert.equal(await grants.allowedFolder(null), null);
});

test("outside reads require exact confirmation; background and reload never prompt", async (t) => {
  const { workspace, inside, outside, other } = await fixture(t);
  const asked = [];
  const grants = createPathPermissions({
    folder: () => workspace,
    confirm: async (name) => {
      asked.push(name);
      return true;
    },
  });
  const files = createFiles({ resolveFolder: () => workspace });
  const handlers = new Map();
  registerFilesIpc(
    { handle: (name, fn) => handlers.set(name, fn) },
    files,
    (event) => event.sender === "main",
    undefined,
    grants.allowedFile,
  );
  const read = handlers.get("jai:files-read-path");
  const stamp = handlers.get("jai:files-stamp-path");
  const event = { sender: "main" };
  assert.equal((await read(event, inside, "chat", false)).ok, true);
  assert.equal((await read(event, outside, "chat", false)).code, "refused");
  assert.deepEqual(asked, []);
  assert.equal((await read(event, outside, "chat", true)).ok, true);
  assert.deepEqual(asked, [outside]);
  assert.equal((await stamp(event, outside, "chat")).ok, true);
  assert.equal((await read(event, other, "chat", false)).code, "refused");
  grants.clear();
  assert.equal((await read(event, outside, "chat", false)).code, "refused");
  assert.deepEqual(asked, [outside]);
  assert.throws(() => read({ sender: "other" }, outside, "chat", true), /Not allowed/);
});

test("cancel, changed symlink and reload while approval is pending do not grant access", async (t) => {
  const { dir, workspace, outside, other } = await fixture(t);
  const link = path.join(dir, "link");
  await symlink(outside, link);
  let finish;
  const grants = createPathPermissions({
    folder: () => workspace,
    confirm: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = grants.allowedFile(link, "chat", true);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  await unlink(link);
  await symlink(other, link);
  finish(true);
  assert.equal(await pending, null);
  assert.equal(await grants.allowedFile(other, "chat"), null);
  finish = undefined;
  const second = grants.allowedFile(outside, "chat", true);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  grants.clear();
  finish(true);
  assert.equal(await second, null);
  const denied = createPathPermissions({ folder: () => workspace, confirm: async () => false });
  assert.equal(await denied.allowedFile(outside, "chat", true), null);
});

test("a selected folder replaced before assignment must be selected again", async (t) => {
  const { workspace, dir } = await fixture(t);
  const grants = createPathPermissions({ folder: () => null, confirm: async () => false });
  await grants.selectFolder(workspace);
  const { rename } = await import("node:fs/promises");
  await rename(workspace, path.join(dir, "old-workspace"));
  await mkdir(workspace);
  await assert.rejects(grants.allowedFolder(workspace), /changed/);
});

test("replacing a workspace with a link does not expand relative file access", async (t) => {
  const { dir, workspace, outside } = await fixture(t);
  const { rename } = await import("node:fs/promises");
  await rename(workspace, path.join(dir, "old-workspace"));
  await symlink(dir, workspace);
  const files = createFiles({ resolveFolder: () => workspace });
  assert.deepEqual(await files.read("chat", path.basename(outside)), {
    ok: false,
    code: "refused",
  });
  const grants = createPathPermissions({ folder: () => workspace, confirm: async () => false });
  assert.equal(await grants.allowedFile(outside, "chat"), null);
});
