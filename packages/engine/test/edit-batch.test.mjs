import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  lstatSync,
  statSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createBatchEditTool } from "@jai/files-plugin/files";

test("batch edits validate together, preserve literal bytes, and return indexed receipts", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-edit-batch-")));
  const registry = createMacTools({
    workspaceRoot: dir,
    fileTools: true,
    selection: { edit_file: "mac-files@2" },
  });
  t.after(async () => {
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const binding = registry.snapshot().find((b) => b.definition.name === "edit_file");
  const execution = { workspaceFolder: dir, chatId: "test", signal: new AbortController().signal };
  const run = async (input) => {
    const result = await binding.execute(binding.parse(input), execution);
    return { ...result, payload: JSON.parse(result.content) };
  };
  const file = join(dir, "file");
  writeFileSync(file, "one\r\ntwo\r\none\r\n");
  chmodSync(file, 0o771);
  const previousUmask = process.umask(0o027);
  t.after(() => process.umask(previousUmask));
  assert.throws(() => binding.parse({ path: "file", edits: [], old_text: "x", new_text: "y" }));
  assert.throws(
    () =>
      binding.parse({
        path: "file",
        edits: [{ old_text: "x", new_text: "y" }],
        old_text: "x",
        new_text: "y",
        replace_all: false,
      }),
    /Choose edits/,
  );
  for (const replace_all of [true, null, 0, "false"])
    assert.throws(
      () => binding.parse({ path: "file", edits: [{ old_text: "x", new_text: "y" }], replace_all }),
      /Choose edits/,
    );
  assert.deepEqual(
    binding.parse({ path: "file", edits: [{ old_text: "x", new_text: "y" }], replace_all: false }),
    { path: "file", edits: [{ old_text: "x", new_text: "y" }] },
  );
  assert.throws(
    () => binding.parse({ path: "file", old_text: "\ud800", new_text: "x" }),
    /well-formed/,
  );
  assert.throws(
    () => binding.parse({ path: "file", old_text: "x", new_text: "\udc00" }),
    /well-formed/,
  );
  assert.throws(
    () => binding.parse({ path: "file", edits: [{ old_text: "\udc00", new_text: "x" }] }),
    /well-formed/,
  );
  assert.throws(
    () => binding.parse({ path: "file", edits: [{ old_text: "x", new_text: "\ud800" }] }),
    /well-formed/,
  );
  assert.doesNotThrow(() => binding.parse({ path: "file", old_text: "😀", new_text: "😃" }));
  assert.throws(() => binding.parse({ path: "file", edits: [{ old_text: "", new_text: "x" }] }));
  assert.throws(() =>
    binding.parse({ path: "file", edits: [{ old_text: "a", new_text: "b", extra: true }] }),
  );
  const bad = await run({
    path: "file",
    edits: [
      { old_text: "two", new_text: "changed" },
      { old_text: "absent", new_text: "x" },
    ],
  });
  assert.equal(bad.payload.edit_index, 2);
  assert.equal(bad.isError, true);
  assert.equal(readFileSync(file, "utf8"), "one\r\ntwo\r\none\r\n");
  assert.equal(
    (await run({ path: "file", edits: [{ old_text: "one", new_text: "x" }] })).payload.error.code,
    "ambiguous_match",
  );
  assert.equal(
    (
      await run({
        path: "file",
        edits: [
          { old_text: "one\r\ntwo", new_text: "x" },
          { old_text: "two", new_text: "y" },
        ],
      })
    ).payload.error.code,
    "overlap",
  );
  assert.equal(
    (
      await run({
        path: "file",
        edits: [
          { old_text: "one", new_text: "x", replace_all: true },
          { old_text: "ne", new_text: "y", replace_all: true },
        ],
      })
    ).payload.error.code,
    "overlap",
  );
  const expanded = join(dir, "expanded");
  writeFileSync(expanded, "a".repeat(100000));
  const tooLarge = await run({
    path: "expanded",
    edits: [{ old_text: "a", new_text: "b".repeat(22), replace_all: true }],
  });
  assert.equal(tooLarge.payload.error.code, "result_too_large");
  assert.equal(readFileSync(expanded, "utf8"), "a".repeat(100000));
  const done = await run({
    path: "file",
    edits: [
      { old_text: "one", new_text: "$&", replace_all: true },
      { old_text: "two", new_text: "ONE" },
    ],
  });
  assert.deepEqual(done.payload.replacements, [2, 1]);
  assert.equal(readFileSync(file, "utf8"), "$&\r\nONE\r\n$&\r\n");
  assert.equal(statSync(file).mode & 0o777, 0o771);
  const create = { path: "new/file", old_text: "", new_text: "new" };
  assert.equal((await run(create)).payload.action, "created");
  assert.equal((await run(create)).payload.error.code, "already_exists");
  symlinkSync(file, join(dir, "link"));
  assert.equal(
    (await run({ path: "link", old_text: "ONE", new_text: "two" })).payload.action,
    "edited",
  );
  assert.ok(lstatSync(join(dir, "link")).isSymbolicLink());
  const concurrent = await Promise.all([
    run({ path: "link", old_text: "two", new_text: "three" }),
    run({ path: "file", old_text: "$&", new_text: "four", replace_all: true }),
  ]);
  assert.ok(concurrent.every((r) => !r.isError));
  assert.equal(readFileSync(file, "utf8"), "four\r\nthree\r\nfour\r\n");
});

test("external write before commit is kept", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-edit-conflict-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "file");
  writeFileSync(file, "before");
  const tool = createBatchEditTool({
    workspaceRoot: dir,
    beforeReplace: () => writeFileSync(file, "external"),
  });
  const result = await tool.execute(
    { path: file, edits: [{ old_text: "before", new_text: "after" }] },
    { workspaceFolder: dir, chatId: "test", signal: new AbortController().signal },
  );
  assert.equal(JSON.parse(result.content).error.code, "conflict");
  assert.equal(readFileSync(file, "utf8"), "external");
});
