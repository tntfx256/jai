import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// What the address list keeps of real pages: the real manager and real web views against a local server, the real list over a real file in
// a temporary user-data folder. Nothing is shown and nothing takes the keyboard (test/fixtures/electron-background.cjs).
test(
  "the address list against real Electron: a page that loaded is kept once with its title; a failure, an error answer, a redirect hop and a reload are not; no secret reaches the file",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "jai-browser-history-"));
    try {
      const env = {};
      const openssl = spawnSync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(temp, "k.pem"),
        "-out",
        join(temp, "c.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ]);
      if (openssl.status === 0) {
        await writeFile(
          join(temp, "cert.json"),
          JSON.stringify({
            key: await readFile(join(temp, "k.pem"), "utf8"),
            cert: await readFile(join(temp, "c.pem"), "utf8"),
          }),
        );
        env.JAI_TEST_CERT = join(temp, "cert.json");
      }
      const { result } = await runElectron({
        main: join(root, "test", "fixtures", "browser-history-main.cjs"),
        bundles: { "browser.cjs": "src/browser.ts", "history.cjs": "src/browser-history.ts" },
        env,
        timeoutMs: 100_000,
      });
      assert.equal(result.error, undefined, result.error);
      assert.equal(result.fileError, undefined, "the file was read and written without a fault");

      const { file } = result;
      assert.equal(file.mode, "600");
      assert.equal(file.version, 1);
      assert.equal(file.partitions.length, 1);
      assert.deepEqual(file.leftovers, [], "the temporary file is gone");
      assert.equal(file.secret, false, "no secret reached the file");

      // What loaded, once, with its title; the title that came late replaced the one the page began with.
      const kept = Object.keys(file.entries).sort();
      assert.deepEqual(kept, [
        "/again",
        "/final?from=redirect",
        "/frag?x=1",
        "/late",
        "/notitle",
        "/ok",
        "/secret",
      ]);
      assert.equal(file.entries["/ok"].t, "Ok page");
      assert.equal(file.entries["/late"].t, "Later title");
      assert.equal(file.entries["/final?from=redirect"].t, "Final page");
      assert.equal(
        file.entries["/notitle"].t,
        "",
        "a page with no title has none: Chromium's own stand-in is not kept",
      );
      // The query that is plain stays, the fragment goes; the query with a token goes whole.
      assert.equal(file.entries["/secret"].v, 1);
      // Every one is one visit: three reloads are none.
      for (const [name, entry] of Object.entries(file.entries)) assert.equal(entry.v, 1, name);
      assert.deepEqual(result.found, ["/ok"], "and the list finds it by what is typed");
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
