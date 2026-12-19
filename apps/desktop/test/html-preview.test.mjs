import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHtmlPreviews, previewPartition } from "../src/html-preview.ts";

async function made(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "jai-html-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const folder = join(temp, "site");
  await mkdir(join(folder, "img"), { recursive: true });
  await writeFile(join(folder, "index.html"), "<p>hi</p>");
  await writeFile(join(folder, "img", "a.png"), "png");
  await writeFile(join(folder, "notes.txt"), "private");
  await writeFile(join(folder, "other.html"), "<p>another</p>");
  await mkdir(join(temp, "Downloads"));
  await writeFile(join(temp, "Downloads", "page.html"), "<p>loose</p>");
  await writeFile(join(temp, "Downloads", "photo.png"), "png");
  await writeFile(join(temp, "outside.js"), "1");
  await symlink(join(temp, "outside.js"), join(folder, "link.js"));
  const log = [];
  const session = {
    setProxy: async (config) => void log.push(config),
    protocol: { handle: (scheme) => log.push(scheme) },
    webRequest: { onBeforeRequest: (listener) => (session.before = listener) },
    setPermissionRequestHandler: (handler) => (session.permission = handler),
    setPermissionCheckHandler: (handler) => (session.check = handler),
    on: () => {},
  };
  return { folder, temp, log, session, previews: createHtmlPreviews(() => session, temp) };
}

test("a page is given its own file and the assets beside it, and nothing else", async (t) => {
  const { folder, previews } = await made(t);
  const address = await previews.address(join(folder, "index.html"));
  const base = address.slice(0, address.lastIndexOf("/") + 1);
  const get = async (name) => (await previews.serve({ url: base + name })).status;
  assert.equal(await get("index.html"), 200);
  assert.equal(await get("img/a.png"), 200);
  for (const name of [
    "other.html",
    "notes.txt",
    "link.js",
    "..%2Foutside.js",
    "%2e%2e/outside.js",
    "none.css",
    "",
  ])
    assert.equal(await get(name), 404, name);
  assert.equal((await previews.serve({ url: "jai-preview://other/index.html" })).status, 404);
  assert.equal(await previews.address(join(folder, "notes.txt")), null);
});

test("a page lying loose in Downloads or home has no neighbours", async (t) => {
  const { temp, previews } = await made(t);
  const address = await previews.address(join(temp, "Downloads", "page.html"));
  const base = address.slice(0, address.lastIndexOf("/") + 1);
  assert.equal((await previews.serve({ url: base + "page.html" })).status, 200);
  const photo = await previews.serve({ url: base + "photo.png" });
  assert.equal(photo.status, 404);
  assert.match(
    photo.headers.get("content-security-policy"),
    /sandbox allow-scripts allow-same-origin/,
  );
});

test("the session is closed to the network before a page is given an address", async (t) => {
  const { folder, previews, session, log } = await made(t);
  await previews.address(join(folder, "index.html"));
  assert.equal(log[0].proxyRules, "127.0.0.1:9");
  assert.equal(log[0].proxyBypassRules, "<-loopback>");
  const cancelled = (url) => {
    let answer;
    session.before({ url }, (said) => (answer = said.cancel));
    return answer;
  };
  assert.equal(cancelled("https://example.com/"), true);
  assert.equal(cancelled("jai-preview://x/a.js"), false);
  let allowed = true;
  session.permission(null, "media", (allow) => (allowed = allow));
  assert.deepEqual([allowed, session.check()], [false, false]);
});

test("only our own page in our own session attaches, and it keeps nothing of the app's", async (t) => {
  const { folder, previews } = await made(t);
  const handlers = {};
  previews.guard({ on: (name, listener) => (handlers[name] = listener) });
  const attach = (params, preferences = {}) => {
    let refused = false;
    handlers["will-attach-webview"](
      { preventDefault: () => (refused = true) },
      preferences,
      params,
    );
    return { refused, preferences };
  };
  const ours = { src: "jai-preview://t/a.html", partition: previewPartition };
  assert.equal(attach(ours).refused, true, "nothing before a session is closed");
  await previews.address(join(folder, "index.html"));
  const asked = { preload: "/x.js", nodeIntegration: true, experimentalFeatures: true };
  const { refused, preferences } = attach({ ...ours, blinkfeatures: "DirectSockets" }, asked);
  assert.equal(refused, false);
  assert.equal("preload" in preferences, false);
  assert.equal("experimentalFeatures" in preferences, false);
  assert.deepEqual(
    [preferences.nodeIntegration, preferences.sandbox, preferences.disableDialogs],
    [false, true, true],
  );
  assert.equal(attach({ ...ours, src: "https://example.com" }).refused, true);
  assert.equal(attach({ ...ours, partition: "" }).refused, true);
});
