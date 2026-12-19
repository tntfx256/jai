import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeCookiePath,
  mapCookie,
  mapCookies,
  removalUrl,
  siteOf,
  summarizeSites,
} from "../src/cookie-map.ts";

const NOW = 1_780_000_000;
const FUTURE = NOW + 86_400;
const cookie = (fields) => ({
  host: ".example.com",
  name: "sid",
  value: "v",
  path: "/",
  expires: FUTURE,
  secure: true,
  httpOnly: false,
  sameSite: 1,
  partitionKey: "",
  ...fields,
});
const map = (fields, options = {}) => mapCookie(cookie(fields), { nowSeconds: NOW, ...options });
const skipped = (fields, options) => {
  const result = map(fields, options);
  assert.equal(result.ok, false);
  return result.reason;
};

test("the url is always https on the host without its dot, with the cookie's path", () => {
  assert.equal(map({}).details.url, "https://example.com/");
  assert.equal(
    map({ host: "app.example.com", path: "/a/b" }).details.url,
    "https://app.example.com/a/b",
  );
  // Even for a cookie that is not secure.
  assert.equal(map({ secure: false, sameSite: 1 }).details.url, "https://example.com/");
  // A path with characters a url cannot carry is encoded, not left to break it.
  assert.equal(map({ path: "/a b?c#d" }).details.url, "https://example.com/a%20b%3Fc%23d");
});

test("the url a cookie is imported by is the url it is removed by, and a path with no such url is left out", () => {
  const paths = ["/", "/a b", "/a?b", "/a#b", "/50%", "/é", "/a%41", '/a"b', "/app/x"];
  for (const path of paths) {
    const result = map({ host: ".example.com", path });
    assert.equal(result.ok, true, path);
    assert.equal(result.details.url, removalUrl({ domain: ".example.com", path }), path);
    assert.equal(result.details.path, path, "the path itself goes as it is");
    // The pathname setter (what this used to call) reads a backslash as a slash, so it was another address.
    assert.equal(
      result.details.url,
      `https://example.com${encodeCookiePath(path)}`,
      `${path} is written as the removal address writes it`,
    );
  }
  // A backslash is left out: the store keeps `/a\\b` as `/a/b`, and no key built from the path as Chrome wrote it finds it again.
  for (const path of ["/a\\b", "\\", "/a/b\\", "/\\/"]) {
    assert.equal(skipped({ path }), "invalid-cookie", path);
  }
  // A dot segment is resolved away by the parser: the address would be another cookie's, so the cookie is left out, and the
  // removal address for it is null too.
  for (const path of ["/a/../b", "/./a", "/a/./b", "/a/..", "/a/%2e%2e/b", "/%2E/a"]) {
    assert.equal(skipped({ path }), "invalid-cookie", path);
    assert.equal(removalUrl({ domain: ".example.com", path }), null, path);
  }
  // A host the parser rewrites (a number that is an address) is not the cookie's host either.
  assert.equal(skipped({ host: "1.2.3" }), "invalid-host");
  assert.equal(skipped({ host: "0x7f.1" }), "invalid-host");
  assert.equal(map({ host: "1.2.3.4" }).details.url, "https://1.2.3.4/");
});

test("the path is also passed on its own, because Electron would drop the last segment of a url's path", () => {
  assert.equal(map({ path: "/app/x" }).details.path, "/app/x");
  assert.equal(map({ path: "" }).details.path, "/");
});

test("secure comes from the cookie, not from the url", () => {
  assert.equal(map({ secure: true }).details.secure, true);
  assert.equal(map({ secure: false }).details.secure, false);
  assert.equal(map({ httpOnly: true }).details.httpOnly, true);
});

test("a domain cookie keeps its dotted domain, a host-only cookie has none", () => {
  assert.equal(map({ host: ".example.com" }).details.domain, ".example.com");
  assert.equal(map({ host: "example.com" }).details.domain, undefined);
  assert.equal(map({ host: "App.Example.com" }).details.url, "https://app.example.com/");
});

test("expiry is passed in Unix seconds; a session cookie has none by default and gets a lifetime when asked", () => {
  assert.equal(map({ expires: FUTURE }).details.expirationDate, FUTURE);
  assert.equal(map({ expires: null }).details.expirationDate, undefined);
  assert.equal(
    map({ expires: null }, { sessionLifetimeSeconds: 3600 }).details.expirationDate,
    NOW + 3600,
  );
  assert.equal(
    map({ expires: FUTURE }, { sessionLifetimeSeconds: 3600 }).details.expirationDate,
    FUTURE,
    "a cookie with its own expiry keeps it",
  );
  assert.throws(() => map({ expires: null }, { sessionLifetimeSeconds: 0 }), RangeError);
  assert.throws(() => map({ expires: null }, { sessionLifetimeSeconds: Number.NaN }), RangeError);
});

test("SameSite -1, 0, 1, 2 become unspecified, no_restriction, lax, strict", () => {
  assert.equal(map({ sameSite: -1 }).details.sameSite, "unspecified");
  assert.equal(map({ sameSite: 0 }).details.sameSite, "no_restriction");
  assert.equal(map({ sameSite: 1 }).details.sameSite, "lax");
  assert.equal(map({ sameSite: 2 }).details.sameSite, "strict");
  assert.equal(map({ sameSite: 9 }).details.sameSite, "unspecified");
});

test("each rule that leaves a cookie out says which", () => {
  assert.equal(skipped({ expires: NOW - 1 }), "expired");
  assert.equal(skipped({ expires: NOW }), "expired");
  assert.equal(skipped({ partitionKey: "https://top.example" }), "partitioned");
  assert.equal(skipped({ sameSite: 0, secure: false }), "samesite-none-insecure");
  assert.equal(
    skipped({ name: "__Host-a", secure: false, host: "example.com" }),
    "host-prefix-insecure",
  );
  assert.equal(skipped({ name: "__Host-a", host: ".example.com" }), "host-prefix-domain");
  assert.equal(skipped({ name: "__Host-a", host: "example.com", path: "/x" }), "host-prefix-path");
  assert.equal(skipped({ name: "__Secure-a", secure: false }), "secure-prefix-insecure");
  assert.equal(skipped({ host: "bad host" }), "invalid-host");
  assert.equal(skipped({ host: "" }), "invalid-host");
  assert.equal(skipped({ host: "[::1]" }), "invalid-host");
  assert.equal(skipped({ path: "x" }), "invalid-cookie");
  assert.equal(skipped({ value: "a;b" }), "invalid-cookie");
  assert.equal(skipped({ name: "a=b" }), "invalid-cookie");
});

test("the cookie prefixes are matched without regard to case, and a valid one is kept", () => {
  assert.equal(
    skipped({ name: "__HOST-a", secure: false, host: "example.com" }),
    "host-prefix-insecure",
  );
  assert.equal(skipped({ name: "__secure-a", secure: false }), "secure-prefix-insecure");
  const kept = map({ name: "__Host-a", host: "example.com", path: "/" }).details;
  assert.equal(kept.domain, undefined);
  assert.equal(kept.url, "https://example.com/");
  assert.ok(map({ name: "__Secure-a" }).ok);
});

test("a partitioned cookie is never mapped, even when it would otherwise be fine", () => {
  assert.equal(map({ partitionKey: "https://top.example" }).ok, false);
  assert.equal(
    mapCookies([cookie({ partitionKey: "https://t" }), cookie({})], { nowSeconds: NOW }).details
      .length,
    1,
  );
});

test("mapCookies returns the details and counts what it left out, never a value", () => {
  const result = mapCookies(
    [
      cookie({ name: "ok" }),
      cookie({ name: "gone", expires: NOW - 5 }),
      cookie({ name: "gone2", expires: NOW - 5 }),
      cookie({ name: "p", partitionKey: "https://t" }),
    ],
    { nowSeconds: NOW },
  );
  assert.deepEqual(
    result.details.map((d) => d.name),
    ["ok"],
  );
  assert.deepEqual(result.skipped, { expired: 2, partitioned: 1 });
});

test("sites collapse a leading dot, are not folded to a registrable domain, and are counted per site", () => {
  assert.equal(siteOf(".Example.com"), "example.com");
  assert.equal(siteOf("example.com"), "example.com");
  assert.equal(siteOf("www.example.com"), "www.example.com");
  const sites = summarizeSites(
    [
      cookie({ host: ".example.com" }),
      cookie({ host: "example.com", expires: null }),
      cookie({ host: "www.example.com" }),
      cookie({ host: ".example.com", partitionKey: "https://t" }),
    ],
    { nowSeconds: NOW },
  );
  assert.deepEqual(sites, [
    { site: "example.com", total: 3, importable: 2, session: 1, skipped: { partitioned: 1 } },
    { site: "www.example.com", total: 1, importable: 1, session: 0, skipped: {} },
  ]);
});

/* ---------- The address a cookie is removed by ---------- */

// What the URL parser makes of `https://a.com<encoded path>` is what the cookie's path is encoded to: nothing is cut off into a query or
// a hash, a backslash is not a slash, and what the parser rewrites is already written as it rewrites it.
const encodings = [
  ["/", "/"],
  ["/app", "/app"],
  ["/deep/er", "/deep/er"],
  ["/account?mode=private", "/account%3Fmode=private"],
  ["/a?", "/a%3F"],
  ["/a#b", "/a%23b"],
  ["/a b", "/a%20b"],
  ["/a\\b", "/a%5Cb"],
  ['/a"b', "/a%22b"],
  ["/a<b>", "/a%3Cb%3E"],
  ["/a`b", "/a%60b"],
  ["/a{b}", "/a%7Bb%7D"],
  ["/a\tb", "/a%09b"],
  ["/caf\u00e9", "/caf%C3%A9"],
  ["/\u{1F600}", "/%F0%9F%98%80"],
  // A `%` is left alone: the parser does not touch it, and Chromium compares the stored path with the address's path as the parser leaves it.
  ["/a%41", "/a%41"],
  ["/a%2Fb", "/a%2Fb"],
  ["/50%", "/50%"],
];
test("a cookie's path is written so that it stays that path in an address", () => {
  for (const [path, encoded] of encodings) {
    const url = removalUrl({ domain: ".a.com", path });
    assert.equal(url, `https://a.com${encoded}`, JSON.stringify(path));
    const parsed = new URL(url);
    assert.equal(parsed.pathname, encoded, JSON.stringify(path));
    assert.equal(parsed.search, "", JSON.stringify(path));
    assert.equal(parsed.hash, "", JSON.stringify(path));
    assert.equal(parsed.host, "a.com");
    assert.equal(encodeCookiePath(path), encoded);
  }
});

test("a path with no leading slash is the root, and the host keeps its brackets and its case folded", () => {
  assert.equal(removalUrl({ domain: "A.com" }), "https://a.com/");
  assert.equal(removalUrl({ domain: ".a.com", path: "app" }), "https://a.com/");
  assert.equal(removalUrl({ domain: "::1", path: "/x y" }), "https://[::1]/x%20y");
  assert.equal(removalUrl({ domain: "[::1]", path: "/x" }), "https://[::1]/x");
  assert.equal(removalUrl({ path: "/" }), null, "no domain");
  assert.equal(removalUrl({ domain: "." }), null);
});

test("no address is made for a path the parser resolves away, or a host it rewrites: another cookie would be reached", () => {
  for (const path of ["/a/../b", "/a/./b", "/..", "/%2e%2e/b", "/a/%2E/b"])
    assert.equal(removalUrl({ domain: "a.com", path }), null, path);
  // The parser reads `0x7f.1` as an address (127.0.0.1): the host the cookie has is not the host the address says.
  assert.equal(removalUrl({ domain: "0x7f.1", path: "/" }), null);
});
