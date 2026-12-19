import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalPages, localKey } from "../src/browser-local.ts";
import { securityOf } from "../src/browser.ts";

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "jai-local-pages-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = join(temp, "home");
  const site = join(temp, "site");
  await mkdir(join(home, "Downloads"), { recursive: true });
  await mkdir(join(site, "sub"), { recursive: true });
  for (const [name, text] of [
    ["index.html", "<title>i</title>"],
    ["other.htm", "<title>o</title>"],
    ["app.js", "1"],
    ["notes.txt", "secret"],
    [".env.js", "1"],
    ["sub/deep.png", "png"],
  ])
    await writeFile(join(site, name), text);
  await writeFile(join(home, "Downloads", "loose.html"), "<title>l</title>");
  await writeFile(join(home, "Downloads", "neighbour.html"), "<title>n</title>");
  await writeFile(join(home, "Downloads", "pic.png"), "png");
  await symlink("/etc/hosts", join(site, "hosts.js"));
  return { temp, home, site, pages: createLocalPages({ home, key: Buffer.alloc(32, 7) }) };
}

const status = async (pages, url) => (await pages.serve({ url })).status;

test("typed file addresses: a file URL, a path and a home path open; anything else is refused or not a file address", async (t) => {
  const { home, site, pages } = await fixture(t);
  const index = join(site, "index.html");
  const one = pages.open(`${pathToFileURL(index).href}?theme=dark#top`);
  assert.match(one.page, /^jai-file:\/\/[0-9a-f]{32}\/index\.html\?theme=dark#top$/);
  assert.equal(pages.open(index).page, one.page.replace(/\?.*$/, ""));
  assert.equal(pages.open(`file://localhost${index}`).page, pages.open(index).page);
  assert.equal(pages.shown(one.page), `${pathToFileURL(index).href}?theme=dark#top`);
  assert.match(
    pages.open("~/Downloads/loose.html").page,
    /^jai-file:\/\/[0-9a-f]{32}\/loose\.html$/,
  );
  assert.equal(
    pages.shown(pages.open("~/Downloads/loose.html").page),
    pathToFileURL(join(home, "Downloads", "loose.html")).href,
  );
  // Same folder, same origin; another folder, another.
  assert.equal(new URL(pages.open(join(site, "other.htm")).page).host, new URL(one.page).host);
  assert.notEqual(new URL(pages.open("~/Downloads/loose.html").page).host, new URL(one.page).host);
  assert.ok(pages.sameFolder(one.page, pages.open(join(site, "other.htm")).page));
  assert.ok(!pages.sameFolder(one.page, pages.open("~/Downloads/loose.html").page));
  assert.ok(!pages.sameFolder(one.page, "https://example.com/"));

  for (const text of [
    join(site, "notes.txt"),
    site,
    join(site, "missing.html"),
    "file:///etc/hosts",
    "file://server/share/a.html",
  ])
    assert.deepEqual(
      pages.open(text),
      text.startsWith("file://server") ? null : { refused: true },
      text,
    );
  for (const text of ["https://example.com/", "example.com", "localhost:3000", "note: hi"])
    assert.equal(pages.open(text), null, text);
});

test("an address of ours the person did not open is no page, and reads as it is", async (t) => {
  const { pages } = await fixture(t);
  const made = "jai-file://00000000000000000000000000000000/index.html";
  assert.equal(pages.isPage(made), false);
  assert.equal(pages.shown(made), made);
  assert.equal(await status(pages, made), 404);
  assert.equal(pages.isPage("https://example.com/"), false);
});

test("what a page is served: its own file, the pages and assets beside it, nothing else, and nothing beside a loose page", async (t) => {
  const { site, pages } = await fixture(t);
  const root = pages.open(join(site, "index.html")).page.replace(/index\.html$/, "");
  const served = await pages.serve({ url: root + "index.html" });
  assert.equal(served.status, 200);
  assert.match(served.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(await served.text(), "<title>i</title>");
  assert.equal(await status(pages, root + "other.htm"), 200);
  assert.equal(await status(pages, root + "app.js"), 200);
  assert.equal(await status(pages, root + "sub/deep.png"), 200);
  for (const name of ["notes.txt", ".env.js", "hosts.js", "..%2F..%2Fetc%2Fhosts", "missing.js"])
    assert.equal(await status(pages, root + name), 404, name);

  const loose = pages.open("~/Downloads/loose.html").page;
  const beside = loose.replace(/loose\.html$/, "");
  assert.equal(await status(pages, loose), 200);
  assert.equal(await status(pages, beside + "neighbour.html"), 404);
  assert.equal(await status(pages, beside + "pic.png"), 404);
});

test("the key is kept between launches, readable by the person only", async (t) => {
  const { temp } = await fixture(t);
  const file = join(temp, "key");
  const first = localKey(file);
  assert.equal(first.length, 32);
  assert.deepEqual(Buffer.from(localKey(file)), Buffer.from(first));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await writeFile(file, "short");
  const remade = localKey(file);
  assert.equal(remade.length, 32);
  assert.deepEqual(await readFile(file), Buffer.from(remade));
});

test("a file address is not called not secure", () => {
  assert.equal(securityOf("file:///Users/a/index.html"), "secure");
  assert.equal(securityOf("http://example.com/"), "insecure");
});

test("a path typed in another case is the file on the disk, in the same folder, when the disk ignores case", async (t) => {
  const { site, pages } = await fixture(t);
  const upper = site.replace(/site$/, "SITE");
  // Only where the file system ignores case (macOS by default): elsewhere the other spelling is another path.
  const ignoresCase = await stat(upper).then(
    () => true,
    () => false,
  );
  if (!ignoresCase) return t.skip("this file system tells case apart");
  const typed = pages.open(join(upper, "index.html"));
  assert.equal(typed.page, pages.open(join(site, "index.html")).page);
  assert.equal(pages.shown(typed.page), pathToFileURL(join(site, "index.html")).href);
  assert.equal(await status(pages, typed.page), 200);
});
