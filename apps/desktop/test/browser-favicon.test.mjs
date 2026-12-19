import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  ICON_BYTES,
  MAX_AT_ONCE,
  MAX_CANDIDATES,
  MAX_HOPS,
  MAX_ICON_BYTES,
  allowedIcon,
  createIcons,
  decodeIcon,
  fetchIcon,
  iconCandidates,
} from "../src/browser-favicon.ts";

// Which files a tab's icon may come from, how one is fetched and what is taken of it. The decoding itself is Chromium's, in the page's own
// process: browser-favicon-electron.test.mjs.

const PAGE = "https://example.com/a";
const PNG = `data:image/png;base64,${Buffer.from("picture").toString("base64")}`;

test("an icon comes from https, or http for an http page, with no user name; never another scheme", () => {
  for (const ok of ["https://example.com/i.png", "https://cdn.example/i.ico"])
    assert.equal(allowedIcon(ok, PAGE), true, ok);
  assert.equal(allowedIcon("http://example.com/i.png", PAGE), false, "mixed");
  assert.equal(allowedIcon("http://example.com/i.png", "http://example.com/"), true);
  for (const bad of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "blob:https://example.com/x",
    "about:blank",
    "chrome://favicon/x",
    "https://u:p@example.com/i.png",
    "https://u@example.com/i.png",
    "not a url",
    "",
    null,
    5,
    {},
    "https://example.com/" + "x".repeat(5000),
  ])
    assert.equal(allowedIcon(bad, "http://example.com/"), false, String(bad));
});

test("a page's candidates are its first few that may be tried: no SVG, no text, no data that is not a picture of pixels", () => {
  assert.deepEqual(
    iconCandidates(
      [
        "data:image/svg+xml;base64,PHN2Zz4=",
        "data:text/html;base64,PGI+",
        "data:image/png,notbase64",
        "data:image/png;base64,!!!",
        "data:image/png;base64," + "A".repeat(MAX_ICON_BYTES * 2),
        "javascript:1",
        PNG,
        PNG,
        "https://example.com/i.ico",
      ],
      PAGE,
    ),
    [PNG, "https://example.com/i.ico"],
  );
  const many = Array.from({ length: 20 }, (_, i) => `https://example.com/${i}.png`);
  assert.equal(iconCandidates(many, PAGE).length, MAX_CANDIDATES);
  for (const bad of [null, undefined, "x", {}, 5]) assert.deepEqual(iconCandidates(bad, PAGE), []);
});

/** A stand-in for `net.request`: the script says what each address answers. */
function requests(script) {
  const made = [];
  const request = (url) => {
    const r = new EventEmitter();
    Object.assign(r, {
      url,
      aborted: false,
      followed: 0,
      abort() {
        r.aborted = true;
      },
      followRedirect() {
        r.followed++;
        r.next?.();
      },
      end() {
        queueMicrotask(() => script(r, url));
      },
    });
    made.push(r);
    return r;
  };
  return { made, request };
}
const respond = (
  r,
  { status = 200, type = "image/png", parts = [Buffer.from("picture")] } = {},
) => {
  const response = new EventEmitter();
  Object.assign(response, { statusCode: status, headers: { "content-type": type } });
  r.emit("response", response);
  for (const part of parts) response.emit("data", part);
  response.emit("end");
  return response;
};

test("a file is fetched whole; anything but a 200 picture of at most the limit is none, and is aborted", async () => {
  const good = requests((r) => respond(r));
  assert.equal(
    Buffer.from(await fetchIcon(good.request, "https://e.com/i.png", PAGE)).toString(),
    "picture",
  );
  for (const [what, answer] of Object.entries({
    missing: { status: 404 },
    svg: { type: "image/svg+xml" },
    html: { type: ["text/html; charset=utf-8"] },
    "too large": { parts: [Buffer.alloc(MAX_ICON_BYTES), Buffer.alloc(1)] },
    empty: { parts: [] },
  })) {
    const bad = requests((r) => respond(r, answer));
    assert.equal(await fetchIcon(bad.request, "https://e.com/i.png", PAGE), null, what);
    assert.equal(bad.made[0].aborted, true, what);
  }
  const broken = requests((r) => r.emit("error", new Error("net")));
  assert.equal(await fetchIcon(broken.request, "https://e.com/i.png", PAGE), null);
  const throws = () => {
    throw new Error("no request");
  };
  assert.equal(await fetchIcon(throws, "https://e.com/i.png", PAGE), null);
  const hangs = requests(() => {});
  assert.equal(await fetchIcon(hangs.request, "https://e.com/i.png", PAGE, 10), null);
  assert.equal(hangs.made[0].aborted, true);
  // Refused before it is asked for.
  const none = requests(() => assert.fail("asked"));
  assert.equal(await fetchIcon(none.request, "file:///etc/passwd", PAGE), null);
  assert.equal(none.made.length, 0);
});

test("a redirect is followed where the first address might have been, and no more than a few times", async () => {
  const hop = (targets) =>
    requests((r) => {
      let at = 0;
      r.next = () => {
        if (at < targets.length) r.emit("redirect", 302, "GET", targets[at++]);
        else respond(r);
      };
      r.next();
    });
  const ok = hop(Array.from({ length: MAX_HOPS }, (_, i) => `https://e.com/${i}`));
  assert.ok(await fetchIcon(ok.request, "https://e.com/i.png", PAGE));
  assert.equal(ok.made[0].followed, MAX_HOPS);
  const far = hop(Array.from({ length: MAX_HOPS + 1 }, (_, i) => `https://e.com/${i}`));
  assert.equal(await fetchIcon(far.request, "https://e.com/i.png", PAGE), null);
  for (const to of ["http://e.com/i.png", "file:///etc/passwd", "https://u:p@e.com/"]) {
    const bad = hop([to]);
    assert.equal(await fetchIcon(bad.request, "https://e.com/i.png", PAGE), null, to);
    assert.equal(bad.made[0].followed, 0, to);
    assert.equal(bad.made[0].aborted, true, to);
  }
});

const page = (answer) => ({
  ran: [],
  isDestroyed: () => false,
  async executeJavaScriptInIsolatedWorld(world, scripts) {
    this.ran.push([world, scripts]);
    return typeof answer === "function" ? answer() : answer;
  },
});
const pixels = Buffer.alloc(ICON_BYTES, 9);

test("what the page's process answers is taken only if it is exactly an icon's pixels, with something on them", async () => {
  const good = page(pixels.toString("base64"));
  assert.deepEqual(await decodeIcon(good, Buffer.from("x")), new Uint8Array(pixels));
  assert.notEqual(good.ran[0][0], 0, "not the page's own world");
  for (const bad of [
    null,
    undefined,
    5,
    {},
    [],
    "",
    Buffer.alloc(ICON_BYTES - 4, 9).toString("base64"),
    Buffer.alloc(ICON_BYTES + 4, 9).toString("base64"),
    Buffer.alloc(ICON_BYTES).toString("base64"),
    "x".repeat(1_000_000),
  ])
    assert.equal(await decodeIcon(page(bad), Buffer.from("x")), null);
  const fails = page(() => Promise.reject(new Error("gone")));
  assert.equal(await decodeIcon(fails, Buffer.from("x")), null);
  const hangs = page(() => new Promise(() => {}));
  assert.equal(await decodeIcon(hangs, Buffer.from("x"), 10), null);
  const gone = { ...page("x"), isDestroyed: () => true };
  assert.equal(await decodeIcon(gone, Buffer.from("x")), null);
  // Markup under another name never reaches the page.
  for (const text of ["<svg/>", "  \n<?xml", "﻿<svg"]) {
    const p = page(pixels.toString("base64"));
    assert.equal(await decodeIcon(p, Buffer.from(text)), null, text);
    assert.equal(p.ran.length, 0);
  }
});

test("the first candidate that is a picture is the icon, and it is not fetched again", async () => {
  const { made, request } = requests((r, url) =>
    respond(r, { status: url.includes("bad") ? 404 : 200 }),
  );
  const icons = createIcons(request, 0);
  const named = ["https://e.com/bad.png", "https://e.com/good.png", "https://e.com/next.png"];
  const contents = page(pixels.toString("base64"));
  assert.ok(await icons.find(contents, named, PAGE));
  assert.deepEqual(
    made.map((r) => r.url),
    named.slice(0, 2),
  );
  assert.ok(await icons.find(contents, ["https://e.com/good.png"], PAGE));
  assert.equal(made.length, 2);
  assert.equal(await icons.find(contents, ["https://e.com/bad.png"], PAGE), null);
  assert.equal(await icons.find(contents, null, PAGE), null);
});

test("a page that names icons without end costs one look at a time, its latest names only, with a pause between; few pages at once", async () => {
  let open = 0;
  let most = 0;
  const finish = [];
  const { made, request } = requests((r) => {
    most = Math.max(most, ++open);
    finish.push(() => (open--, respond(r, { status: 404 })));
  });
  const icons = createIcons(request, 30);
  const contents = page(null);
  const named = (n) => icons.find(contents, [`https://e.com/${n}.png`], PAGE);
  const first = named("first");
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  const flood = Array.from({ length: 500 }, (_, i) => named(i));
  finish.shift()();
  assert.equal(await first, null);
  assert.deepEqual(new Set(await Promise.all(flood.slice(0, -1))), new Set([null]));
  while (finish.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(Date.now() - started >= 25, "the pause");
  finish.shift()();
  assert.equal(await flood.at(-1), null);
  assert.deepEqual(
    made.map((r) => r.url),
    ["https://e.com/first.png", "https://e.com/499.png"],
  );
  // Many pages at once: no more than MAX_AT_ONCE are fetched.
  open = most = 0;
  const many = Array.from({ length: 10 }, (_, i) =>
    icons.find(page(null), [`https://e.com/page-${i}.png`], PAGE),
  );
  for (let ended = 0; ended < many.length;) {
    await new Promise((resolve) => setImmediate(resolve));
    for (const end of finish.splice(0)) {
      end();
      ended++;
    }
  }
  await Promise.all(many);
  assert.equal(most, MAX_AT_ONCE);
});
