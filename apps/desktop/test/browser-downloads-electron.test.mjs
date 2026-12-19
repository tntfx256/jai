import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Downloads against real Electron: the real manager saves real files from a local server into a folder of this test's own (never the
// person's Downloads), through the same handler the app runs. Hidden, in the background, in a temporary user-data folder. The unit tests
// (browser.test.mjs, browser-agent.test.mjs, browser-downloads.test.mjs) hold the rules over fakes; this is what Chromium does with them.
test(
  "a download is saved to the folder it is given: the same name twice, two at once, a name that tries to leave, a broken transfer",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "jai-downloads-electron-"));
    try {
      // The folder is one level down, so a file that escaped it would be found in `temp` itself.
      const folder = join(temp, "Downloads");
      await mkdir(folder);
      const { result } = await runElectron({
        main: join(root, "test", "fixtures", "browser-downloads-main.cjs"),
        bundles: { "browser.cjs": "src/browser.ts", "downloads.cjs": "src/browser-downloads.ts" },
        env: { JAI_TEST_DOWNLOADS: folder, JAI_TEST_HOST: "downloads.test" },
        args: ["--host-resolver-rules=MAP downloads.test 127.0.0.1"],
        timeoutMs: 100_000,
      });
      assert.equal(result.error, undefined, JSON.stringify(result));
      const text = (name) => readFile(join(folder, name), "utf8");
      const saved = (name) => [["saved", `Saved “${name}” to Downloads.`]];

      // The same name twice: the second is name (1), and neither overwrote the other.
      assert.deepEqual(result.first, saved("report.txt"));
      assert.deepEqual(result.second, saved("report (1).txt"));
      assert.equal(await text("report.txt"), "first");
      assert.equal(await text("report (1).txt"), "second");

      // Two at the same moment (two tabs, both answers started before either ended): one name each.
      assert.deepEqual(result.together.map(([, said]) => said).sort(), [
        "Saved “together (1).txt” to Downloads.",
        "Saved “together.txt” to Downloads.",
      ]);
      assert.equal(await text("together.txt"), "together");
      assert.equal(await text("together (1).txt"), "together");

      // A name that goes up out of the folder (both ways a header can say it) is a file in the folder, and nothing is made above it.
      // Chromium already turns the slashes into underscores before the manager sees the name; the manager's own reduction is in the unit tests.
      assert.equal(result.suggested.includes("../../escaped.txt"), false);
      assert.deepEqual(result.up, saved("_.._escaped.txt"));
      assert.deepEqual(result.upStar, saved("_.._escaped-star.txt"));
      assert.equal(await text("_.._escaped.txt"), "up");
      assert.deepEqual(result.parent, ["Downloads"], "nothing was written beside the folder");

      // A transfer that breaks half way is said to have failed, and no file (not even half of one) is left in the folder.
      assert.deepEqual(result.broken, [["download", "“broken.bin” couldn’t be downloaded."]]);
      // A name that begins with a dash is a file of the folder like any other (and xattr was not asked to read it as an option).
      assert.deepEqual(result.dash, saved("-dash.txt"));
      assert.equal(await text("-dash.txt"), "dash");
      // A file that cannot be marked is not left in the folder, and is said to have failed, not saved.
      assert.deepEqual(result.unmarkable, [
        ["download", "“unmarkable.bin” couldn’t be downloaded."],
      ]);
      assert.equal(result.unmarkableLeft, false);
      assert.deepEqual(result.files, [
        "-dash.txt",
        "_.._escaped-star.txt",
        "_.._escaped.txt",
        "report (1).txt",
        "report.txt",
        "running.bin",
        "together (1).txt",
        "together.txt",
      ]);
      assert.deepEqual((await readdir(folder)).sort(), result.files);

      // The page is as it was: loaded, at its own address, no longer loading. And nothing opened: no window besides the hidden one.
      assert.deepEqual(result.page, { page: "page", loading: false, url: true });
      assert.equal(result.windows, 1);

      // The quarantine mark macOS puts on a file that came from the Internet (Gatekeeper asks before it is opened). Electron does not write it
      // for a file saved to a path (measured, 45.5: from a loopback address and from a host name that is not one), so the manager does,
      // with the app as the agent: on every file that is saved, as `xattr -p` reads it back.
      const mark = /^0081;([0-9a-f]+);JAI;[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
      for (const name of result.files) {
        assert.match(result.marks[name], mark, name);
        const seconds = Number.parseInt(mark.exec(result.marks[name])[1], 16);
        assert.ok(seconds >= result.startedAt && seconds <= result.endedAt, `${name}: ${seconds}`);
      }
      // Read again by the test itself, apart from the fixture (the folder is still there).
      for (const name of result.files)
        assert.match(
          execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", join(folder, name)], {
            encoding: "utf8",
          }).trim(),
          mark,
          name,
        );
      // A download that took a while ended as saved and marked: it was marked when it was whole, and
      // nothing was said of it until then.
      assert.equal(result.running.announcedMeanwhile, 0);
      assert.deepEqual(result.running.ended, saved("running.bin"));
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
