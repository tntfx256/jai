import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  rm,
  readFile,
  realpath,
  rename,
  chmod,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bindPdfWorker,
  createFiles,
  createPdfAssets,
  findGitBinary,
  limits,
  pdfWorkerPolicy,
  registerFilesIpc,
} from "../src/files-ipc.ts";
import { parseGitStatus } from "../src/files-git.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** A chat whose folder is `folder`, and one that has none. */
const filesFor = (folder, extra = {}) =>
  createFiles({ resolveFolder: (id) => (id === "chat" ? folder : null), ...extra });

async function folder(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a listing puts folders first, sorts names naturally, hides .git and .DS_Store and shows node_modules", async (t) => {
  const root = await folder(t);
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "node_modules"));
  await mkdir(join(root, "b-dir"));
  await writeFile(join(root, ".DS_Store"), "x");
  await writeFile(join(root, "file10.txt"), "x");
  await writeFile(join(root, "file2.txt"), "x");
  await writeFile(join(root, ".env"), "x");
  const answer = await filesFor(root).list("chat", "");
  assert.equal(answer.ok, true);
  assert.deepEqual(
    answer.entries.map((entry) => entry.name),
    ["b-dir", "node_modules", ".env", "file2.txt", "file10.txt"],
  );
  assert.equal(answer.more, false);
});

test("a listing stops at its entry limit and says there is more", async (t) => {
  const root = await folder(t);
  for (let i = 0; i < 12; i++) await writeFile(join(root, `f${i}.txt`), "x");
  const saved = limits.entries;
  limits.entries = 5;
  try {
    const answer = await filesFor(root).list("chat", "");
    assert.equal(answer.entries.length, 5);
    assert.equal(answer.more, true);
  } finally {
    limits.entries = saved;
  }
});

test("no folder, an unknown chat, a missing folder and a bad chat id are answered, not thrown", async (t) => {
  const root = await folder(t);
  const files = filesFor(join(root, "gone"));
  assert.deepEqual(await files.list("chat", ""), { ok: false, code: "missing" });
  assert.deepEqual(await files.list("other", ""), { ok: false, code: "no-folder" });
  assert.deepEqual(await files.list(42, ""), { ok: false, code: "refused" });
  assert.deepEqual(await files.list("", ""), { ok: false, code: "refused" });
  assert.deepEqual(await files.read("chat", "x"), { ok: false, code: "missing" });
});

test("a path that leaves the root is refused: .., an absolute path, a NUL, a very long path, a link to outside", async (t) => {
  const root = await folder(t);
  const outside = await folder(t);
  await writeFile(join(outside, "secret.txt"), "secret");
  await mkdir(join(root, "sub"));
  await writeFile(join(root, "sub", "inside.txt"), "inside");
  await symlink(outside, join(root, "out-link"));
  await symlink(join(outside, "secret.txt"), join(root, "secret-link.txt"));
  await symlink(join(root, "sub"), join(root, "in-link"));
  const files = filesFor(root);
  for (const bad of [
    "../secret.txt",
    "sub/../../x",
    join(outside, "secret.txt"),
    "a\0b",
    "x".repeat(2000),
  ]) {
    assert.deepEqual(
      await files.read("chat", bad),
      { ok: false, code: "refused" },
      bad.slice(0, 20),
    );
    assert.deepEqual(
      await files.list("chat", bad),
      { ok: false, code: "refused" },
      bad.slice(0, 20),
    );
  }
  assert.deepEqual(await files.read("chat", "secret-link.txt"), { ok: false, code: "refused" });
  assert.deepEqual(await files.list("chat", "out-link"), { ok: false, code: "refused" });
  assert.deepEqual(await files.read("chat", "out-link/secret.txt"), { ok: false, code: "refused" });
  // A link that stays inside the root works, and a link to outside is not listed.
  const inside = await files.read("chat", "in-link/inside.txt");
  assert.equal(inside.ok, true);
  assert.equal(inside.text, "inside");
  const names = (await files.list("chat", "")).entries.map((entry) => entry.name);
  assert.ok(names.includes("in-link"));
  assert.ok(!names.includes("out-link"));
  assert.ok(!names.includes("secret-link.txt"));
  assert.equal(
    (await files.list("chat", "")).entries.find((entry) => entry.name === "in-link").link,
    true,
  );
});

test("a file's text, markdown, image and PDF come back with their kind, and Open only where the app would open it", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "a.ts"), "export const a = 1;\n");
  await writeFile(join(root, "notes.md"), "# Title\n");
  await writeFile(join(root, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(root, "doc.pdf"), Buffer.from("%PDF-1.7\n"));
  await writeFile(join(root, "run.sh"), "echo hi\n");
  await writeFile(join(root, "noext"), "plain\n");
  const files = filesFor(root);
  const ts = await files.read("chat", "a.ts");
  assert.deepEqual([ts.kind, ts.text, ts.open], ["text", "export const a = 1;\n", true]);
  const md = await files.read("chat", "notes.md");
  assert.deepEqual([md.kind, md.text], ["markdown", "# Title\n"]);
  const png = await files.read("chat", "pic.png");
  assert.deepEqual(
    [png.kind, png.mime, [...png.bytes]],
    ["image", "image/png", [0x89, 0x50, 0x4e, 0x47]],
  );
  const pdf = await files.read("chat", "doc.pdf");
  assert.deepEqual([pdf.kind, pdf.mime], ["pdf", "application/pdf"]);
  assert.equal((await files.read("chat", "run.sh")).open, false);
  assert.equal((await files.read("chat", "noext")).open, false);
  assert.equal((await files.read("chat", "noext")).text, "plain\n");
});

test("text is judged on the whole file: a character at the old 8 KB cut is text, a NUL or bad UTF-8 is binary", async (t) => {
  const root = await folder(t);
  // A two-byte character that straddles byte 8192.
  await writeFile(
    join(root, "edge.txt"),
    Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from("é"), Buffer.from("tail")]),
  );
  await writeFile(join(root, "nul.txt"), Buffer.from([0x61, 0, 0x62]));
  await writeFile(join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await writeFile(join(root, "blob.bin"), Buffer.from([1, 2, 3, 0]));
  const files = filesFor(root);
  const edge = await files.read("chat", "edge.txt");
  assert.equal(edge.kind, "text");
  assert.ok(edge.text.endsWith("étail"));
  for (const name of ["nul.txt", "latin1.txt"]) {
    const answer = await files.read("chat", name);
    assert.deepEqual([answer.kind, answer.reason], ["other", "binary"], name);
  }
  assert.deepEqual(
    [(await files.read("chat", "blob.bin")).kind, (await files.read("chat", "blob.bin")).reason],
    ["other", "unsupported"],
  );
});

test("a file over its cap is answered with its size and no bytes", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "big.txt"), Buffer.alloc(100, 0x61));
  await writeFile(join(root, "big.png"), Buffer.alloc(100, 1));
  const saved = { ...limits };
  limits.text = 50;
  limits.image = 50;
  try {
    const files = filesFor(root);
    const text = await files.read("chat", "big.txt");
    assert.deepEqual(
      [text.ok, text.kind, text.reason, text.size],
      [true, "other", "too-large", 100],
    );
    assert.equal(text.text, undefined);
    const image = await files.read("chat", "big.png");
    assert.deepEqual([image.kind, image.reason], ["image", "too-large"]);
    assert.equal(image.bytes, undefined);
  } finally {
    Object.assign(limits, saved);
  }
});

test("a folder, a pipe and a missing file are not read", async (t) => {
  const root = await folder(t);
  await mkdir(join(root, "dir"));
  execFileSync("mkfifo", [join(root, "pipe")]);
  const files = filesFor(root);
  assert.deepEqual(await files.read("chat", "dir"), { ok: false, code: "refused" });
  assert.deepEqual(await files.read("chat", "pipe"), { ok: false, code: "refused" });
  assert.deepEqual(await files.read("chat", "nothing.txt"), { ok: false, code: "gone" });
  assert.deepEqual(await files.read("chat", ""), { ok: false, code: "refused" });
});

test("an unreadable file is answered, not thrown", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "locked.txt"), "x");
  await chmod(join(root, "locked.txt"), 0o000);
  t.after(() => chmod(join(root, "locked.txt"), 0o600).catch(() => {}));
  if (process.getuid?.() === 0) return t.skip("root reads anything");
  assert.deepEqual(await filesFor(root).read("chat", "locked.txt"), {
    ok: false,
    code: "unreadable",
  });
});

test("the module reads only: no write call, no synchronous call, and its own calls are list, read, search and git", async () => {
  const source = await readFile(join(here, "..", "src", "files-ipc.ts"), "utf8");
  assert.doesNotMatch(source, /\b\w+Sync\b/, "no *Sync call");
  assert.doesNotMatch(
    source,
    /\b(writeFile|appendFile|unlink|rmdir|rename|mkdir|copyFile|truncate|chmod|chown|utimes)\b\s*\(/,
  );
  assert.doesNotMatch(source, /\bfs\.rm\b|\brm\(/);
  assert.deepEqual(Object.keys(filesFor("/nope")).sort(), [
    "cancelAllGit",
    "cancelGit",
    "clearSearch",
    "gitStatus",
    "limits",
    "list",
    "read",
    "readPath",
    "realPath",
    "search",
    "stamp",
    "stampPath",
  ]);
});

test("every call the page makes checks its sender, and the unknown sender gets an error", async () => {
  const handlers = new Map();
  const files = filesFor("/nope");
  registerFilesIpc(
    { handle: (channel, listener) => handlers.set(channel, listener) },
    files,
    (event) => event.sender === "main",
  );
  assert.deepEqual([...handlers.keys()].sort(), [
    "jai:files-git-cancel",
    "jai:files-git-status",
    "jai:files-list",
    "jai:files-read",
    "jai:files-read-path",
    "jai:files-search",
    "jai:files-stamp",
    "jai:files-stamp-path",
  ]);
  for (const [channel, listener] of handlers)
    assert.throws(() => listener({ sender: "other" }, "chat", ""), /Not allowed/, channel);
  assert.deepEqual(await handlers.get("jai:files-list")({ sender: "main" }, "chat", ""), {
    ok: false,
    code: "missing",
  });
});

test("a linked file is read by its absolute path with the same limits, and only an existing file", async (t) => {
  const root = await folder(t);
  await writeFile(join(root, "linked.md"), "# hi");
  const files = filesFor("/nope");
  const answer = await files.readPath(join(root, "linked.md"));
  assert.deepEqual([answer.ok, answer.kind, answer.text], [true, "markdown", "# hi"]);
  assert.deepEqual(await files.readPath(join(root, "none.md")), { ok: false, code: "gone" });
  for (const bad of ["linked.md", 42, "/a\0b", "/" + "x".repeat(5000)])
    assert.deepEqual(await files.readPath(bad), { ok: false, code: "refused" }, String(bad));
  assert.equal((await files.readPath(root)).ok, false, "a folder is not read");
});

test("a file's stamp is the one its read carries, the same while it is unchanged, and different once it is written, replaced or resized", async (t) => {
  const root = await folder(t);
  const file = join(root, "notes.md");
  await writeFile(file, "one");
  const files = filesFor(root);
  const read = await files.read("chat", "notes.md");
  assert.equal(typeof read.stamp, "string");
  assert.deepEqual(await files.stamp("chat", "notes.md"), { ok: true, stamp: read.stamp });
  assert.deepEqual(await files.stampPath(file), { ok: true, stamp: read.stamp });
  assert.equal((await files.read("chat", "notes.md")).stamp, read.stamp, "no change, no new stamp");
  // Written, with the same size and a later time.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(file, "two");
  const written = (await files.stamp("chat", "notes.md")).stamp;
  assert.notEqual(written, read.stamp);
  assert.equal((await files.read("chat", "notes.md")).stamp, written);
  // Replaced by a save that renames another file over it (the editor's way): another file, though the text is the same.
  await writeFile(join(root, "notes.tmp"), "two");
  await rename(join(root, "notes.tmp"), file);
  assert.notEqual((await files.stamp("chat", "notes.md")).stamp, written);
  // Resized.
  const replaced = (await files.stamp("chat", "notes.md")).stamp;
  await writeFile(file, "three");
  assert.notEqual((await files.stamp("chat", "notes.md")).stamp, replaced);
});

test("a stamp is checked as a read is: inside the folder, a file, and nothing else", async (t) => {
  const root = await folder(t);
  await mkdir(join(root, "dir"));
  await writeFile(join(root, "a.txt"), "x");
  const files = filesFor(root);
  // The same answer a read gives for it.
  assert.deepEqual(await files.stamp("chat", "none.txt"), await files.read("chat", "none.txt"));
  assert.deepEqual(await files.stampPath(join(root, "none.txt")), { ok: false, code: "gone" });
  assert.equal((await files.stamp("chat", "dir")).ok, false, "a folder has none");
  for (const bad of ["", "../a.txt", "/etc/hosts", "a\0b", 42])
    assert.equal((await files.stamp("chat", bad)).ok, false, String(bad));
  for (const bad of ["a.txt", 42, "/a\0b", "/" + "x".repeat(5000)])
    assert.deepEqual(await files.stampPath(bad), { ok: false, code: "refused" }, String(bad));
  assert.deepEqual(await filesFor("/nope").stamp("none", "a.txt"), {
    ok: false,
    code: "no-folder",
  });
});

// ---- git ----

test("the porcelain v2 parser reads every record kind, spaces, renames and the folder's prefix", () => {
  const out = [
    "1 .M N... 100644 100644 100644 aaaa bbbb apps/desktop/a b.ts",
    "1 A. N... 000000 100644 100644 0000 cccc apps/desktop/new.ts",
    "1 .D N... 100644 100644 000000 dddd dddd apps/desktop/gone.ts",
    "2 R. N... 100644 100644 100644 eeee ffff R100 apps/desktop/renamed.ts",
    "apps/desktop/old.ts",
    "u UU N... 100644 100644 100644 100644 1 2 3 apps/desktop/conflict.ts",
    "? apps/desktop/untracked.txt",
    "? apps/desktop/newdir/",
    "! apps/desktop/node_modules/",
    "1 .M N... 100644 100644 100644 aaaa bbbb elsewhere/file.ts",
    "",
  ].join("\0");
  assert.deepEqual(parseGitStatus(out, "apps/desktop/"), {
    "a b.ts": "modified",
    "new.ts": "added",
    "gone.ts": "deleted",
    "renamed.ts": "renamed",
    "conflict.ts": "conflicted",
    "untracked.txt": "untracked",
    "newdir/": "untracked",
    "node_modules/": "ignored",
  });
  assert.deepEqual(parseGitStatus("? top.txt\0", ""), { "top.txt": "untracked" });
  assert.deepEqual(parseGitStatus("", ""), {});
});

const git = await findGitBinary();
const havingGit = git ? {} : { skip: "no git binary that avoids the Xcode installer" };

function sh(cwd, ...args) {
  return execFileSync(git, args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}

test(
  "a real repository: colours for a subfolder come back relative to it, and a submodule is not listed as dirty content",
  havingGit,
  async (t) => {
    const root = await folder(t);
    sh(root, "init", "-q", "-b", "main");
    sh(root, "config", "user.email", "t@example.com");
    sh(root, "config", "user.name", "t");
    await mkdir(join(root, "pkg"));
    await writeFile(join(root, ".gitignore"), "ignored.log\npkg/build/\n");
    await writeFile(join(root, "pkg", "kept.txt"), "1");
    await writeFile(join(root, "pkg", "edit.txt"), "1");
    await writeFile(join(root, "top.txt"), "1");
    sh(root, "add", ".");
    sh(root, "commit", "-q", "-m", "first");
    await writeFile(join(root, "pkg", "edit.txt"), "2");
    await writeFile(join(root, "pkg", "fresh.txt"), "1");
    await writeFile(join(root, "top.txt"), "2");
    await mkdir(join(root, "pkg", "build"));
    await writeFile(join(root, "pkg", "build", "out.js"), "x");
    await mkdir(join(root, "pkg", "newdir"));
    await writeFile(join(root, "pkg", "newdir", "a.txt"), "x");
    const files = createFiles({
      resolveFolder: (id) => (id === "chat" ? join(root, "pkg") : null),
    });
    const answer = await files.gitStatus("chat", { fresh: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(answer.status, {
      "edit.txt": "modified",
      "fresh.txt": "untracked",
      "build/": "ignored",
      "newdir/": "untracked",
    });
    assert.equal(answer.status["top.txt"], undefined, "a change outside the folder is not in it");
  },
);

test("a repository's fsmonitor program is not run by a status", havingGit, async (t) => {
  const root = await folder(t);
  sh(root, "init", "-q", "-b", "main");
  const marker = join(root, "..", `fsmonitor-ran-${Date.now()}`);
  t.after(() => rm(marker, { force: true }));
  const hook = join(root, "hook.sh");
  await writeFile(hook, `#!/bin/sh\ntouch "${marker}"\nprintf 'x\\0'\n`);
  await chmod(hook, 0o755);
  sh(root, "config", "core.fsmonitor", hook);
  await writeFile(join(root, "a.txt"), "1");
  const answer = await createFiles({ resolveFolder: () => root }).gitStatus("chat", {
    fresh: true,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(existsSync(marker), false, "the fsmonitor hook did not run");
  // The check can fail: the same repository, asked with plain `git status`, does run the hook.
  sh(root, "status");
  assert.equal(existsSync(marker), true, "plain git status runs the configured fsmonitor hook");
});

test(
  "not a repository, and a folder with no git on this Mac, are answered without an error",
  havingGit,
  async (t) => {
    const root = await folder(t);
    const files = createFiles({ resolveFolder: () => root });
    assert.deepEqual(await files.gitStatus("chat", { fresh: true }), {
      ok: false,
      code: "no-repo",
    });
    const none = createFiles({ resolveFolder: () => root, findGit: () => null });
    assert.deepEqual(await none.gitStatus("chat", { fresh: true }), { ok: false, code: "no-git" });
  },
);

/** A fake `git`: what spawn returns, with its stdout and its end under the test's hand. */
function fakeGit() {
  const runs = [];
  const spawnGit = (_binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.pid = undefined;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    const run = {
      args,
      options,
      child,
      finish: (out = "", code = 0) => {
        if (out) child.stdout.emit("data", Buffer.from(out));
        child.emit("close", code);
      },
    };
    runs.push(run);
    // The first call of a status is the work-tree check.
    if (args.includes("rev-parse")) queueMicrotask(() => run.finish("true\n\n"));
    return child;
  };
  return { spawnGit, runs, status: () => runs.filter((run) => run.args.includes("status")) };
}

async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "waited too long");
}

test("a second request for the same root shares the first run, and the answer is kept for two seconds, not past a fresh request", async (t) => {
  const root = await folder(t);
  const fake = fakeGit();
  let clock = 1_000;
  const files = createFiles({
    resolveFolder: () => root,
    findGit: () => "/fake/git",
    spawnGit: fake.spawnGit,
    now: () => clock,
  });
  const first = files.gitStatus("chat");
  const second = files.gitStatus("chat");
  await until(() => fake.status().length === 1);
  fake.status()[0].finish("? a.txt\0");
  const [a, b] = await Promise.all([first, second]);
  assert.equal(fake.status().length, 1, "one status run for two requests");
  assert.deepEqual(a, b);
  assert.deepEqual(a.status, { "a.txt": "untracked" });
  clock += 1_000;
  await files.gitStatus("chat");
  assert.equal(fake.status().length, 1, "inside two seconds: from the cache");
  clock += 1_500;
  const third = files.gitStatus("chat");
  await until(() => fake.status().length === 2);
  fake.status()[1].finish("");
  await third;
  const fourth = files.gitStatus("chat", { fresh: true });
  await until(() => fake.status().length === 3);
  fake.status()[2].finish("");
  await fourth;
  // A status runs with the fixed arguments, in the root, and with a clean environment.
  const { args, options } = fake.status()[0];
  assert.deepEqual(args.slice(0, 5), [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v2",
  ]);
  assert.ok(
    args.includes("--ignore-submodules=dirty") &&
      args.includes("--ignored=traditional") &&
      args.at(-1) === ".",
  );
  assert.equal(options.cwd, root);
  assert.equal(
    Object.keys(options.env).some((key) => key.startsWith("GIT_") && key !== "GIT_TERMINAL_PROMPT"),
    false,
  );
});

test("a run is killed only when its last waiter leaves, and a killed run leaves nothing in the cache", async (t) => {
  const root = await folder(t);
  const fake = fakeGit();
  const files = createFiles({
    resolveFolder: () => root,
    findGit: () => "/fake/git",
    spawnGit: fake.spawnGit,
  });
  const first = files.gitStatus("chat");
  const second = files.gitStatus("chat");
  await until(() => fake.status().length === 1);
  files.cancelGit("chat");
  assert.equal(fake.status()[0].child.killed, false, "one waiter left: it runs on");
  files.cancelGit("chat");
  assert.equal(fake.status()[0].child.killed, true, "the last one left: it is killed");
  assert.deepEqual(await first, { ok: false, code: "cancelled" });
  assert.deepEqual(await second, { ok: false, code: "cancelled" });
  const again = files.gitStatus("chat");
  await until(() => fake.status().length === 2);
  fake.status()[1].finish("");
  assert.equal((await again).ok, true, "nothing cancelled was cached");
});

test("a page that reloaded or an app that quits kills every run", async (t) => {
  const root = await folder(t);
  const fake = fakeGit();
  const files = createFiles({
    resolveFolder: () => root,
    findGit: () => "/fake/git",
    spawnGit: fake.spawnGit,
  });
  const running = files.gitStatus("chat");
  await until(() => fake.status().length === 1);
  files.cancelAllGit();
  assert.equal(fake.status()[0].child.killed, true);
  assert.deepEqual(await running, { ok: false, code: "cancelled" });
});

test("a status over the byte cap, and one that takes too long, show no colours", async (t) => {
  const root = await folder(t);
  const fake = fakeGit();
  const saved = { ...limits };
  limits.gitBytes = 64;
  try {
    const files = createFiles({
      resolveFolder: () => root,
      findGit: () => "/fake/git",
      spawnGit: fake.spawnGit,
    });
    const big = files.gitStatus("chat", { fresh: true });
    await until(() => fake.status().length === 1);
    fake.status()[0].finish("? " + "x".repeat(200) + "\0");
    assert.deepEqual(await big, { ok: false, code: "too-big" });
    limits.gitMs = 30;
    const slow = files.gitStatus("chat", { fresh: true });
    await until(() => fake.status().length === 2);
    assert.deepEqual(await slow, { ok: false, code: "too-slow" });
    assert.equal(fake.status()[1].child.killed, true);
  } finally {
    Object.assign(limits, saved);
  }
});

test("budget: a listing of the entry limit, and a read of the text cap, answer fast and leave the event loop free", async (t) => {
  const root = await folder(t);
  const count = process.env.JAI_PERF ? 50_000 : limits.entries;
  await mkdir(join(root, "big"));
  for (let at = 0; at < count; at += 500)
    await Promise.all(
      Array.from({ length: Math.min(500, count - at) }, (_, i) =>
        writeFile(join(root, "big", `f${String(at + i).padStart(6, "0")}.txt`), ""),
      ),
    );
  await writeFile(join(root, "big.txt"), "x".repeat(limits.text - 1));
  const files = filesFor(root);
  // A timer that ticks every 10 ms: the longest gap between ticks is how long the loop was held. Other work on the machine can hold it
  // too, so it is measured up to three times: work of ours that holds the loop does so every time.
  const measure = async () => {
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 10);
    try {
      const started = performance.now();
      const listed = await files.list("chat", "big");
      const read = await files.read("chat", "big.txt");
      const took = performance.now() - started;
      assert.equal(listed.ok, true);
      assert.equal(listed.entries.length, Math.min(count, limits.entries));
      assert.equal(read.ok, true);
      return { took, worst };
    } finally {
      clearInterval(timer);
    }
  };
  let { took, worst } = await measure();
  for (let again = 0; again < 2 && (took >= 3000 || worst >= 250); again++)
    ({ took, worst } = await measure());
  assert.ok(took < 3000, `a listing and a read took ${Math.round(took)} ms`);
  assert.ok(worst < 250, `the event loop was held for ${Math.round(worst)} ms`);
});

test("pdf.js's data files: a kind and a plain file name inside the app's folder, nothing else; the worker's policy header is set on its file only", async (t) => {
  const dir = await folder(t);
  await mkdir(join(dir, "cmaps"));
  await writeFile(join(dir, "cmaps", "a.bcmap"), "abc");
  await writeFile(join(dir, "secret.txt"), "no");
  const asset = createPdfAssets(dir);
  assert.equal(Buffer.from(await asset("cMapUrl", "a.bcmap")).toString(), "abc");
  for (const [kind, name] of [
    ["cMapUrl", "../secret.txt"],
    ["cMapUrl", "sub/a.bcmap"],
    ["cMapUrl", ".hidden"],
    ["cMapUrl", "missing.bcmap"],
    ["cMapUrl", 7],
    ["nothing", "a.bcmap"],
    [{}, "a.bcmap"],
  ])
    assert.equal(await asset(kind, name), null, `${kind} ${name}`);
  let seen;
  bindPdfWorker({
    webRequest: {
      onHeadersReceived: (filter, listener) => {
        seen = { filter, listener };
      },
    },
  });
  assert.deepEqual(seen.filter, { urls: ["file:///*/pdf.worker.mjs"] });
  let answer;
  seen.listener(
    {
      responseHeaders: {
        "content-security-policy": ["default-src *"],
        "Content-Type": ["text/javascript"],
      },
    },
    (response) => {
      answer = response;
    },
  );
  assert.deepEqual(answer.responseHeaders, {
    "Content-Type": ["text/javascript"],
    "Content-Security-Policy": [pdfWorkerPolicy],
  });
  assert.ok(
    !/unsafe-eval'/.test(pdfWorkerPolicy.replace("'wasm-unsafe-eval'", "")) &&
      /connect-src 'none'/.test(pdfWorkerPolicy),
  );
});

test(
  "a real git run that is cancelled ends as cancelled and is not cached",
  havingGit,
  async (t) => {
    const root = await folder(t);
    execFileSync(await findGitBinary(), ["init", "-q"], { cwd: root, stdio: "ignore" });
    const files = filesFor(root);
    const running = files.gitStatus("chat", { fresh: true });
    files.cancelGit("chat");
    const answer = await running;
    assert.deepEqual(answer, { ok: false, code: "cancelled" });
    // Nothing was kept: a status that is not fresh runs again and reads the repository.
    const again = await files.gitStatus("chat");
    assert.equal(again.ok, true);
  },
);

test("the @ search ranks names, skips what tools make and never follows a link out", async (t) => {
  const root = await folder(t);
  const outside = await folder(t);
  await writeFile(join(outside, "panes-secret.ts"), "x");
  await symlink(outside, join(root, "out-link"));
  await mkdir(join(root, "node_modules"));
  await writeFile(join(root, "node_modules", "panes.js"), "x");
  await mkdir(join(root, "src", "panes"), { recursive: true });
  await writeFile(join(root, "src", "InspectorPanes.tsx"), "x");
  await writeFile(join(root, "src", "panes", "index.ts"), "x");
  const files = filesFor(root);
  const answer = await files.search("chat", "panes");
  assert.deepEqual(answer, {
    ok: true,
    found: [
      { path: "src/panes", kind: "folder" },
      { path: "src/InspectorPanes.tsx", kind: "file" },
      { path: "src/panes/index.ts", kind: "file" },
    ],
  });
  assert.deepEqual(await files.search("chat", ""), { ok: true, found: [] });
  assert.deepEqual(await files.search("other", "a"), { ok: false, code: "no-folder" });
});
