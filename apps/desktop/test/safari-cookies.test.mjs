import test from "node:test";
import assert from "node:assert/strict";
import { mapCookie } from "../src/cookie-map.ts";
import {
  SafariCookiesError,
  parseBinaryCookies,
  readSafariCookies,
  safariCookiesPath,
} from "../src/safari-cookies.ts";
import {
  binaryCookie,
  binaryCookiesFile,
  binaryPage,
  randomValue,
} from "./fixtures/cookie-fixtures.mjs";

// Every file here is built by the test. A failing check must not print a cookie value, so values are compared by `same`.
const same = (left, right, label) => assert.ok(Buffer.from(left).equals(Buffer.from(right)), label);
const APPLE = 978307200;

test("a file written by the fixture writer round-trips: strings, flags, and the 2001 epoch", () => {
  const value = randomValue();
  const file = binaryCookiesFile([
    binaryPage([
      binaryCookie({
        domain: ".example.com",
        name: "sid",
        path: "/app",
        value,
        secure: true,
        httpOnly: true,
        expiresApple: 700_000_000,
      }),
      binaryCookie({
        domain: "host.example.org",
        name: "plain",
        value: "x",
        expiresApple: 800_000_000,
      }),
    ]),
    binaryPage([
      binaryCookie({
        domain: ".b.test",
        name: "other",
        value: "y",
        httpOnly: true,
        expiresApple: 1.5,
      }),
    ]),
  ]);
  const { cookies, malformed } = parseBinaryCookies(file);
  assert.equal(malformed, 0);
  assert.equal(cookies.length, 3);
  const [sid, plain, other] = cookies;
  assert.equal(sid.host, ".example.com");
  assert.equal(sid.name, "sid");
  assert.equal(sid.path, "/app");
  same(sid.value, value, "the value round-trips");
  assert.equal(sid.secure, true);
  assert.equal(sid.httpOnly, true);
  assert.equal(sid.expires, 700_000_000 + APPLE);
  assert.equal(sid.sameSite, -1);
  assert.equal(sid.partitionKey, "");
  assert.equal(plain.secure, false);
  assert.equal(plain.httpOnly, false);
  assert.equal(plain.expires, 800_000_000 + APPLE);
  assert.equal(other.httpOnly, true);
  assert.equal(other.secure, false);
  assert.equal(other.expires, 1.5 + APPLE);
});

test("a file laid out byte by byte from the public description parses to the same cookie", () => {
  // One page, one cookie. Offsets are written out by hand, not taken from the fixture writer.
  //   "cook" | pages: 1 (BE) | page 0 size (BE) | page | trailer
  //   page: 00 00 01 00 | count 1 (LE) | offset 12 (LE) | 00000000 | cookie
  //   cookie (79 bytes): size, 0, flags 5, 0, url@56 name@69 path@73 value@75, 8 zero bytes, expiry, creation, strings
  const cookie = Buffer.alloc(79);
  cookie.writeUInt32LE(79, 0);
  cookie.writeUInt32LE(5, 8); // 1 secure + 4 HttpOnly
  cookie.writeUInt32LE(56, 16); // ".example.com\0" is 13 bytes: 56..68
  cookie.writeUInt32LE(69, 20); // "sid\0": 69..72
  cookie.writeUInt32LE(73, 24); // "/\0": 73..74
  cookie.writeUInt32LE(75, 28); // "abc\0": 75..78
  cookie.writeDoubleLE(700_000_000, 40);
  cookie.writeDoubleLE(600_000_000, 48);
  cookie.write(".example.com\0", 56, "latin1");
  cookie.write("sid\0", 69, "latin1");
  cookie.write("/\0", 73, "latin1");
  cookie.write("abc\0", 75, "latin1");
  const page = Buffer.alloc(16 + 79);
  page.set([0x00, 0x00, 0x01, 0x00], 0);
  page.writeUInt32LE(1, 4);
  page.writeUInt32LE(16, 8);
  cookie.copy(page, 16);
  const head = Buffer.alloc(12);
  head.write("cook", 0, "latin1");
  head.writeUInt32BE(1, 4);
  head.writeUInt32BE(page.length, 8);
  const file = Buffer.concat([head, page, Buffer.from("0000000000000000", "hex")]);

  const { cookies, malformed } = parseBinaryCookies(file);
  assert.equal(malformed, 0);
  assert.equal(cookies.length, 1);
  const { value, ...rest } = cookies[0];
  same(value, "abc", "the value is the one laid out at offset 75");
  assert.deepEqual(rest, {
    host: ".example.com",
    name: "sid",
    path: "/",
    expires: 700_000_000 + 978_307_200,
    secure: true,
    httpOnly: true,
    sameSite: -1,
    partitionKey: "",
  });
});

test("Safari cookies go through the same mapping as Chrome's", () => {
  const { cookies } = parseBinaryCookies(
    binaryCookiesFile([
      binaryPage([
        binaryCookie({
          domain: ".example.com",
          name: "sid",
          value: "v",
          secure: true,
          expiresApple: 900_000_000,
        }),
      ]),
    ]),
  );
  const result = mapCookie(cookies[0], { nowSeconds: 1_780_000_000 });
  assert.ok(result.ok);
  assert.equal(result.details.url, "https://example.com/");
  assert.equal(result.details.domain, ".example.com");
  assert.equal(result.details.sameSite, "unspecified");
  assert.equal(result.details.expirationDate, 900_000_000 + APPLE);
});

test("a zero-page file has no cookies, and a page with none is fine", () => {
  assert.deepEqual(parseBinaryCookies(binaryCookiesFile([])), { cookies: [], malformed: 0 });
  assert.deepEqual(parseBinaryCookies(binaryCookiesFile([binaryPage([])])), {
    cookies: [],
    malformed: 0,
  });
});

test("a file that is not binarycookies, or is cut short, throws an error that quotes nothing", () => {
  const sentinel = randomValue("sentinel");
  const wrongMagic = Buffer.from(`nope${sentinel}`.padEnd(40, "."));
  const notCookies = (() => {
    try {
      parseBinaryCookies(wrongMagic);
    } catch (error) {
      return error;
    }
  })();
  assert.ok(notCookies instanceof SafariCookiesError);
  assert.equal(notCookies.code, "not-cookies");

  const whole = binaryCookiesFile([
    binaryPage([binaryCookie({ domain: ".a.test", name: "n", value: sentinel })]),
  ]);
  const cuts = [0, 3, 7, 8, 9, 11, 12, 20, whole.length - 30];
  for (const cut of cuts) {
    let error;
    try {
      parseBinaryCookies(whole.subarray(0, cut));
    } catch (thrown) {
      error = thrown;
    }
    assert.ok(error instanceof SafariCookiesError, `a file cut at ${cut} bytes throws`);
    assert.equal(error.code, "truncated");
    const text = [
      error.message,
      error.stack,
      JSON.stringify(error, Object.getOwnPropertyNames(error)),
    ].join("\n");
    assert.ok(!text.includes(sentinel), "no value in the error");
  }
  // A page table that claims more pages than the file could hold.
  const lying = Buffer.from(whole);
  lying.writeUInt32BE(0xffffffff, 4);
  assert.throws(() => parseBinaryCookies(lying), { code: "truncated" });
});

test("a record whose offsets leave its page is left out and counted, and the rest are still read", () => {
  const sentinel = randomValue("sentinel");
  const good = binaryCookie({ domain: ".a.test", name: "good", value: "g" });
  const outOfRangeString = Buffer.from(
    binaryCookie({ domain: ".b.test", name: "bad1", value: sentinel }),
  );
  outOfRangeString.writeUInt32LE(5000, 28); // the value offset points beyond the record
  const shortSize = Buffer.from(binaryCookie({ domain: ".c.test", name: "bad2", value: sentinel }));
  shortSize.writeUInt32LE(10, 0); // a size smaller than the header
  const unterminated = Buffer.from(
    binaryCookie({ domain: ".d.test", name: "bad3", value: sentinel }),
  );
  unterminated[unterminated.length - 1] = 0x41; // the last string loses its NUL
  const page = Buffer.from(binaryPage([good, outOfRangeString, shortSize, unterminated]));
  // A cookie offset that points outside the page, and a page whose count cannot fit.
  const wild = Buffer.from(binaryPage([good]));
  wild.writeUInt32LE(0x7fffffff, 8);
  const hugeCount = Buffer.from(binaryPage([good]));
  hugeCount.writeUInt32LE(0xffffff, 4);

  const { cookies, malformed } = parseBinaryCookies(binaryCookiesFile([page, wild, hugeCount]));
  assert.deepEqual(
    cookies.map((cookie) => cookie.name),
    ["good"],
  );
  assert.equal(malformed, 3 + 1 + 1);
  const text = JSON.stringify(cookies);
  assert.ok(!text.includes(sentinel));
});

test("a page without the page header is counted malformed", () => {
  const page = Buffer.from(
    binaryPage([binaryCookie({ domain: ".a.test", name: "n", value: "v" })]),
  );
  page[2] = 0x02;
  assert.deepEqual(parseBinaryCookies(binaryCookiesFile([page])), { cookies: [], malformed: 1 });
});

test("reading takes the home folder from the caller, uses the container path, and maps failures to codes", async () => {
  assert.equal(
    safariCookiesPath("/h"),
    "/h/Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
  );
  const asked = [];
  const bytes = binaryCookiesFile([
    binaryPage([binaryCookie({ domain: ".a.test", name: "n", value: "v" })]),
  ]);
  const result = await readSafariCookies({
    home: "/h",
    readFile: async (file) => {
      asked.push(file);
      return bytes;
    },
  });
  assert.deepEqual(asked, [safariCookiesPath("/h")]);
  assert.equal(result.cookies.length, 1);
  await readSafariCookies(
    { home: "/h", readFile: async (file) => (asked.push(file), bytes) },
    "/picked/file",
  );
  assert.equal(asked[1], "/picked/file");

  const failing = (code) => ({
    home: "/h",
    readFile: async () => Promise.reject(Object.assign(new Error("/h/secret/path"), { code })),
  });
  for (const [code, expected] of [
    ["EPERM", "permission"],
    ["EACCES", "permission"],
    ["ENOENT", "not-found"],
    ["EIO", "unreadable"],
  ]) {
    const error = await readSafariCookies(failing(code)).catch((e) => e);
    assert.equal(error.code, expected);
    assert.ok(!error.message.includes("secret"));
  }
});

// A record with raw bytes patched in, for what the writer would not produce.
const withBytes = (domain, patch) => {
  const record = Buffer.from(binaryCookie({ domain, name: "n", value: "v" }));
  patch(record);
  return record;
};
const parsePage = (records, options) =>
  parseBinaryCookies(binaryCookiesFile([binaryPage(records)], options));
const good = () => binaryCookie({ domain: ".good.test", name: "good", value: "g" });

test("a string that is not UTF-8 makes its record malformed, in any of the four fields", () => {
  // Each string is "<text>\0"; patch the first byte of one string at a time to 0xff.
  const make = (field) => {
    const parts = { domain: ".bad.test", name: "nn", path: "/pp", value: "vv" };
    const record = Buffer.from(binaryCookie({ ...parts }));
    const offset = record.readUInt32LE({ domain: 16, name: 20, path: 24, value: 28 }[field]);
    record[offset] = 0xff;
    return record;
  };
  for (const field of ["domain", "name", "path", "value"]) {
    const { cookies, malformed } = parsePage([make(field), good()]);
    assert.deepEqual(
      cookies.map((cookie) => cookie.name),
      ["good"],
      `a bad ${field} leaves the record out`,
    );
    assert.equal(malformed, 1);
  }
  // A truncated multi-byte sequence, as well.
  const cut = Buffer.from(binaryCookie({ domain: ".cut.test", name: "n", value: "v" }));
  cut[cut.readUInt32LE(28)] = 0xe2;
  assert.equal(parsePage([cut]).malformed, 1);
});

test("a byte order mark at the start of a value is kept, not stripped", () => {
  const value = `\uFEFF${randomValue()}`;
  const { cookies } = parsePage([binaryCookie({ domain: ".a.test", name: "n", value })]);
  same(cookies[0].value, value, "the byte order mark survives");
});

test("an expiry that is zero, negative or not a number makes the record malformed, not a session cookie", () => {
  for (const expiresApple of [
    0,
    -1,
    -0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    const result = parsePage([
      binaryCookie({ domain: ".a.test", name: "n", value: "v", expiresApple }),
      good(),
    ]);
    assert.deepEqual(
      result.cookies.map((cookie) => cookie.name),
      ["good"],
      `expiry ${expiresApple}`,
    );
    assert.equal(result.malformed, 1);
  }
  const tiny = parsePage([
    binaryCookie({ domain: ".a.test", name: "n", value: "v", expiresApple: 1e-9 }),
  ]);
  assert.equal(tiny.cookies.length, 1, "any positive expiry is kept");
});

test("a record whose size runs past its page is malformed even when the file has bytes after it", () => {
  const record = Buffer.from(binaryCookie({ domain: ".a.test", name: "n", value: "v" }));
  record.writeUInt32LE(record.length + 500, 0); // claims 500 bytes more than the page holds
  // The next page is big enough that, if the page boundary were ignored, the record would fit in the file.
  const next = binaryPage([
    binaryCookie({ domain: ".b.test", name: "long", value: "x".repeat(700) }),
  ]);
  const { cookies, malformed } = parseBinaryCookies(
    binaryCookiesFile([binaryPage([record]), next]),
  );
  assert.deepEqual(
    cookies.map((cookie) => cookie.name),
    ["long"],
  );
  assert.equal(malformed, 1);
});

test("a cookie offset too near the end of the last page for a header is malformed, with no read past the file", () => {
  const page = Buffer.from(
    binaryPage([binaryCookie({ domain: ".a.test", name: "n", value: "v" })]),
  );
  page.writeUInt32LE(page.length - 2, 8); // the offset leaves 2 bytes in the page, and in the file
  const file = binaryCookiesFile([page], { trailer: false });
  assert.deepEqual(parseBinaryCookies(file), { cookies: [], malformed: 1 });
});

test("a string offset inside the 56-byte header is malformed, though bytes are there", () => {
  const record = withBytes(".a.test", (bytes) => bytes.writeUInt32LE(4, 20)); // the name "starts" in the header
  assert.deepEqual(parsePage([record]), { cookies: [], malformed: 1 });
});
