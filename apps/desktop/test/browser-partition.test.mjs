import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_DEV_PARTITION, BROWSER_PARTITION, browserPartition } from "../src/browser.ts";
import { localPartition } from "../src/browser-local.ts";
import { previewPartition } from "../src/html-preview.ts";

// The Browser's cookies are encrypted at rest in the packaged app and not in a run from source, so the two keep them in different
// partitions. `process.defaultApp` tells them apart (`app.isPackaged` does not: the installed app's executable is still named Electron).
const desktop = join(import.meta.dirname, "..");

test("a run from source gets its own partition and the packaged app keeps the one it has always had", () => {
  assert.equal(BROWSER_PARTITION, "persist:jai-browser");
  assert.equal(BROWSER_DEV_PARTITION, "persist:jai-browser-dev");
  // `electron .` sets process.defaultApp to true; a packaged app leaves it undefined, never false.
  assert.equal(browserPartition(true), "persist:jai-browser-dev");
  assert.equal(browserPartition(undefined), "persist:jai-browser");
  assert.equal(browserPartition(false), "persist:jai-browser");
  // Both are on disk (a name without persist: is memory only), and they are two names.
  for (const name of [BROWSER_PARTITION, BROWSER_DEV_PARTITION]) assert.match(name, /^persist:/);
  assert.notEqual(BROWSER_PARTITION, BROWSER_DEV_PARTITION);
});

test("main.ts chooses the partition once and gives it to the manager, the address list and the cookie import", async () => {
  const main = (await readFile(join(desktop, "src", "main.ts"), "utf8")).replace(/\/\/.*$/gm, "");
  assert.equal(main.match(/browserPartition\(/g)?.length, 1, "one place chooses");
  assert.match(main, /const partition = browserPartition\(process\.defaultApp\);/);
  assert.match(main, /createBrowserManager\(\{\s*partition,/);
  // One session over the partition, for the cookie import: it writes into the same store the pages use.
  assert.match(main, /const browserSession = session\.fromPartition\(partition\);/);
  assert.match(main, /cookies: browserSession\.cookies as unknown as ImportCookies/);
  // The address list is kept by partition, under the same name.
  assert.match(main, /createBrowserHistory\(\{[\s\S]{0,400}?\n\s+partition,/);
  // No other literal: the import takes the same name from here.
  assert.doesNotMatch(main, /persist:jai-browser/);
  assert.equal(
    main.match(/fromPartition\(/g)?.length,
    4,
    "the manager's getSession, the one session of the import, the HTML preview's own and the local pages' own",
  );
  // The preview's and the local pages' sessions are the others: never the Browser's, which holds cookies and has a network.
  assert.match(main, /session\.fromPartition\(previewPartition\)/);
  assert.match(main, /session\.fromPartition\(localPartition\)/);
  for (const other of [previewPartition, localPartition])
    for (const name of [BROWSER_PARTITION, BROWSER_DEV_PARTITION]) assert.notEqual(other, name);
  assert.notEqual(localPartition, previewPartition);
});

test("main.ts removes the copies a crash left of Chrome's cookies when the app is ready, and cancels an import when it quits or its window's page goes", async () => {
  const main = (await readFile(join(desktop, "src", "main.ts"), "utf8")).replace(/\/\/.*$/gm, "");
  // `start()` runs from whenReady: the sweep is in it, over the system temporary folder.
  assert.match(main, /\.whenReady\(\)\s*\.then\(start\)/);
  assert.match(main, /tmpRoot: tmpdir\(\)/);
  assert.match(main, /chromeCookies\.sweep\(\)/);
  assert.ok(
    main.indexOf("chromeCookies.sweep()") < main.indexOf("window = new BrowserWindow"),
    "before the window opens",
  );
  // before-quit cancels the import and waits for it, for no more than two seconds.
  const quit = main.slice(main.indexOf('app.on("before-quit"'));
  assert.match(quit, /cookieImport\?\.stop\(\)/);
  assert.match(quit, /withCap\([^;]*,\s*2000,?\s*\)/s);
  assert.match(quit, /Promise\.all\(\[[^\]]*importStopped[^\]]*\]\)/s);
  // The address list is written after the import has stopped, with its own two seconds.
  assert.match(
    quit,
    /importStopped\.then\(\(\) =>\s*withCap\(\s*Promise\.resolve\(browserHistory\?\.flush\(\)\)[^;]*?,\s*2000,\s*\)/,
  );
  // A reload or a crash of the window's page ends the sheet that was following an import: the import is cancelled with the views hidden.
  const gone = /watchMainPage\(window\.webContents, \(\) => \{([\s\S]*?)\}\);/.exec(main);
  assert.ok(gone, "main.ts watches the window's page");
  assert.match(gone[1], /browserManager\?\.hideViews\(\)/);
  assert.match(gone[1], /cookieImport\?\.cancel\(\)/);
  // The Keychain is asked only through the runner, with the real spawn, and the log line names no site.
  assert.match(main, /keychain: createSecurityRunner\(spawn, process\.env\)/);
});
