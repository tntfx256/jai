import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundleInfo,
  checkDest,
  leftovers,
  parseArgs,
  quitRunning,
  replaceApp,
  runningFrom,
} from "../scripts/install-mac.mjs";

// A tiny ad-hoc signed app with its own bundle id, so nothing here can address JAI itself. Its executable is a real
// binary (a shell script would show up in ps as /bin/sh), which either exits on SIGTERM or ignores it.
const binaries = {};
function binary(dir, ignoreTerm) {
  const key = `${dir}:${ignoreTerm}`;
  if (binaries[key]) return binaries[key];
  const source = join(dir, `fake-${ignoreTerm}.c`),
    out = join(dir, `fake-${ignoreTerm}`);
  writeFileSync(
    source,
    `#include <signal.h>\n#include <unistd.h>\nint main(void){${ignoreTerm ? 'signal(SIGTERM, SIG_IGN);write(1,".",1);' : ""}for(;;) sleep(1);}\n`,
  );
  execFileSync("/usr/bin/cc", ["-o", out, source], { stdio: "pipe" });
  return (binaries[key] = out);
}
function fakeApp(dir, name, label, { ignoreTerm = false } = {}) {
  const app = join(dir, name);
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents/Resources"), { recursive: true });
  writeFileSync(
    join(app, "Contents/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.jai.install-test</string>
<key>CFBundleExecutable</key><string>FakeJAI</string>
<key>CFBundleName</key><string>FakeJAI</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`,
  );
  copyFileSync(binary(dir, ignoreTerm), join(app, "Contents/MacOS/FakeJAI"));
  chmodSync(join(app, "Contents/MacOS/FakeJAI"), 0o755);
  writeFileSync(join(app, "Contents/Resources/label.txt"), label);
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "pipe" });
  return app;
}
const marker = (app) => readFileSync(join(app, "Contents/Resources/label.txt"), "utf8");
const quiet = () => {};
const mac = { skip: process.platform !== "darwin" || !existsSync("/usr/bin/cc") };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-install-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test(
  "installs into a new folder and replaces an existing app, leaving nothing behind",
  mac,
  (t) => {
    const dir = setup(t),
      dest = join(dir, "Applications", "JAI.app");
    const v1 = fakeApp(dir, "v1.app", "one"),
      v2 = fakeApp(dir, "v2.app", "two");
    replaceApp(v1, dest, { log: quiet });
    assert.equal(marker(dest), "one");
    replaceApp(v2, dest, { log: quiet });
    assert.equal(marker(dest), "two");
    assert.deepEqual(leftovers(dest), []);
    assert.equal(bundleInfo(dest).id, "local.jai.install-test");
  },
);

test("a failed copy leaves the installed app untouched", mac, (t) => {
  const dir = setup(t),
    dest = join(dir, "JAI.app");
  replaceApp(fakeApp(dir, "v1.app", "one"), dest, { log: quiet });
  const tampered = fakeApp(dir, "bad.app", "bad");
  writeFileSync(join(tampered, "Contents/Resources/label.txt"), "tampered");
  assert.throws(() => replaceApp(tampered, dest, { log: quiet }), /was not changed/);
  assert.equal(marker(dest), "one");
  assert.deepEqual(leftovers(dest), []);
});

test("reports leftovers from an interrupted run", mac, (t) => {
  const dir = setup(t),
    dest = join(dir, "JAI.app");
  mkdirSync(`${dest}.installing-123`);
  mkdirSync(`${dest}.previous-456`);
  assert.deepEqual(
    leftovers(dest)
      .map((p) => p.slice(dir.length + 1))
      .sort(),
    ["JAI.app.installing-123", "JAI.app.previous-456"],
  );
});

test(
  "finds only the copy running from the destination and waits for it to quit",
  mac,
  async (t) => {
    const dir = setup(t),
      dest = join(dir, "JAI.app"),
      other = join(dir, "Other", "JAI.app");
    replaceApp(fakeApp(dir, "v1.app", "mine"), dest, { log: quiet });
    replaceApp(fakeApp(dir, "v1b.app", "theirs"), other, { log: quiet });
    const mine = spawn(join(dest, "Contents/MacOS/FakeJAI"), { stdio: "ignore" }),
      theirs = spawn(join(other, "Contents/MacOS/FakeJAI"), { stdio: "ignore" });
    t.after(() => {
      for (const child of [mine, theirs])
        try {
          child.kill("SIGKILL");
        } catch {}
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(runningFrom(dest, "FakeJAI"), [mine.pid]);
    await quitRunning([mine.pid], { log: quiet });
    assert.equal(mine.signalCode, "SIGTERM");
    assert.equal(theirs.exitCode, null);
  },
);

test("stops with a clear error, without killing, when the app will not quit", mac, async (t) => {
  const dir = setup(t),
    dest = join(dir, "JAI.app");
  replaceApp(fakeApp(dir, "v1.app", "stubborn", { ignoreTerm: true }), dest, { log: quiet });
  const child = spawn(join(dest, "Contents/MacOS/FakeJAI"), {
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  // It says so once it ignores the signal; a quit sent before that would end it.
  await once(child.stdout, "data");
  const lines = [];
  await assert.rejects(
    quitRunning([child.pid], { timeoutMs: 600, noticeMs: 200, log: (line) => lines.push(line) }),
    /did not quit within .*quit it yourself/,
  );
  assert.equal(
    lines.filter((line) => line.includes('"Quit JAI?"')).length,
    1,
    "the wait is explained, once",
  );
  assert.equal(child.exitCode, null);
  assert.ok(existsSync(dest));
});

test("parses flags and resolves relative paths against the directory the command ran in", () => {
  assert.deepEqual(
    parseArgs(["--", "--no-open", "--dest", "out/JAI.app", "--source", "/abs/My.app"], "/work"),
    { open: false, dest: "/work/out/JAI.app", source: "/abs/My.app" },
  );
  assert.equal(parseArgs([], "/work").open, true);
  assert.throws(() => parseArgs(["--dest"]), /needs a path/);
  assert.throws(() => parseArgs(["--dest", "--no-open", "--source", "/a/X.app"]), /needs a path/);
  assert.throws(() => parseArgs(["--dest", "/tmp/somewhere"]), /must be an \.app path/);
  assert.throws(() => parseArgs(["--force"]), /Unknown option/);
});

test(
  "a destination that cannot be moved aside is left as it was, with no staging copy",
  mac,
  (t) => {
    const dir = setup(t),
      dest = join(dir, "JAI.app");
    replaceApp(fakeApp(dir, "v1.app", "one"), dest, { log: quiet });
    const v2 = fakeApp(dir, "v2.app", "two");
    execFileSync("/usr/bin/chflags", ["uchg", dest]);
    try {
      assert.throws(() => replaceApp(v2, dest, { log: quiet }), /was not changed/);
      assert.equal(marker(dest), "one");
      assert.deepEqual(leftovers(dest), []);
    } finally {
      execFileSync("/usr/bin/chflags", ["nouchg", dest]);
    }
  },
);

test(
  "only replaces an app with the same bundle id, never a symlink or a plain folder",
  mac,
  (t) => {
    const dir = setup(t),
      source = fakeApp(dir, "v1.app", "one"),
      info = bundleInfo(source);
    checkDest(join(dir, "missing", "JAI.app"), info);
    replaceApp(source, join(dir, "JAI.app"), { log: quiet });
    checkDest(join(dir, "JAI.app"), info);
    symlinkSync(join(dir, "JAI.app"), join(dir, "Link.app"));
    assert.throws(() => checkDest(join(dir, "Link.app"), info), /is a symlink/);
    mkdirSync(join(dir, "Folder.app"));
    assert.throws(() => checkDest(join(dir, "Folder.app"), info), /is not an app/);
    assert.throws(
      () => checkDest(join(dir, "JAI.app"), { id: "local.other" }),
      /is a different app/,
    );
  },
);

test("finds the running copy when --dest is typed in another letter case", mac, async (t) => {
  const dir = setup(t),
    dest = join(dir, "JAI.app");
  replaceApp(fakeApp(dir, "v1.app", "mine"), dest, { log: quiet });
  const child = spawn(join(dest, "Contents/MacOS/FakeJAI"), { stdio: "ignore" });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(runningFrom(join(dir, "jai.app"), "FakeJAI"), [child.pid]);
});

test("refuses a dangling symlink as destination with a clear message", mac, (t) => {
  const dir = setup(t);
  symlinkSync(join(dir, "gone.app"), join(dir, "Dangling.app"));
  assert.throws(
    () => checkDest(join(dir, "Dangling.app"), { id: "local.jai.install-test" }),
    /is a symlink/,
  );
});

test("finds a copy started through a relative path", mac, async (t) => {
  const dir = setup(t),
    dest = join(dir, "JAI.app");
  replaceApp(fakeApp(dir, "v1.app", "mine"), dest, { log: quiet });
  const child = spawn("./JAI.app/Contents/MacOS/FakeJAI", { cwd: dir, stdio: "ignore" });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(runningFrom(dest, "FakeJAI"), [child.pid]);
});
