import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// A local HTML file typed into the Browser, under the real Electron: it loads as its file address, its script and assets work, and it reads
// nothing else on the Mac, reaches no server, and cannot leave for the web; a web page cannot reach it.

const index = `<!doctype html><meta charset="utf-8"><title>Local board</title><link rel="stylesheet" href="style.css">
<body><a id="next" href="other.html">next</a><script src="app.js"></script><script>
const tries = { "file:///etc/hosts": "", "/etc/hosts": "", "data.txt": "", ".hidden.js": "", "other.html": "", "sub/deep.css": "" };
Promise.all(Object.keys(tries).map((name) => fetch(name).then((answer) => (tries[name] = String(answer.status)), () => (tries[name] = "failed"))))
  .then(() => { window.read = tries; window.done = true; });
</script>`;

test(
  "against real Electron: a typed local HTML file opens, reads only what is beside it, and is cut off from the web both ways",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "jai-browser-local-")));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const site = join(temp, "site");
    await mkdir(join(site, "sub"), { recursive: true });
    await writeFile(join(site, "index.html"), index);
    await writeFile(
      join(site, "other.html"),
      "<!doctype html><title>Other page</title><p>other</p>",
    );
    await writeFile(join(site, "style.css"), "body { color: rgb(1, 2, 3) }");
    await writeFile(join(site, "app.js"), 'window.beside = "asset";');
    await writeFile(join(site, "data.txt"), "secret");
    await writeFile(join(site, ".hidden.js"), "1");
    await writeFile(join(site, "sub", "deep.css"), "p {}");
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "browser-local-main.cjs"),
      bundles: { "browser.cjs": "src/browser.ts", "local.cjs": "src/browser-local.ts" },
      env: { JAI_LOCAL_SITE: site, JAI_LOCAL_HOME: join(temp, "home") },
      timeoutMs: 100_000,
    });
    assert.equal(result.error, undefined, result.error);

    assert.equal(result.go, true);
    assert.deepEqual(result.first, { title: "Local board", security: "secure", page: "page" });
    assert.equal(result.origin, "jai-file: ?theme=dark #top");
    assert.equal(result.ran, "asset rgb(1, 2, 3)");
    assert.deepEqual(result.read, {
      "file:///etc/hosts": "failed",
      "/etc/hosts": "404",
      "data.txt": "404",
      ".hidden.js": "404",
      "other.html": "200",
      "sub/deep.css": "200",
    });

    // WebRTC reaches nothing, the page is in its own session, and the Browser's cookies are not its.
    assert.equal(result.peer, "started");
    assert.deepEqual(result.reached, []);
    assert.equal(result.ownSession, true);
    assert.equal(result.localCookies, 0);
    // Closed to save memory and reloaded: back in its own session. A typed address that redirects is followed, in the Browser's session.
    assert.equal(result.reloadedSession, true);
    assert.equal(result.webSession, true);

    // Its own scripts cannot take it to the web, and nothing it asked for reached the server.
    assert.match(result.afterLeave, /^file:\/\/.*\/index\.html\?theme=dark#top$/);
    assert.ok(result.notices.some((text) => /can’t open web addresses/.test(text)));
    assert.equal(result.other, "Other page");

    // A web page can neither frame a local page nor go to one.
    assert.equal(result.go2, true);
    assert.deepEqual(result.frames, []);
    assert.match(result.afterWeb, /^http:\/\/127\.0\.0\.1:\d+\/web$/);

    assert.deepEqual(result.blocked, {
      "data.txt": "blocked file:",
      site: "blocked file:",
      "missing.html": "blocked file:",
      hosts: "blocked file:",
    });
    assert.equal(result.views, false, "no view ever loads a file: page");
    assert.deepEqual(
      result.visits,
      ["/other", "/landed", "/web"],
      "the address list keeps the web pages only",
    );
    assert.deepEqual(result.hits, ["/other", "/hop", "/landed", "/web"]);
  },
);
