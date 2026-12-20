import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMacTools } from "../../core/src/mac-tools.ts";

test("find_paths is opt-in, searches names, and pages in deterministic order", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jai-paths-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, ".gitignore"), "ignored/\n*.skip\n");
  mkdirSync(join(root, "empty"));
  mkdirSync(join(root, "ignored"));
  mkdirSync(join(root, ".hidden"));
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "ignored", "inside.bin"), "x");
  writeFileSync(join(root, ".hidden", "inside.bin"), "x");
  writeFileSync(join(root, "hidden.skip"), "x");
  writeFileSync(join(root, "binary.bin"), Buffer.from([0, 255]));
  symlinkSync(join(root, "empty"), join(root, "link"));
  for (let i = 0; i < 105; i++)
    writeFileSync(join(root, `file-${String(i).padStart(3, "0")}.txt`), "");
  const control = createMacTools({ workspaceRoot: root, fileTools: true });
  assert.ok(!control.snapshot().some((x) => x.definition.name === "find_paths"));
  const registry = createMacTools({
    workspaceRoot: root,
    fileTools: true,
    selection: { find_paths: "mac-files@1" },
  });
  t.after(async () => {
    await control.shutdown();
    await registry.shutdown();
  });
  const tool = registry.snapshot().find((x) => x.definition.name === "find_paths");
  assert.deepEqual(tool.roles, ["chat", "agent"]);
  const run = async (args) =>
    tool.execute(tool.parse(args), {
      chatId: "chat-1",
      workspaceFolder: root,
      signal: new AbortController().signal,
    });
  const call = async (args) => JSON.parse((await run(args)).content);
  const first = await call({ glob: "*.txt" });
  assert.equal(first.status, "partial");
  assert.equal(first.matches.length, 100);
  const second = await call({ glob: "*.txt", cursor: first.next_cursor });
  assert.equal(second.status, "complete");
  assert.equal(second.matches.length, 5);
  assert.equal(new Set([...first.matches, ...second.matches].map((x) => x.path)).size, 105);
  assert.equal((await call({ glob: "*.bin" })).matches[0].path, "binary.bin");
  assert.deepEqual((await call({ glob: "empty", kind: "directory" })).matches, [
    { path: "empty", kind: "directory" },
  ]);
  assert.deepEqual((await call({ glob: "ignored/*.bin" })).matches, []);
  assert.deepEqual(
    (await call({ glob: "ignored/*.bin", include_ignored: true })).matches.map((x) => x.path),
    ["ignored/inside.bin"],
  );
  assert.deepEqual(
    (await call({ glob: "inside.bin", include_ignored: true })).matches.map((x) => x.path),
    [".hidden/inside.bin", "ignored/inside.bin"],
  );
  assert.deepEqual((await call({ glob: "*.skip" })).matches, []);
  assert.equal((await call({ glob: "[oops" })).error.code, "invalid_glob");
  assert.equal((await call({ glob: "*.txt", cursor: "broken" })).error.code, "stale_cursor");
  assert.equal(
    (await call({ glob: "*.bin", cursor: first.next_cursor })).error.code,
    "stale_cursor",
  );
  assert.equal((await call({ glob: "*", path: "missing" })).error.code, "not_found");
  assert.equal((await call({ glob: "*", path: "binary.bin" })).error.code, "invalid_path_type");
});

test("find_paths honors ignore files outside a Git repository", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jai-paths-plain-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".gitignore"), "*.skip\n");
  writeFileSync(join(root, "x.skip"), "");
  writeFileSync(join(root, "yes.txt"), "");
  const registry = createMacTools({
    workspaceRoot: root,
    fileTools: true,
    selection: { find_paths: "mac-files@1" },
  });
  t.after(() => registry.shutdown());
  const tool = registry.snapshot().find((x) => x.definition.name === "find_paths");
  const result = await tool.execute(tool.parse({ glob: "*" }), {
    chatId: "chat-1",
    workspaceFolder: root,
    signal: new AbortController().signal,
  });
  assert.deepEqual(JSON.parse(result.content).matches, [{ path: "yes.txt", kind: "file" }]);
});

test("find_paths observes ignore priorities, nested rules, dot globs and directory-only exclusions", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jai-paths-rules-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  writeFileSync(join(root, ".gitignore"), "*.gitignored\n");
  writeFileSync(join(root, ".ignore"), "*.tmp\n!keep.tmp\n!restored.gitignored\npriority.txt\n");
  writeFileSync(join(root, ".rgignore"), "!priority.txt\n");
  writeFileSync(join(root, "drop.tmp"), "");
  writeFileSync(join(root, "keep.tmp"), "");
  writeFileSync(join(root, "restored.gitignored"), "");
  writeFileSync(join(root, "priority.txt"), "");
  writeFileSync(join(root, ".dotfile"), "");
  writeFileSync(join(root, "build"), "");
  writeFileSync(join(root, "dist"), "");
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "nested", ".ignore"), "*.txt\n!keep.txt\n");
  writeFileSync(join(root, "nested", "drop.txt"), "");
  writeFileSync(join(root, "nested", "keep.txt"), "");
  const registry = createMacTools({
    workspaceRoot: root,
    fileTools: true,
    selection: { find_paths: "mac-files@1" },
  });
  t.after(() => registry.shutdown());
  const tool = registry.snapshot().find((x) => x.definition.name === "find_paths");
  const call = async (args) =>
    JSON.parse(
      (
        await tool.execute(tool.parse(args), {
          chatId: "chat-1",
          workspaceFolder: root,
          signal: new AbortController().signal,
        })
      ).content,
    );
  const visible = (await call({ glob: "*" })).matches.map((x) => x.path);
  for (const item of [
    "build",
    "dist",
    "keep.tmp",
    "restored.gitignored",
    "priority.txt",
    "nested/keep.txt",
  ])
    assert.ok(visible.includes(item), item);
  for (const item of ["drop.tmp", "nested/drop.txt", ".dotfile"])
    assert.ok(!visible.includes(item), item);
  assert.ok(
    (await call({ glob: "*", include_ignored: true })).matches.some((x) => x.path === ".dotfile"),
  );
});

test("find_paths refuses FIFO and oversized ignore files without blocking", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "jai-paths-fifo-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("mkfifo", [join(root, ".ignore")]);
  const registry = createMacTools({
    workspaceRoot: root,
    fileTools: true,
    selection: { find_paths: "mac-files@1" },
  });
  t.after(() => registry.shutdown());
  const tool = registry.snapshot().find((x) => x.definition.name === "find_paths");
  const run = async () =>
    JSON.parse(
      (
        await tool.execute(tool.parse({ glob: "*" }), {
          chatId: "chat-1",
          workspaceFolder: root,
          signal: new AbortController().signal,
        })
      ).content,
    );
  assert.equal((await run()).error.code, "unavailable");
  rmSync(join(root, ".ignore"));
  writeFileSync(join(root, ".rgignore"), "x".repeat(1024 * 1024 + 1));
  assert.equal((await run()).error.code, "unavailable");
});
