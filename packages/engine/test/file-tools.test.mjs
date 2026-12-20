import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createFileTools } from "@jai/files-plugin/files";

function world(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-files-")));
  const folder = join(dir, "project");
  mkdirSync(join(folder, "src"), { recursive: true });
  mkdirSync(join(folder, "node_modules/x"), { recursive: true });
  const registry = createMacTools({ workspaceRoot: join(dir, "scratch"), fileTools: true });
  t.after(async () => {
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const bindings = Object.fromEntries(registry.snapshot().map((b) => [b.definition.name, b]));
  const run = async (name, args, execution = { workspaceFolder: folder }) =>
    bindings[name].execute(bindings[name].parse(args), {
      chatId: "chat-1",
      signal: new AbortController().signal,
      ...execution,
    });
  return { dir, folder, registry, bindings, run };
}

test("file tools are offered only when asked for, to the roles Bash serves, and reads are marked parallel", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-files-"));
  const plain = createMacTools({ workspaceRoot: dir });
  assert.ok(
    !plain
      .snapshot()
      .some((b) => ["read_file", "edit_file", "search_files"].includes(b.definition.name)),
  );
  await plain.shutdown();
  rmSync(dir, { recursive: true, force: true });
  const { bindings } = world(t);
  for (const name of ["read_file", "edit_file", "search_files"]) {
    assert.deepEqual(bindings[name].roles, ["chat", "agent"]);
    assert.equal(bindings[name].usesWorkspace, true);
  }
  assert.deepEqual(
    ["read_file", "edit_file", "search_files"].map(
      (name) => bindings[name].definition.parallel === true,
    ),
    [true, false, true],
  );
  assert.equal(bindings.bash.usesWorkspace, true);
});

test("read_file returns numbered lines, reads on from an offset, and refuses what it cannot read as text", async (t) => {
  const { folder, run } = world(t);
  writeFileSync(
    join(folder, "src/a.txt"),
    Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
  );
  const first = await run("read_file", { path: "src/a.txt" });
  assert.match(
    first.content,
    new RegExp(`^${join(folder, "src/a.txt")} \\(900 lines\\)\\n1\\tline 1\\n2\\tline 2\\n`),
  );
  assert.match(first.content, /\[lines 1-400 of 900; read on with offset 401\]$/);
  const rest = await run("read_file", { path: join(folder, "src/a.txt"), offset: 899, limit: 10 });
  assert.match(rest.content, /\n899\tline 899\n900\tline 900\n$/);
  assert.ok((await run("read_file", { path: "src/a.txt", limit: 2000 })).content.length <= 16_000);
  assert.match(
    (await run("read_file", { path: "src/a.txt", offset: 5000 })).content,
    /past its end/,
  );
  assert.equal((await run("read_file", { path: "missing.txt" })).isError, true);
  assert.match((await run("read_file", { path: "src" })).content, /is a directory/);
  writeFileSync(join(folder, "bin"), Buffer.from([1, 0, 2]));
  assert.match((await run("read_file", { path: "bin" })).content, /not UTF-8 text/);
  // Without an attached folder a relative path is in the chat's scratch folder, as with Bash.
  assert.match((await run("read_file", { path: "a.txt" }, {})).content, /scratch\/chat-1\/a\.txt/);
});

test("edit_file replaces exact text once, creates a new file, and changes nothing when the text is missing or ambiguous", async (t) => {
  const { folder, run } = world(t);
  const file = join(folder, "src/code.js");
  writeFileSync(file, "const a = 1;\nconst b = 2;\nconst a2 = 1;\n");
  chmodSync(file, 0o755);
  assert.match(
    (
      await run("edit_file", {
        path: "src/code.js",
        old_text: "const b = 2;",
        new_text: "const b = $& 3;",
      })
    ).content,
    /replaced 1 occurrence\./,
  );
  assert.equal(readFileSync(file, "utf8"), "const a = 1;\nconst b = $& 3;\nconst a2 = 1;\n");
  assert.equal(statSync(file).mode & 0o777, 0o755);
  const ambiguous = await run("edit_file", {
    path: "src/code.js",
    old_text: " = 1;",
    new_text: " = 9;",
  });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content, /occurs 2 times/);
  assert.match(
    (
      await run("edit_file", {
        path: "src/code.js",
        old_text: " = 1;",
        new_text: " = 9;",
        replace_all: true,
      })
    ).content,
    /replaced 2 occurrences/,
  );
  assert.match(
    (await run("edit_file", { path: "src/code.js", old_text: "not there", new_text: "x" })).content,
    /was not found/,
  );
  assert.equal(readFileSync(file, "utf8"), "const a = 9;\nconst b = $& 3;\nconst a2 = 9;\n");
  assert.match(
    (await run("edit_file", { path: "new/dir/file.txt", old_text: "", new_text: "hello\n" }))
      .content,
    /^Created .*new\/dir\/file\.txt/,
  );
  assert.equal(readFileSync(join(folder, "new/dir/file.txt"), "utf8"), "hello\n");
  assert.match(
    (await run("edit_file", { path: "new/dir/file.txt", old_text: "", new_text: "again" })).content,
    /exists/,
  );
  assert.throws(
    () => world(t).bindings.edit_file.parse({ path: "a", old_text: "same", new_text: "same" }),
    /the same/,
  );
  assert.throws(
    () => world(t).bindings.edit_file.parse({ path: "a", old_text: "x", new_text: "y", mode: 1 }),
    /Unknown argument/,
  );
});

test("search_files returns matching lines with their place, skips dependency folders, and bounds its output", async (t) => {
  const { folder, run } = world(t);
  writeFileSync(join(folder, "src/one.ts"), "export const alpha = 1;\nconst beta = alpha + 1;\n");
  writeFileSync(join(folder, "src/two.md"), "alpha is mentioned here\n");
  writeFileSync(join(folder, "node_modules/x/index.ts"), 'const alpha = "dependency";\n');
  const all = await run("search_files", { pattern: "alpha" });
  assert.match(
    all.content,
    new RegExp(
      `^3 matches in ${folder}:\\nsrc/one\\.ts:1: export const alpha = 1;\\nsrc/one\\.ts:2: const beta = alpha \\+ 1;\\nsrc/two\\.md:1: alpha is mentioned here$`,
    ),
  );
  assert.match(
    (await run("search_files", { pattern: "alpha", glob: "*.md" })).content,
    /^1 match in /,
  );
  assert.match(
    (await run("search_files", { pattern: "^const", path: "src/one.ts" })).content,
    /one\.ts:2: const beta/,
  );
  assert.match((await run("search_files", { pattern: "nothing-here" })).content, /^No matches/);
  assert.equal((await run("search_files", { pattern: "(" })).isError, true);
  assert.equal((await run("search_files", { pattern: "x", path: "missing" })).isError, true);
  writeFileSync(join(folder, "many.txt"), "hit\n".repeat(500));
  const many = await run("search_files", { pattern: "hit", path: "many.txt" });
  assert.match(
    many.content,
    /^100 matches[\s\S]*\[first 100 matches; narrow the pattern or the path for the rest\]$/,
  );
});

test("an edit through a link changes the file it points at and leaves the link a link", async (t) => {
  const { folder, run } = world(t);
  const real = join(folder, "src/real.txt"),
    link = join(folder, "link.txt");
  writeFileSync(real, "one\ntwo\n");
  symlinkSync(real, link);
  assert.match(
    (await run("edit_file", { path: "link.txt", old_text: "two", new_text: "three" })).content,
    /replaced 1 occurrence/,
  );
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(real, "utf8"), "one\nthree\n");
  // A link that points nowhere is neither followed nor replaced by a new file.
  symlinkSync(join(folder, "gone.txt"), join(folder, "dangling.txt"));
  assert.equal(
    (await run("edit_file", { path: "dangling.txt", old_text: "", new_text: "x" })).isError,
    true,
  );
  assert.equal(
    (await run("edit_file", { path: "dangling.txt", old_text: "a", new_text: "x" })).isError,
    true,
  );
  assert.equal(lstatSync(join(folder, "dangling.txt")).isSymbolicLink(), true);
  assert.deepEqual(
    readdirSync(join(folder, "src")).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("edits of one file made at the same time are all kept, and a file that changed underneath is not overwritten", async (t) => {
  const { folder, run } = world(t);
  const file = join(folder, "src/many.txt");
  writeFileSync(file, Array.from({ length: 8 }, (_, i) => `value ${i}\n`).join(""));
  // Eight edits started together, one of them through a link to the same file.
  symlinkSync(file, join(folder, "alias.txt"));
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      run("edit_file", {
        path: i === 3 ? "alias.txt" : "src/many.txt",
        old_text: `value ${i}\n`,
        new_text: `changed ${i}\n`,
      }),
    ),
  );
  assert.ok(
    results.every((r) => !r.isError),
    JSON.stringify(results),
  );
  assert.equal(
    readFileSync(file, "utf8"),
    Array.from({ length: 8 }, (_, i) => `changed ${i}\n`).join(""),
  );
  // Two creations of the same new file: one wins, the other is told it exists and does not replace it.
  const created = await Promise.all(
    ["first", "second"].map((text) =>
      run("edit_file", { path: "src/new.txt", old_text: "", new_text: text }),
    ),
  );
  assert.equal(created.filter((r) => r.isError).length, 1);
  assert.match(created.find((r) => r.isError).content, /exists/);
  assert.ok(["first", "second"].includes(readFileSync(join(folder, "src/new.txt"), "utf8")));
  assert.deepEqual(
    readdirSync(join(folder, "src")).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

test("a file that is not UTF-8 is refused by read and edit, unchanged, and skipped by search", async (t) => {
  const { folder, run } = world(t);
  const latin = join(folder, "src/latin1.txt"),
    bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x70, 0x6c, 0x61, 0x69, 0x6e, 0x0a]);
  writeFileSync(latin, bytes);
  assert.match((await run("read_file", { path: "src/latin1.txt" })).content, /not UTF-8 text/);
  const edit = await run("edit_file", {
    path: "src/latin1.txt",
    old_text: "plain",
    new_text: "changed",
  });
  assert.equal(edit.isError, true);
  assert.match(edit.content, /not UTF-8 text/);
  assert.ok(readFileSync(latin).equals(bytes));
  writeFileSync(join(folder, "src/utf8.txt"), "plain café\n");
  const found = await run("search_files", { pattern: "plain" });
  assert.match(found.content, /utf8\.txt:1/);
  assert.doesNotMatch(found.content, /latin1/);
  // A byte-order mark and multi-byte text survive an edit byte for byte.
  const marked = join(folder, "src/bom.txt");
  writeFileSync(
    marked,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo wörld\n")]),
  );
  assert.equal(
    (await run("edit_file", { path: "src/bom.txt", old_text: "wörld", new_text: "there" })).isError,
    undefined,
  );
  assert.ok(
    readFileSync(marked).equals(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo there\n")]),
    ),
  );
});

test("a file that changed between the read and the write of an edit keeps the other change, and nothing is written", async (t) => {
  const { dir, folder } = world(t);
  const file = join(folder, "src/raced.txt");
  writeFileSync(file, "alpha\nbeta\n");
  let race = true;
  const tools = createFileTools({
    workspaceRoot: join(dir, "scratch"),
    beforeReplace: () => {
      if (race) writeFileSync(file, "alpha\nbeta\ngamma\n");
    },
  });
  const edit = (args) =>
    tools.edit_file.execute(
      { replace_all: false, ...args },
      { chatId: "chat-1", signal: new AbortController().signal, workspaceFolder: folder },
    );
  const refused = await edit({ path: "src/raced.txt", old_text: "beta", new_text: "BETA" });
  assert.equal(refused.isError, true);
  assert.match(refused.content, /changed while it was being edited/);
  assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\ngamma\n");
  assert.deepEqual(
    readdirSync(join(folder, "src")).filter((name) => name.endsWith(".tmp")),
    [],
  );
  race = false;
  assert.match(
    (await edit({ path: "src/raced.txt", old_text: "beta", new_text: "BETA" })).content,
    /replaced 1 occurrence/,
  );
  assert.equal(readFileSync(file, "utf8"), "alpha\nBETA\ngamma\n");
});

test("streaming read candidate is selectable and reconstructs exact UTF-8 across pages", async (t) => {
  const { folder, registry, bindings, run } = world(t);
  const candidate = registry
    .snapshot({ read_file: "mac-files@2" })
    .find((b) => b.definition.name === "read_file");
  assert.equal(bindings.read_file.version, "1");
  assert.ok(candidate.definition.inputSchema.properties.cursor);
  assert.throws(() => candidate.parse({ path: "a", cursor: "x", limit: 1 }), /replaces/);
  const execute = async (args) =>
    candidate.execute(candidate.parse(args), {
      chatId: "chat-1",
      workspaceFolder: folder,
      signal: new AbortController().signal,
    });
  const original = "\ufeffstart\r\n" + '😀"\\'.repeat(6000) + "\r\nend";
  writeFileSync(join(folder, "stream.txt"), original);
  let cursor,
    assembled = "",
    pages = 0,
    partial = false;
  do {
    const result = await execute({ path: "stream.txt", ...(cursor ? { cursor } : { limit: 2 }) });
    assert.equal(result.isError, undefined);
    assert.ok(result.content.length <= 16000);
    const page = JSON.parse(result.content);
    pages++;
    cursor = page.next_cursor;
    assert.deepEqual(Object.keys(page), ["path", "next_cursor", "lines"]);
    if (cursor) assert.ok(cursor.length < 100);
    for (const item of page.lines)
      if (item.partial) assert.deepEqual(Object.keys(item), ["line", "partial", "text"]);
    partial ||= page.lines.some((line) => line.partial);
    assembled += page.lines.map((line) => line.text).join("");
  } while (cursor);
  assert.ok(pages > 1 && partial);
  assert.equal(assembled, original);
  const edit = await run("edit_file", {
    path: "stream.txt",
    old_text: "start\r\n",
    new_text: "changed\r\n",
  });
  assert.equal(edit.isError, undefined);
  assert.equal(
    readFileSync(join(folder, "stream.txt"), "utf8"),
    original.replace("start\r\n", "changed\r\n"),
  );
  const first = JSON.parse((await execute({ path: "stream.txt", limit: 1 })).content);
  assert.ok(first.next_cursor);
  writeFileSync(join(folder, "stream.txt"), "changed");
  assert.equal(
    JSON.parse((await execute({ path: "stream.txt", cursor: first.next_cursor })).content).error
      .code,
    "stale_cursor",
  );
  assert.equal(
    JSON.parse((await execute({ path: "other", cursor: first.next_cursor })).content).error.code,
    "stale_cursor",
  );
  assert.equal(JSON.parse((await execute({ path: "missing" })).content).error.code, "not_found");
  assert.equal(
    JSON.parse((await execute({ path: "src" })).content).error.code,
    "invalid_path_type",
  );
  assert.equal(
    JSON.parse((await execute({ path: "stream.txt", offset: 2 })).content).error.code,
    "past_end",
  );
  writeFileSync(join(folder, "bad"), Buffer.from([0x61, 0x0a, 0xff]));
  assert.equal(
    JSON.parse((await execute({ path: "bad", offset: 2 })).content).error.code,
    "invalid_text",
  );
  writeFileSync(join(folder, "empty"), "");
  assert.deepEqual(JSON.parse((await execute({ path: "empty" })).content).lines, []);
});

test("streaming read handles large files, deep offsets and cancellation", async (t) => {
  const { folder, registry } = world(t);
  const candidate = registry
    .snapshot({ read_file: "mac-files@2" })
    .find((b) => b.definition.name === "read_file");
  const run = (args, signal = new AbortController().signal) =>
    candidate.execute(candidate.parse(args), { chatId: "chat-1", workspaceFolder: folder, signal });
  writeFileSync(join(folder, "large"), "a".repeat(2 * 1024 * 1024 + 1) + "\nlast\n");
  const deep = JSON.parse((await run({ path: "large", offset: 2 })).content);
  assert.deepEqual(deep.lines, [{ line: 2, text: "last\n" }]);
  assert.equal(deep.next_cursor, null);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(run({ path: "large" }, abort.signal), /Cancel|abort/i);
});

test("search candidate distinguishes complete and bounded results and reports errors", async (t) => {
  const { folder, registry, bindings } = world(t);
  const candidate = registry
    .snapshot({ search_files: "mac-files@2" })
    .find((b) => b.definition.name === "search_files");
  assert.equal(bindings.search_files.version, "1");
  const run = async (args) =>
    candidate.execute(candidate.parse(args), {
      chatId: "chat-1",
      workspaceFolder: folder,
      signal: new AbortController().signal,
    });
  writeFileSync(join(folder, "unicode.txt"), "a".repeat(239) + "😀tail\n");
  const unicode = JSON.parse((await run({ pattern: "a", path: "unicode.txt" })).content);
  assert.equal(unicode.matches[0].excerpt, "a".repeat(239));
  assert.equal(unicode.matches[0].excerpt_truncated, true);
  writeFileSync(join(folder, "matches.txt"), "hit\n".repeat(99));
  let result = JSON.parse((await run({ pattern: "hit", path: "matches.txt" })).content);
  assert.equal(result.status, "complete");
  assert.equal(result.matches.length, 99);
  writeFileSync(join(folder, "matches.txt"), "hit\n".repeat(100));
  result = JSON.parse((await run({ pattern: "hit", path: "matches.txt" })).content);
  assert.equal(result.status, "complete");
  assert.equal(result.matches.length, 100);
  writeFileSync(join(folder, "matches.txt"), "hit\n".repeat(101));
  result = JSON.parse((await run({ pattern: "hit", path: "matches.txt" })).content);
  assert.equal(result.status, "partial");
  assert.equal(result.reason, "match_limit");
  assert.match(result.next_step, /Narrow/);
  result = JSON.parse((await run({ pattern: "absent", path: "matches.txt" })).content);
  assert.equal(result.status, "complete");
  assert.deepEqual(result.matches, []);
  assert.equal(JSON.parse((await run({ pattern: "(" })).content).error.code, "invalid_pattern");
  assert.equal(
    JSON.parse((await run({ pattern: "x", path: "missing" })).content).error.code,
    "not_found",
  );
  const many = join(folder, "many");
  mkdirSync(many);
  for (let i = 0; i < 5001; i++) writeFileSync(join(many, String(i).padStart(5, "0")), "none");
  result = JSON.parse((await run({ pattern: "absent", path: "many" })).content);
  assert.equal(result.status, "partial");
  assert.equal(result.reason, "file_limit");
  assert.deepEqual(result.matches, []);
});

test("contract version lookup rejects inherited and empty names", async (t) => {
  const { registry } = world(t);
  for (const contractVersion of ["", "toString", "__proto__"]) {
    assert.throws(
      () =>
        registry.register("read_file", { id: "bad", version: "1", contractVersion, execute() {} }),
      /Unknown contract version/,
    );
  }
});

test("streaming read rejects a FIFO without waiting for a writer", async (t) => {
  const { folder, registry } = world(t);
  const candidate = registry
    .snapshot({ read_file: "mac-files@2" })
    .find((b) => b.definition.name === "read_file");
  execFileSync("mkfifo", [join(folder, "fifo")]);
  const result = await candidate.execute(candidate.parse({ path: "fifo" }), {
    chatId: "chat-1",
    workspaceFolder: folder,
    signal: new AbortController().signal,
  });
  assert.equal(JSON.parse(result.content).error.code, "invalid_path_type");
});

test("deep offset validates chunk boundaries and only the scanned prefix", async (t) => {
  const { folder, registry } = world(t);
  const candidate = registry
    .snapshot({ read_file: "mac-files@2" })
    .find((b) => b.definition.name === "read_file");
  const run = (args) =>
    candidate.execute(candidate.parse(args), {
      chatId: "chat-1",
      workspaceFolder: folder,
      signal: new AbortController().signal,
    });
  const file = join(folder, "prefix");
  writeFileSync(
    file,
    Buffer.concat([Buffer.from("a".repeat(65535) + "😀\nselected\n"), Buffer.from([0xff])]),
  );
  const page = JSON.parse((await run({ path: "prefix", offset: 2, limit: 1 })).content);
  assert.deepEqual(page.lines, [{ line: 2, text: "selected\n" }]);
  assert.equal(
    JSON.parse((await run({ path: "prefix", offset: 3 })).content).error.code,
    "invalid_text",
  );
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from("a".repeat(65535)),
      Buffer.from([0xc3, 0x28, 10]),
      Buffer.from("selected"),
    ]),
  );
  assert.equal(
    JSON.parse((await run({ path: "prefix", offset: 2 })).content).error.code,
    "invalid_text",
  );
  writeFileSync(file, Buffer.from([0x61, 0, 10, 0x62]));
  assert.equal(
    JSON.parse((await run({ path: "prefix", offset: 2 })).content).error.code,
    "invalid_text",
  );
});
