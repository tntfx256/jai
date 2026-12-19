import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFileActions } from "../src/file-actions.ts";

async function fixture(t, { native = false, trashFails = false } = {}) {
  const temp = await mkdtemp(join(tmpdir(), "jai-file-actions-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const folder = join(temp, "root");
  await mkdir(join(folder, "docs"), { recursive: true });
  await mkdir(join(folder, "notes"));
  await writeFile(join(folder, "docs", "page.md"), "original");
  const trashCalls = [];
  let binding = folder;
  const moveProgram = join(temp, "move");
  if (native)
    execFileSync("/usr/bin/clang", [
      new URL("../file-helper/move.c", import.meta.url).pathname,
      "-o",
      moveProgram,
    ]);
  const act = createFileActions({
    resolveFolder: (chatId) => (chatId === "a" ? binding : null),
    moveProgram,
    trash: async (target) => {
      trashCalls.push(target);
      if (trashFails) throw new Error("Trash not available");
      await rename(target, join(temp, "trashed"));
    },
  });
  const request = (kind, source, rest) => act({ chatId: "a", folder, kind, source, ...rest });
  const identity = async (source) => {
    const answer = await request("inspect", source);
    assert.equal(answer.ok, true);
    return answer.identity;
  };
  return {
    folder,
    temp,
    request,
    identity,
    trashCalls,
    rebind: () => {
      binding = temp;
    },
  };
}

test("copies a file and a folder, preserves originals, and refuses replacements", async (t) => {
  const { folder, request, identity } = await fixture(t);
  const source = "docs/page.md";
  const file = await identity(source);
  assert.deepEqual(await request("copy", source, { identity: file, destination: "notes" }), {
    ok: true,
  });
  assert.equal(await readFile(join(folder, "notes/page.md"), "utf8"), "original");
  await writeFile(join(folder, "notes/page.md"), "not a copy");
  assert.deepEqual(await request("copy", source, { identity: file, destination: "notes" }), {
    ok: false,
    code: "exists",
  });
  assert.equal(await readFile(join(folder, "notes/page.md"), "utf8"), "not a copy");
  const tree = await identity("docs");
  assert.deepEqual(await request("copy", "docs", { identity: tree, destination: "notes" }), {
    ok: true,
  });
  assert.equal(await readFile(join(folder, "notes/docs/page.md"), "utf8"), "original");
  assert.equal(await readFile(join(folder, source), "utf8"), "original");
  assert.deepEqual(await request("copy", "docs", { identity: tree, destination: "docs" }), {
    ok: false,
    code: "descendant",
  });
  await mkdir(join(folder, "docs/child"));
  const alias = await lstat(join(folder, "DOCS")).catch(() => null);
  const nested = alias ? "DOCS/child" : "docs/child";
  assert.deepEqual(await request("copy", "docs", { identity: tree, destination: nested }), {
    ok: false,
    code: "descendant",
  });
  await assert.rejects(readFile(join(folder, nested, "docs/page.md")), { code: "ENOENT" });
});

test("refuses links, Git metadata, traversal, stale identities, and stale workspace bindings", async (t) => {
  const { folder, temp, request, identity, trashCalls, rebind } = await fixture(t);
  await symlink(temp, join(folder, "link"), "dir");
  for (const source of ["", ".", "../root/docs", ".GIT", "link", folder]) {
    assert.deepEqual(await request("inspect", source), { ok: false, code: "unsafe" });
  }
  const source = "docs/page.md";
  const selected = await identity(source);
  assert.deepEqual(await request("copy", source, { identity: selected, destination: "link" }), {
    ok: false,
    code: "unsafe",
  });
  await rename(join(folder, source), join(folder, "original.md"));
  await writeFile(join(folder, source), "replacement");
  assert.deepEqual(await request("trash", source, { identity: selected }), {
    ok: false,
    code: "changed",
  });
  assert.deepEqual(trashCalls, []);
  const tree = await identity("docs");
  await writeFile(join(folder, "docs/.git"), "metadata");
  assert.deepEqual(await request("trash", "docs", { identity: tree }), {
    ok: false,
    code: "unsafe",
  });
  rebind();
  assert.deepEqual(await request("inspect", source), { ok: false, code: "changed" });
});

test("confirmed Trash delegates to the OS adapter and does not fall back to deleting", async (t) => {
  const { folder, request, identity, trashCalls } = await fixture(t, { trashFails: true });
  const source = "docs/page.md";
  assert.deepEqual(await request("trash", source, { identity: await identity(source) }), {
    ok: false,
    code: "failed",
  });
  assert.equal(await readFile(join(folder, source), "utf8"), "original");
  assert.match(trashCalls[0], /\/root\/docs\/page\.md$/);
});

test(
  "Mac exclusive rename moves an item, but never replaces a destination",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { folder, request, identity } = await fixture(t, { native: true });
    const source = "docs/page.md";
    const selected = await identity(source);
    await writeFile(join(folder, "notes/page.md"), "existing");
    assert.deepEqual(await request("move", source, { identity: selected, destination: "notes" }), {
      ok: false,
      code: "exists",
    });
    assert.equal(await readFile(join(folder, "notes/page.md"), "utf8"), "existing");
    assert.deepEqual(await request("move", source, { identity: selected, destination: "" }), {
      ok: true,
    });
    assert.equal(await readFile(join(folder, "page.md"), "utf8"), "original");
    await assert.rejects(readFile(join(folder, source)), { code: "ENOENT" });
    assert.deepEqual(
      await request("move", "docs", { identity: await identity("docs"), destination: "notes" }),
      { ok: true },
    );
    assert.ok(await identity("notes/docs"));
  },
);
