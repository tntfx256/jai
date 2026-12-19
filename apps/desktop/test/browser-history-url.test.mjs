import test from "node:test";
import assert from "node:assert/strict";
import { addressOf, cleanHistoryUrl, cleanTitle } from "../src/browser-history-url.ts";

// What the address list is allowed to keep of a page: an http or https address with no credentials, no fragment, and no query that could hold a
// secret. Nothing here reads a file: the file's tests are in browser-history.test.mjs.

test("only http and https pages are kept, and the address is written the one way", () => {
  assert.equal(cleanHistoryUrl("https://Example.com:443/a/b"), "https://example.com/a/b");
  assert.equal(cleanHistoryUrl("http://localhost:5173/app"), "http://localhost:5173/app");
  assert.equal(cleanHistoryUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000/");
  for (const refused of [
    "about:blank",
    "file:///Users/me/a.html",
    "data:text/html,<p>x</p>",
    "javascript:alert(1)",
    "view-source:https://a.com/",
    "ftp://a.com/",
    "chrome-error://chromewebdata/",
    "blob:https://a.com/1",
    "not a url",
    "",
  ])
    assert.equal(cleanHistoryUrl(refused), null, refused);
  assert.equal(cleanHistoryUrl(undefined), null);
  assert.equal(cleanHistoryUrl({}), null);
});

test("credentials and the fragment never stay", () => {
  assert.equal(cleanHistoryUrl("https://me:hunter2@a.com/x#section-3"), "https://a.com/x");
  assert.equal(cleanHistoryUrl("https://token@a.com/"), "https://a.com/");
  assert.equal(
    cleanHistoryUrl("https://a.com/x?q=ferry#access_token=abc"),
    "https://a.com/x?q=ferry",
  );
});

test("a query that is plain stays, whole", () => {
  assert.equal(
    cleanHistoryUrl("https://a.com/search?q=ferry+fares&page=2"),
    "https://a.com/search?q=ferry+fares&page=2",
  );
});

test("the whole query goes when a name looks secret, in any spelling and any case", () => {
  for (const name of [
    "token",
    "access_token",
    "accessToken",
    "id_token",
    "api_key",
    "apikey",
    "apiKey",
    "key",
    "secret",
    "client_secret",
    "password",
    "passwd",
    "pwd",
    "pass",
    "auth",
    "authorization",
    "code",
    "otp",
    "session",
    "sessionid",
    "session_id",
    "sid",
    "sig",
    "signature",
    "jwt",
    "bearer",
    "nonce",
    "ticket",
    "credential",
    "csrf",
    "TOKEN",
    "%74oken",
    "%2574oken",
    "X-Amz-Signature",
    // Run together, with a word before the one that says it.
    "authkey",
    "accesskey",
    "sessid",
    "PHPSESSID",
    "authcode",
    "oauth",
    "otpcode",
    "mfacode",
    "verificationcode",
    "hmac",
    "userpass",
    "pw",
    "api-token",
    "client_secret_key",
    "JSESSIONID",
    "X-Amz-Security-Token",
    // A word that says it anywhere in the name, and one that ends in a number.
    "password1",
    "passwd2",
    "code1",
    "otp2",
    "pin3",
    "sid4",
    "session2",
    "tokenid",
    "usertoken2",
    "apikey1",
    "secretvalue",
    "mycredentialfile",
    "signaturev4",
    "bearerx",
    "api_key_2",
    "AuthKey9",
  ]) {
    assert.equal(
      cleanHistoryUrl(`https://a.com/page?q=ferry&${name}=abc&page=2`),
      "https://a.com/page",
      name,
    );
  }
});

test("names that only contain such a word as part of another are not secrets", () => {
  for (const name of [
    "q",
    "page",
    "sort",
    "sidebar",
    "keyboard",
    "passage",
    "author",
    "country",
    "state",
    "email",
    "login_hint",
    "access",
    "success",
    "inside",
  ])
    assert.equal(cleanHistoryUrl(`https://a.com/p?${name}=1`), `https://a.com/p?${name}=1`, name);
});

test("a query is read as the browser and the server read it: parts end at & and at ;, a name may be encoded twice, and a value that is itself a query is read too", () => {
  for (const query of [
    "a=1;token=abc",
    "a=1&b=2;access_token=abc&c=3",
    "next=/r?token=abc",
    "next=%2Fr%3Ftoken%3Dabc",
    "next=%252Fr%253Ftoken%253Dabc",
    "redirect=https://x.example/cb?code=abc&state=1",
    "continue=https%3A%2F%2Fx.example%2Fcb%3Fnext%3D%2Fa%3Fsession%3D1",
    "a=1&%2574oken=2",
  ])
    assert.equal(cleanHistoryUrl(`https://a.com/p?${query}`), "https://a.com/p", query);
  for (const query of [
    "a=1;b=2",
    "a=1&b=2;c=3",
    "next=/home?tab=2",
    "next=%2Fhome%3Ftab%3D2",
    "q=a=b",
  ])
    assert.equal(cleanHistoryUrl(`https://a.com/p?${query}`), `https://a.com/p?${query}`, query);
});

test("path parameters that look secret go (;jsessionid=… is a session), and the others stay", () => {
  assert.equal(
    cleanHistoryUrl("https://x.example/app;jsessionid=0123456789ABCDEF0123456789ABCDEF"),
    "https://x.example/app",
  );
  assert.equal(
    cleanHistoryUrl("https://x.example/a;v=1/b;sid=2/c?q=1"),
    "https://x.example/a;v=1/b/c?q=1",
  );
  assert.equal(
    cleanHistoryUrl("https://x.example/a;token=1;v=2;PHPSESSID=3;lang=tr"),
    "https://x.example/a;v=2;lang=tr",
  );
  for (const path of ["/wiki/Foo;Bar", "/a;v=2/b", "/maps/@41.0,29.0,12z;layer=2", "/x;y"])
    assert.equal(cleanHistoryUrl("https://x.example" + path), "https://x.example" + path, path);
});

test("an address with a reset or a confirm in its path and a random string beside it is not kept", () => {
  for (const path of [
    "/reset/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c",
    "/account/verify/AbCdEf0123456789xyz",
    "/confirm-email/Zm9vYmFyMTIzNDU2Nzg5MA",
    "/users/activate/3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "/invite/Xk29sLq81mNb04aQwErTy7",
    "/auth/magic/a1b2c3d4e5f6a7b8c9",
    "/RESET/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c/",
    "/magic_link/AbCdEfGhIjKlMnOpQrSt",
    "/account/verify/AbCdEfGhIjKlMnOpQrStUv",
  ])
    assert.equal(cleanHistoryUrl("https://x.example" + path), null, path);
  // The word has to be a whole word of its part, and the random part one string: a slug is not random.
  for (const path of [
    "/reset",
    "/reset/password",
    "/verify/me",
    "/confirm/email",
    "/w3/issues/3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "/docs/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit",
    "/blog/how-to-reset-your-router-in-five-easy-steps",
    "/magic-the-gathering/top-10-cards-of-2026",
    "/MichMich/MagicMirror/tree/develop-2026-release-notes",
    "/docs/activation-functions/relu-and-leaky-relu-2026",
    "/kb/git-reset",
    "/kb/git-reset/undoing-a-commit-the-safe-way-2026",
    "/reset/internationalization",
    "/invite/some-long-title-with-many-words-and-2026",
    "/resetting/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c",
    "/verification/9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c",
  ])
    assert.equal(cleanHistoryUrl("https://x.example" + path), "https://x.example" + path, path);
});

test("the whole query goes when a value is 32 characters or more, in the form it is sent", () => {
  const long = "a".repeat(32);
  assert.equal(cleanHistoryUrl(`https://a.com/p?q=ferry&x=${long}`), "https://a.com/p");
  assert.equal(
    cleanHistoryUrl(`https://a.com/p?x=${"a".repeat(31)}`),
    `https://a.com/p?x=${"a".repeat(31)}`,
  );
  // Percent-encoding does not shorten it: the value is read as it is written, and as it decodes.
  assert.equal(cleanHistoryUrl(`https://a.com/p?x=${"%61".repeat(32)}`), "https://a.com/p");
  // A name with no value, or a value that is only a name.
  assert.equal(cleanHistoryUrl(`https://a.com/p?${long}`), "https://a.com/p");
});

test("the whole query goes when it is over 200 characters, and stays at 200", () => {
  // Many short values: no one of them is long, only the query is.
  const query = (length) => {
    const parts = [];
    let used = 0;
    while (length - used > 30) {
      const part = `p${parts.length}=${"a".repeat(10)}`;
      parts.push(part);
      used += part.length + 1;
    }
    parts.push(`z=${"b".repeat(length - used - 2)}`);
    return parts.join("&");
  };
  assert.equal(query(200).length, 200);
  assert.equal(cleanHistoryUrl(`https://a.com/p?${query(200)}`), `https://a.com/p?${query(200)}`);
  assert.equal(cleanHistoryUrl(`https://a.com/p?${query(201)}`), "https://a.com/p");
  assert.equal(
    cleanHistoryUrl(`https://a.com/p?${Array.from({ length: 80 }, (_, i) => `a${i}=1`).join("&")}`),
    "https://a.com/p",
  );
});

test("a secret in a query is in no part of what is kept", () => {
  for (const raw of [
    "https://a.com/cb?code=SENTINEL_SECRET&state=1",
    "https://a.com/cb?next=/home&access_token=SENTINEL_SECRET",
    "https://me:SENTINEL_SECRET@a.com/x",
    "https://a.com/x#SENTINEL_SECRET",
    "https://a.com/x?v=" + "SENTINEL_SECRET".repeat(3),
  ])
    assert.doesNotMatch(String(cleanHistoryUrl(raw)), /SENTINEL/, raw);
});

test("an address that is very long is not kept", () => {
  assert.equal(cleanHistoryUrl("https://a.com/" + "a".repeat(2100)), null);
});

test("a title is one line of text, without control or direction characters, cut at 200", () => {
  assert.equal(cleanTitle("  Ferry\n\tfares \u0007 and‮ tickets⁦ "), "Ferry fares and tickets");
  assert.equal(cleanTitle("a".repeat(500)).length, 200);
  assert.equal(cleanTitle(undefined), "");
  assert.equal(cleanTitle(42), "");
});

test("the address a row shows: no scheme, no www, no root slash, the way a person reads it", () => {
  assert.equal(addressOf("https://www.ferries.example/"), "ferries.example");
  assert.equal(
    addressOf("https://ferries.example/timetable/buyukada"),
    "ferries.example/timetable/buyukada",
  );
  assert.equal(addressOf("http://localhost:5173/app?x=1"), "localhost:5173/app?x=1");
  assert.equal(
    addressOf("https://ferries.example/fa/%D8%AC%D8%AF%D9%88%D9%84"),
    "ferries.example/fa/جدول",
  );
  // What does not decode is shown as it is, and a decoded direction character is not shown.
  assert.equal(addressOf("https://a.com/%E0%A4%A"), "a.com/%E0%A4%A");
  assert.equal(addressOf("https://a.com/x%E2%80%AEy"), "a.com/xy");
});
