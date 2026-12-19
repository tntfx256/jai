import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// What an agent is told of a download, against real Electron: it clicks a link, through the real manager, driver and CDP session. A
// download that is over when the click's outcome is written is told once, as saved, with the whole path; one that is still running is told
// as begun, and its end comes in the outcome of a later call. The files go to a folder of this test's own. Background only, no window.
test(
  "an agent's click on a link that downloads is told what became of the file, and where it is",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "jai-downloads-agent-"));
    try {
      const { result: r } = await runElectron({
        main: join(root, "test", "fixtures", "browser-downloads-agent-main.cjs"),
        bundles: {
          "browser.cjs": "src/browser.ts",
          "driver.cjs": "src/browser-driver.ts",
          "cdp.cjs": "src/browser-cdp.ts",
          "host.cjs": "src/browser-host.ts",
          "downloads.cjs": "src/browser-downloads.ts",
        },
        env: { JAI_TEST_DOWNLOADS: join(temp, "Downloads") },
        timeoutMs: 100_000,
      });
      assert.equal(r.error, undefined, JSON.stringify(r));
      const folder = join(temp, "Downloads");
      // Over when the outcome was written: told once, as saved, with the whole path, and not as begun.
      assert.equal(
        r.fast.outcome,
        `clicked [1 link "Get the report"] · same page · a download was saved to "${folder}/report.txt"`,
      );
      // Still running: told as begun, and the page is as it was (it is not left loading).
      assert.equal(
        r.slow.outcome,
        'clicked [2 link "Get the big one"] · same page · a download of "big.bin" started; the outcome of a later call says how it ended',
      );
      assert.match(r.slow.status, /^loaded /);
      assert.deepEqual(r.filesWhileRunning.includes("report.txt"), true);
      // Its end comes in the outcome of a later call, from before it, once.
      assert.equal(
        r.read.outcome,
        `read · before this call: a download was saved to "${folder}/big.bin"`,
      );
      assert.equal(r.again.outcome, "read");
      assert.deepEqual(r.files, ["big.bin", "report.txt"]);
      // The pane heard each end as well, in a person's words.
      assert.deepEqual(r.pane, [
        ["saved", "Saved “report.txt” to Downloads."],
        ["saved", "Saved “big.bin” to Downloads."],
      ]);
      assert.equal(r.url, true, "the page stayed where it was");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
