import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The rules are enforced by Electron, so this runs the real thing: the manager, bundled, drives real web views against a local server.
// It starts a hidden window in a temporary user-data folder. It never touches the app's own data.
test(
  "the browser manager against real Electron: partition, denials, popups, a download, navigation, certificates",
  {
    skip: skipReason,
    timeout: 120_000,
  },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "jai-browser-electron-"));
    try {
      // The folder this run's downloads go to: its own, never the person's.
      const env = { JAI_TEST_DOWNLOADS: join(temp, "downloads") };
      // A certificate that no one signed, for a page on this Mac.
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
      // Through the shared runner: the helper's guard (a window shown ends the run), no crash box, and a kill after the time limit.
      const { result } = await runElectron({
        main: join(root, "test", "fixtures", "browser-electron-main.cjs"),
        bundles: {
          "browser.cjs": "src/browser.ts",
          "host.cjs": "src/browser-host.ts",
          "downloads.cjs": "src/browser-downloads.ts",
        },
        env,
        timeoutMs: 100_000,
      });
      assert.equal(result.error, undefined, result.error);

      // The partition: a sign-in lives in the browser's own persistent partition and nowhere else.
      assert.equal(result.cookieInBrowserPartition, true);
      assert.equal(result.cookieInOtherPartition, false);
      assert.equal(result.cookieInDefaultSession, false);
      assert.equal(result.partitionOfView, true);
      assert.match(result.cookieSentByBrowser, /jai_test=one/);
      assert.equal(result.cookieSentByOther, '""');

      // A page has no node, no preload and no app API, and is refused everything it asks for.
      // Location, notifications and the camera may never answer in a hidden window without devices; none is ever granted. Screen sharing and the clipboard are refused outright.
      for (const asked of ["geolocation", "notification", "camera"])
        assert.notEqual(result.probe[asked], "granted", asked);
      assert.deepEqual(
        { ...result.probe, geolocation: undefined, notification: undefined, camera: undefined },
        {
          require: "undefined",
          process: "undefined",
          jai: "undefined",
          electron: "undefined",
          geolocation: undefined,
          notification: undefined,
          camera: undefined,
          screen: "denied",
          clipboard: "denied",
        },
      );

      // A download is saved to the folder it was given, and said so; the page stays as it was.
      assert.equal(result.downloadNotice, "Saved “setup.bin” to Downloads.");
      assert.equal(result.downloadedFile, "binary");
      assert.equal(result.stillOnPage, "page");
      assert.match(result.urlAfterDownload, /^http:\/\/127\.0\.0\.1:\d+\/$/);

      // A redirect to a file is never followed: Chromium refuses it, or the app's check does, with a notice or a failed page.
      assert.doesNotMatch(
        result.afterRedirect.url + result.afterRedirect.stateUrl,
        /^file:|\/etc\/hosts/,
      );
      assert.ok(
        result.afterRedirect.notice || result.afterRedirect.page === "failed",
        JSON.stringify(result.afterRedirect),
      );

      // A pop-up becomes the tab itself, no window; window.open("") is dropped.
      assert.match(result.popup.url, /\/popup$/, "held: the page stays");
      assert.equal(result.popup.windows, 1);
      assert.equal(result.popup.views, 1);
      assert.equal(result.popup.notice, true);
      assert.equal(result.blankWindow.windows, 1);

      // A file address is the Blocked page, and Go Back restores the page.
      assert.deepEqual(result.fileAddress, { ok: false, reason: "blocked", scheme: "file:" });
      assert.deepEqual(result.fileState, { page: "blocked", scheme: "file:" });

      // A bad certificate on this Mac opens; anywhere else, no way past it.
      if (openssl.status === 0) {
        assert.deepEqual(result.localCertificate, {
          page: "page",
          security: "secure",
          title: "Local secret, data",
        });
        assert.deepEqual(result.certificate, { page: "certificate", security: "certificate" });
        // A page elsewhere asking the server on this Mac: refused by the rule itself (each answer is there), before a page on this Mac
        // was accepted and after, so Chromium's remembered answer for the host is not lent to it.
        assert.equal(result.remoteReach, "reach:refused");
        assert.equal(result.remoteReachAfter, "reach:refused");
        const answers = result.certificateAnswers.map(
          (a) => `${a.path} ${a.isMainFrame ? "page" : "part"} ${a.accept ? "yes" : "no"}`,
        );
        assert.deepEqual(answers, [
          "127.0.0.1/data part no",
          "127.0.0.1/ page yes",
          "127.0.0.1/data part no",
          "badcert.test/ page no",
        ]);
      }

      // A PDF's viewer frame loads (the viewer is an extension of Chromium's, in a frame of the page), and nothing is refused on the way.
      assert.match(
        result.pdf.viewer ?? "",
        /^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\//,
      );
      assert.equal(result.pdf.blocked, 0);
      assert.equal(result.pdf.page, "page");

      // A closed tab is gone, view and all.
      assert.deepEqual(result.afterClose, { state: null, live: 0 });

      // The sixth page takes the place of the one shown longest ago: no view, the address stays, and asking it for its last still gives
      // what was taken (a window that is never shown paints nothing, so here that is null: only that it is the same, and not an error, is checked).
      assert.deepEqual(result.lifecycle.capped, {
        live: 5,
        evicted: true,
        page: "empty",
        url: result.lifecycle.capped.url,
        noView: true,
      });
      assert.match(result.lifecycle.capped.url, /\/\?m1$/);
      assert.equal(result.lifecycle.stillKept, true);
      // The processes the memory sweep asks about are real, and Electron's metrics know them.
      assert.equal(result.lifecycle.pids, true);
      assert.equal(result.lifecycle.bytes, true);
      // Reload behind a held view: the page loads while its view is hidden, is not closed any more, and is shown when the hold goes.
      assert.deepEqual(result.lifecycle.reload, {
        url: result.lifecycle.capped.url,
        visibleWhileHeld: false,
        visibleAfter: true,
        reviving: false,
        // The page commits at its own address and is still the closed page; its document is ready, and the pane may show its view; the
        // load ends later.
        trace: [
          ["did-navigate", true],
          ["dom-ready", false],
          ["did-stop-loading", false],
        ],
      });
      // Reloaded and stopped at once: the page is closed again, with its address and no view.
      assert.deepEqual(result.lifecycle.stopped.after, {
        evicted: true,
        reviving: false,
        sameAddress: true,
        page: "empty",
        noView: true,
      });
      // A reload that fails stays the reload of the closed page. The error page's document is ready (`dom-ready` is said for it too, and
      // is not the page), and its load ends: neither takes `reviving` away, so the pane keeps the last view for Try Again.
      assert.deepEqual(result.lifecycle.failed, {
        page: "failed",
        reviving: true,
        evicted: false,
        sameAddress: true,
        hasView: true,
        trace: [
          ["did-fail-load", true],
          ["dom-ready", true],
          ["did-stop-loading", true],
        ],
      });
      assert.deepEqual(result.lifecycle.tryAgain, { reviving: false, url: true });
      // A reload that ends before anything commits (an empty answer) puts the page back as it was, not as a tab with nothing in it.
      assert.deepEqual(result.lifecycle.aborted, {
        evicted: true,
        reviving: false,
        sameAddress: true,
        page: "empty",
        noView: true,
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
