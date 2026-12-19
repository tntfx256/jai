import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createChromeCookies, listSites } from "../src/chrome-cookies.ts";
import { chromeFolder, createFileExists } from "../src/chrome-profiles.ts";
import { SESSION_LIFETIME_SECONDS, createCookieImport } from "../src/cookie-import.ts";
import { fakeCookieJar } from "./fixtures/fake-cookie-jar.mjs";
import {
  chromeRow,
  randomPassword,
  randomValue,
  writeChromeDb,
} from "./fixtures/cookie-fixtures.mjs";

// The cookie import over a real Chrome database that the test writes (a random password, Chrome-sized timestamps, expiries relative to the
// clock the service is given), a fake cookie jar that behaves as Chromium's store does where the import depends on it, and a fake Keychain.
// Nothing here reads a real browser's data or runs `security`. Every name and value is random, and a failing check names the check and
// never prints one.

const NOW = 1_780_000_000;
const DAY = 86_400;
const random = (label) => `${label}_${randomBytes(6).toString("hex")}`;
const row = (host, name, value, extra = {}) =>
  chromeRow({ host, name, value, expiresUnix: NOW + 30 * DAY, ...extra });
const joined = (value) => JSON.stringify(value);

/** A Keychain whose answer the test chooses. `hang` waits until the import is cancelled, as a prompt nobody answers does. */
function fakeKeychain(password, mode = "allow") {
  const state = { asked: 0, killed: false };
  const keychain = (signal) => async () => {
    state.asked += 1;
    if (mode === "deny") throw Object.assign(new Error("SENTINEL_DENIED"), { code: 128 });
    if (mode === "unknown") throw new Error("SENTINEL_NO_CODE");
    if (mode === "hang")
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => {
          state.killed = true;
          reject(new Error("SENTINEL_KILLED"));
        }),
      );
    return { stdout: Buffer.concat([Buffer.from(password), Buffer.from("\n")]) };
  };
  return { keychain, state };
}

async function setup(t, options = {}) {
  const {
    rows = [],
    version = 24,
    password = randomPassword(),
    profiles = { Default: "Person 1" },
    withDb = true,
    // Another profile's file: its own rows, written with its own password.
    other = null,
    keychainMode = "allow",
    // What the Keychain answers: the file's password, unless the test says another.
    keychainPassword = password,
    initial = [],
    jarOptions = {},
    // Runs once per site, just before the import sets the first of its cookies: where a page, or the person, can act in the middle of an
    // import. It is given the site and the service.
    beforeSite,
  } = options;
  const root = await fsp.mkdtemp(path.join(tmpdir(), "jai-import-test-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const tmpRoot = path.join(root, "tmp");
  await fsp.mkdir(tmpRoot);
  const chrome = chromeFolder(home);
  if (profiles) {
    await fsp.mkdir(chrome, { recursive: true });
    const cache = Object.fromEntries(Object.entries(profiles).map(([id, name]) => [id, { name }]));
    await fsp.writeFile(
      path.join(chrome, "Local State"),
      JSON.stringify({ profile: { info_cache: cache } }),
    );
    if (withDb) {
      await fsp.mkdir(path.join(chrome, "Default", "Network"), { recursive: true });
      writeChromeDb(path.join(chrome, "Default", "Network", "Cookies"), {
        version,
        password,
        rows,
      });
    }
    if (other) {
      await fsp.mkdir(path.join(chrome, "Profile 2", "Network"), { recursive: true });
      writeChromeDb(path.join(chrome, "Profile 2", "Network", "Cookies"), {
        version,
        password: other.password,
        rows: other.rows,
      });
    }
  }
  const jar = fakeCookieJar(initial, jarOptions);
  const keychain = fakeKeychain(keychainPassword, keychainMode);
  const crypto = {
    deciphers: 0,
    passwords: [],
    pbkdf2Sync: (...args) => {
      crypto.passwords.push(args[0]);
      return pbkdf2Sync(...args);
    },
    createDecipheriv: (...args) => {
      crypto.deciphers += 1;
      return createDecipheriv(...args);
    },
  };
  const emitted = [];
  const logged = [];
  const begun = new Set();
  // The jar as the import sees it: with `beforeSite`, the first `set` of each site is preceded by that hook.
  const cookies = beforeSite
    ? {
        get: (filter) => jar.cookies.get(filter),
        set: async (details) => {
          const site = new URL(details.url).hostname;
          if (!begun.has(site)) {
            begun.add(site);
            await beforeSite(site, impl);
          }
          return jar.cookies.set(details);
        },
        remove: (url, name) => jar.cookies.remove(url, name),
        flushStore: () => jar.cookies.flushStore(),
      }
    : jar.cookies;
  let clock = NOW;
  const impl = createCookieImport({
    chromeProfilesEnv: {
      home,
      readFile: (file) => fsp.readFile(file),
      exists: createFileExists((file) => fsp.stat(file)),
    },
    chromeCookies: createChromeCookies({
      fs: {
        copyFile: fsp.copyFile,
        mkdtemp: fsp.mkdtemp,
        rm: fsp.rm,
        readdir: fsp.readdir,
        lstat: fsp.lstat,
        stat: fsp.stat,
      },
      tmpRoot,
      openDatabase: (file) => new DatabaseSync(file),
      now: () => Date.now(),
      uid: process.getuid(),
    }),
    keychain: keychain.keychain,
    cookies,
    nowSeconds: () => clock,
    emit: (progress) => emitted.push(structuredClone(progress)),
    log: (code, counts) => logged.push([code, counts]),
    encrypted: true,
    crypto,
  });
  return {
    impl,
    jar,
    keychain,
    crypto,
    emitted,
    logged,
    root,
    tmpRoot,
    chrome,
    password,
    advance: (seconds) => (clock += seconds),
    leftovers: () =>
      fs.readdirSync(tmpRoot).filter((name) => name.startsWith("jai-chrome-cookies-")),
  };
}

const scanned = async (box, profile = "Default") => {
  const result = await box.impl.scan({ source: "chrome", profile });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};
/** Whether the service is between jobs: a scan is not told `busy` (a profile that cannot be read answers some other code). */
const idle = async (box) =>
  (await box.impl.scan({ source: "chrome", profile: "Default" })).code !== "busy";
/** Imports every site of the profile, as the window does after it showed the Keychain guidance (`guided`). */
const importing = (box, profile = "Default", guided = true) =>
  box.impl.import({ source: "chrome", profile, guided });
/** Waits (a few ticks at a time) until `done()`; the real files are read between ticks. */
const until = async (done) => {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(done(), "gave up waiting");
};
/** Whether anything in `value` holds one of the sentinels. */
const holds = (value, sentinels) => {
  const text = joined(value);
  return sentinels.some((sentinel) => text.includes(sentinel));
};

/* ---------- What there is to import from, and the scan ---------- */

test("sources lists Chrome's profiles with whether each has a cookie file, and says whether the Browser's cookies are encrypted", async (t) => {
  const box = await setup(t, { rows: [], profiles: { Default: "Person 1", "Profile 2": "Work" } });
  assert.deepEqual(await box.impl.sources(), {
    ok: true,
    chrome: {
      profiles: [
        { id: "Default", name: "Person 1", hasCookies: true },
        { id: "Profile 2", name: "Work", hasCookies: false },
      ],
    },
    safari: null,
    encrypted: true,
  });
  const none = await setup(t, { profiles: null });
  assert.deepEqual(await none.impl.sources(), {
    ok: true,
    chrome: null,
    safari: null,
    encrypted: true,
  });
  const broken = await setup(t, { rows: [] });
  await fsp.writeFile(path.join(broken.chrome, "Local State"), "{ not json SENTINEL");
  assert.deepEqual(await broken.impl.sources(), { ok: false, code: "unreadable" });
});

test("a scan lists each site with the counts a listing of the file gives, with totals, and reads no key", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue()),
    row("a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row("a.example", random("n"), randomValue(), { expiresUnix: null }),
    row(".a.example", random("n"), randomValue(), { encrypt: "v11" }),
    row(".b.example", random("n"), randomValue(), { partitionKey: "https://top.example" }),
    row(".b.example", random("n"), randomValue(), { expiresUnix: NOW - DAY }),
    row(".c.example", random("n"), randomValue(), { encrypt: "plain" }),
  ];
  const box = await setup(t, { rows });
  const result = await scanned(box);
  const direct = listSites(
    await createChromeCookies({
      fs: {
        copyFile: fsp.copyFile,
        mkdtemp: fsp.mkdtemp,
        rm: fsp.rm,
        readdir: fsp.readdir,
        lstat: fsp.lstat,
        stat: fsp.stat,
      },
      tmpRoot: box.tmpRoot,
      openDatabase: (file) => new DatabaseSync(file),
      now: () => Date.now(),
      uid: process.getuid(),
    }).read(path.join(box.chrome, "Default", "Network", "Cookies")),
    { nowSeconds: NOW, sessionLifetimeSeconds: SESSION_LIFETIME_SECONDS },
  );
  assert.deepEqual(
    result.sites,
    direct.map((entry) => ({
      site: entry.site,
      importable: entry.importable,
      total: entry.total,
      session: entry.session,
      unreadable: entry.unsupported,
    })),
  );
  assert.deepEqual(
    result.sites.find((entry) => entry.site === "a.example"),
    {
      site: "a.example",
      importable: 3,
      total: 4,
      session: 1,
      unreadable: 1,
    },
  );
  assert.deepEqual(
    result.sites.find((entry) => entry.site === "b.example"),
    {
      site: "b.example",
      importable: 0,
      total: 2,
      session: 0,
      unreadable: 0,
    },
  );
  assert.deepEqual(result.totals, { sites: 3, total: 7, importable: 4, session: 1, unreadable: 1 });
  assert.equal(box.keychain.state.asked, 0, "a scan asks for no key");
  assert.equal(box.crypto.deciphers, 0, "and decrypts nothing");
  assert.deepEqual(box.jar.state.calls, [], "and touches no cookie");
  assert.deepEqual(box.leftovers(), []);
  assert.equal(
    holds(
      result,
      rows.flatMap((r) => [r.name, r.value]),
    ),
    false,
  );
  assert.equal(await idle(box), true);
});

test("a scan says whether the import will ask for the key: only a profile with an encrypted value needs it", async (t) => {
  const encrypted = await setup(t, {
    rows: [
      row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
      row(".a.example", random("n"), randomValue()),
    ],
  });
  assert.equal((await scanned(encrypted)).needsKey, true);
  const plain = await setup(t, {
    rows: [
      row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
      row(".b.example", random("n"), randomValue(), { encrypt: "plain" }),
    ],
  });
  assert.equal((await scanned(plain)).needsKey, false);
  // A value of a kind this reader does not use (v11) is not one the key would open: no prompt for it, as the import has none.
  const other = await setup(t, {
    rows: [row(".a.example", random("n"), randomValue(), { encrypt: "v11" })],
  });
  assert.equal((await scanned(other)).needsKey, false);
  const empty = await setup(t, { rows: [] });
  assert.equal((await scanned(empty)).needsKey, false);
  // And it is what the import does: a profile that needs no key asks for none, one that needs it asks once.
  await importing(plain);
  assert.equal(plain.keychain.state.asked, 0);
  await importing(encrypted);
  assert.equal(encrypted.keychain.state.asked, 1);
  assert.equal(holds(await scanned(encrypted), ["SENTINEL"]), false);
});

test("a scan says why it could not list: no Chrome, no cookie file, a Chrome that is too old, an unreadable file, bad requests", async (t) => {
  const none = await setup(t, { profiles: null });
  assert.deepEqual(await none.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "not-installed",
  });
  const noFile = await setup(t, { rows: [], withDb: false });
  assert.deepEqual(await noFile.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "no-cookie-file",
  });
  const old = await setup(t, {
    version: 23,
    rows: [row(".a.example", random("n"), randomValue())],
  });
  assert.deepEqual(await old.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "too-old",
  });
  assert.deepEqual(await importing(old), { ok: false, code: "too-old" });
  assert.equal(old.keychain.state.asked, 0);
  const box = await setup(t, { rows: [] });
  for (const bad of [
    { source: "safari", profile: "Default" },
    { source: "chrome", profile: "../../etc" },
    { source: "chrome", profile: "Nope" },
    { source: "chrome", profile: 5 },
    { source: "chrome" },
    {},
    null,
  ]) {
    assert.deepEqual(await box.impl.scan(bad), { ok: false, code: "bad-request" }, joined(bad));
    assert.deepEqual(await box.impl.import(bad), { ok: false, code: "bad-request" }, joined(bad));
  }
  // A file that is not a database: unreadable, and the folder it was copied to is gone.
  const broken = await setup(t, { rows: [] });
  await fsp.writeFile(path.join(broken.chrome, "Default", "Network", "Cookies"), "not a database");
  assert.deepEqual(await broken.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "unreadable",
  });
  assert.deepEqual(await importing(broken), { ok: false, code: "unreadable" });
  assert.deepEqual(broken.leftovers(), []);
  assert.deepEqual(broken.jar.state.calls, []);
});

test("a file macOS refuses is blocked, said apart from one that cannot be read: the cookie file for a scan and an import, the list of profiles for the sources", async (t) => {
  const box = await setup(t, { rows: [] });
  const file = path.join(box.chrome, "Default", "Network", "Cookies");
  await fsp.chmod(file, 0);
  assert.deepEqual(await box.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "blocked",
  });
  assert.deepEqual(await importing(box), { ok: false, code: "blocked" });
  assert.deepEqual(box.leftovers(), []);
  assert.deepEqual(box.jar.state.calls, []);
  await fsp.chmod(path.join(box.chrome, "Local State"), 0);
  assert.deepEqual(await box.impl.sources(), { ok: false, code: "blocked" });
  assert.deepEqual(await box.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "blocked",
  });
});

test("a folder macOS refuses is blocked too, not a Chrome or a cookie file that is not there", async (t) => {
  const box = await setup(t, { rows: [] });
  const refused = { ok: false, code: "blocked" };
  for (const folder of [path.join(box.chrome, "Default", "Network"), box.chrome]) {
    await fsp.chmod(folder, 0);
    try {
      assert.deepEqual(await box.impl.sources(), refused, folder);
      assert.deepEqual(await box.impl.scan({ source: "chrome", profile: "Default" }), refused);
      assert.deepEqual(await importing(box), refused);
    } finally {
      await fsp.chmod(folder, 0o700);
    }
  }
  assert.deepEqual(box.jar.state.calls, []);
});

/* ---------- What is read, decrypted and asked ---------- */

test("an import takes every site of the profile and decrypts every encrypted row of it, and none of another profile's", async (t) => {
  const sites = ["a", "b", "c", "d", "e"].map((letter) => `${letter}.example`);
  const rows = sites.flatMap((site) => [
    row(`.${site}`, random("n"), randomValue()),
    row(site, random("n"), randomValue()),
  ]);
  rows.push(row(".e.example", random("n"), randomValue(), { encrypt: "plain" }));
  rows.push(row(".e.example", random("n"), randomValue(), { encrypt: "v11" }));
  const otherPassword = randomPassword();
  const other = {
    password: otherPassword,
    rows: [
      row(".elsewhere.example", random("n"), randomValue()),
      row(".elsewhere.example", random("n"), randomValue()),
    ],
  };
  const box = await setup(t, {
    rows,
    other,
    profiles: { Default: "Person 1", "Profile 2": "Work" },
  });
  const result = await importing(box);
  assert.equal(result.ok, true, joined(result));
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.imported, entry.status]),
    [
      ["a.example", 2, "ok"],
      ["b.example", 2, "ok"],
      ["c.example", 2, "ok"],
      ["d.example", 2, "ok"],
      ["e.example", 3, "partial"],
    ],
  );
  assert.equal(result.results[4].unreadable, 1, "the v11 row could not be read");
  assert.deepEqual(result.cancelled, []);
  // The ten encrypted rows of Default, and not the other profile's two: they were never read.
  assert.equal(box.crypto.deciphers, 10);
  assert.equal(box.keychain.state.asked, 1, "one prompt for the whole profile");
  assert.equal(
    box.jar.state.cookies.some((cookie) => cookie.domain.includes("elsewhere")),
    false,
  );
  // And the other profile imports on its own, with its own key.
  const second = await setup(t, {
    rows,
    other,
    keychainPassword: otherPassword,
    profiles: { Default: "Person 1", "Profile 2": "Work" },
  });
  const elsewhere = await importing(second, "Profile 2");
  assert.deepEqual(
    elsewhere.results.map((entry) => [entry.site, entry.imported]),
    [["elsewhere.example", 2]],
  );
  assert.equal(second.crypto.deciphers, 2);
  assert.deepEqual(
    second.jar.state.cookies.map((cookie) => cookie.domain),
    [".elsewhere.example", ".elsewhere.example"],
  );
  assert.deepEqual(box.leftovers(), []);
});

test("the store is read whole once, and each site then asks only for its own domain", async (t) => {
  const rows = ["a", "b", "c", "d"].map((letter) =>
    row(`.${letter}.example`, random("n"), randomValue()),
  );
  const box = await setup(t, { rows });
  await importing(box);
  const gets = box.jar.of("get");
  assert.equal(
    gets.filter((call) => call[1] === null && call[2] === null).length,
    1,
    "one read of everything",
  );
  assert.deepEqual(
    gets.filter((call) => call[1] !== null).map((call) => call[1]),
    ["a.example", "b.example", "c.example", "d.example"],
    "and one read of its own for each site",
  );
});

test("a profile whose values are all plain is imported with no Keychain call and no keychain event", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".b.example", random("n"), randomValue(), { encrypt: "plain" }),
  ];
  const box = await setup(t, { rows });
  const result = await importing(box);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.results.map((entry) => entry.imported),
    [2, 1],
  );
  assert.equal(box.keychain.state.asked, 0, "no Keychain call");
  assert.equal(box.crypto.deciphers, 0);
  assert.equal(
    box.emitted.some((event) => event.phase === "keychain"),
    false,
  );
  // One encrypted row asks once.
  const mixed = await setup(t, { rows: [...rows, row(".c.example", random("n"), randomValue())] });
  assert.equal((await importing(mixed)).ok, true);
  assert.equal(mixed.keychain.state.asked, 1);
  assert.deepEqual(
    mixed.emitted.filter((event) => event.phase === "keychain"),
    [{ phase: "keychain" }],
  );
});

test("an empty profile imports nothing and asks for nothing", async (t) => {
  const box = await setup(t, { rows: [] });
  assert.deepEqual(await importing(box), { ok: true, results: [], cancelled: [] });
  assert.equal(box.keychain.state.asked, 0);
});

test("a refused Keychain sets nothing and is told as refused, with only the exit code logged", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue())];
  const box = await setup(t, { rows, keychainMode: "deny" });
  assert.deepEqual(await importing(box), { ok: false, code: "refused" });
  assert.deepEqual(box.jar.state.calls, []);
  assert.deepEqual(
    box.logged.filter(([code]) => code === "keychain-refused"),
    [["keychain-refused", { exit: 128 }]],
  );
  assert.equal(joined(box.logged).includes("SENTINEL"), false);
  assert.deepEqual(box.leftovers(), []);
  assert.equal(await idle(box), true);
  // A refusal with no exit code (a command that did not run) is the same state, and logs no counts.
  const other = await setup(t, { rows, keychainMode: "unknown" });
  assert.deepEqual(await importing(other), { ok: false, code: "refused" });
  assert.deepEqual(
    other.logged.filter(([code]) => code === "keychain-refused"),
    [["keychain-refused", undefined]],
  );
});

test("a key that does not decrypt (a wrong password) sets nothing", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue()),
    row("a.example", random("n"), randomValue()),
  ];
  const box = await setup(t, { rows, keychainPassword: randomPassword() });
  assert.deepEqual(await importing(box), { ok: false, code: "decrypt" });
  assert.deepEqual(box.jar.state.calls, [], "nothing was set, and the store was not even read");
  assert.equal(
    box.logged.some(([code]) => code === "decrypt-failed"),
    true,
  );
});

test("the password the service was given is zeroed once the key is derived", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue())];
  const box = await setup(t, { rows });
  await importing(box);
  assert.equal(box.crypto.passwords.length, 1);
  assert.ok(
    box.crypto.passwords[0].every((byte) => byte === 0),
    "zeroed",
  );
});

/* ---------- Per site: set, remove the stale, set again ---------- */

test("every cookie of a site is set as a mapped cookie, with the session ones given a lifetime of 400 days", async (t) => {
  const rows = [
    row(".a.example", "dom", randomValue(), { sameSite: 1, httpOnly: true }),
    row("a.example", "own", randomValue(), { secure: true, sameSite: 0 }),
    row("a.example", "__Host-h", randomValue()),
    row(".a.example", "sess", randomValue(), { expiresUnix: null }),
    row(".a.example", "gone", randomValue(), { expiresUnix: NOW - DAY }),
    row(".a.example", "chips", randomValue(), { partitionKey: "https://top.example" }),
    row(".a.example", "v11", randomValue(), { encrypt: "v11" }),
  ];
  const box = await setup(t, { rows });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 4,
      unreadable: 1,
      rejected: 1, // the partitioned one
      expired: 1, // counted apart: it is not one the site lost
      staleLeft: 0,
      session: 1,
      status: "partial",
    },
  ]);
  const dom = box.jar.find(".a.example", "dom");
  assert.equal(dom.hostOnly, false);
  assert.equal(dom.httpOnly, true);
  assert.equal(dom.sameSite, "lax");
  assert.equal(box.jar.find("a.example", "own").hostOnly, true);
  assert.equal(box.jar.find("a.example", "own").sameSite, "no_restriction");
  assert.equal(box.jar.find("a.example", "__Host-h").hostOnly, true);
  assert.equal(box.jar.find(".a.example", "sess").expirationDate, NOW + SESSION_LIFETIME_SECONDS);
  assert.equal(SESSION_LIFETIME_SECONDS, 400 * DAY);
  assert.equal(dom.expirationDate, NOW + 30 * DAY, "a cookie with an expiry keeps it");
  assert.equal(box.jar.state.flushes, 1, "the store is flushed once, at the end");
});

test("a re-import replaces a value and removes the cookies the site had that Chrome no longer has", async (t) => {
  const kept = random("kept");
  const rows = [
    row(".a.example", kept, randomValue()),
    row("a.example", random("o"), randomValue()),
  ];
  const stale = random("stale");
  const box = await setup(t, {
    rows,
    initial: [
      { host: ".a.example", name: kept, value: "OLD_VALUE_SENTINEL" },
      { host: ".a.example", name: stale, value: randomValue() },
      { host: "a.example", name: stale, value: randomValue(), path: "/deep" },
      { host: "other.example", name: stale, value: randomValue() },
    ],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 2,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
  assert.notEqual(box.jar.find(".a.example", kept).value, "OLD_VALUE_SENTINEL");
  assert.equal(box.jar.find(".a.example", stale), undefined, "the stale cookie is gone");
  assert.equal(box.jar.find("a.example", stale, "/deep"), undefined);
  assert.notEqual(
    box.jar.find("other.example", stale),
    undefined,
    "a site that is not in the profile is not touched",
  );
});

test("a host-only cookie and a domain cookie of one name are two cookies, and removing a stale one never costs the imported one", async (t) => {
  // Chrome has `a.example sid` (host-only). The store has a stale `.a.example sid`. The import sets the first and removes the second by
  // address and name, which also takes the first: it is set again.
  const rows = [row("a.example", "sid", randomValue())];
  const box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: randomValue() }],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
  assert.notEqual(box.jar.find("a.example", "sid"), undefined, "the imported cookie is there");
  assert.equal(box.jar.find(".a.example", "sid"), undefined, "the stale one is gone");
  assert.equal(box.jar.of("set").length, 2, "set, then set again after the removal took it");
  assert.equal(box.jar.of("remove").length, 1);
});

test("a stale removal that would take a cookie of another site is skipped and counted as left", async (t) => {
  // `www.a.example` is imported, and has a stale `sid`. Removing it by address and name would take `.a.example`'s `sid`, which belongs to
  // `a.example`: a site this profile does not have.
  const rows = [row("www.a.example", random("n"), randomValue())];
  const box = await setup(t, {
    rows,
    initial: [
      { host: "www.a.example", name: "sid", value: randomValue() },
      { host: ".a.example", name: "sid", value: "PARENT_SENTINEL" },
      { host: "www.a.example", name: "gone", value: randomValue() },
    ],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "www.a.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 1,
      session: 0,
      status: "partial",
    },
  ]);
  assert.equal(
    box.jar.find(".a.example", "sid").value,
    "PARENT_SENTINEL",
    "the parent's cookie is untouched",
  );
  assert.notEqual(
    box.jar.find("www.a.example", "sid"),
    undefined,
    "the skipped stale cookie stays",
  );
  assert.equal(
    box.jar.find("www.a.example", "gone"),
    undefined,
    "the one that is safe to remove is removed",
  );
  assert.deepEqual(
    box.jar.of("remove").map((call) => call[2]),
    ["gone"],
  );
});

test("when the parent and the subdomain are both imported, a stale removal never takes the parent's imported cookie, in either order", async (t) => {
  const stale = { host: "www.a.example", name: "sid", value: randomValue() };
  for (const order of [
    ["www.a.example", ".a.example"],
    [".a.example", "www.a.example"],
  ]) {
    const rows = order.map((host) =>
      row(host, host.startsWith("www") ? "other" : "sid", randomValue()),
    );
    const box = await setup(t, { rows, initial: [stale] });
    const result = await importing(box);
    assert.equal(result.ok, true);
    assert.notEqual(
      box.jar.find(".a.example", "sid"),
      undefined,
      `the parent's imported cookie is there (${order[0]} first)`,
    );
    assert.notEqual(box.jar.find("www.a.example", "other"), undefined);
    const www = result.results.find((entry) => entry.site === "www.a.example");
    // First, the removal takes nothing of the parent's (it is not set yet) and the stale cookie goes; second, the parent's cookie is
    // there, so the removal is skipped and the stale one is counted as left.
    if (order[0] === "www.a.example") {
      assert.equal(box.jar.find("www.a.example", "sid"), undefined);
      assert.equal(www.staleLeft, 0);
    } else {
      assert.notEqual(box.jar.find("www.a.example", "sid"), undefined);
      assert.equal(www.staleLeft, 1);
    }
  }
});

test("a path is keyed as the removal address writes it: a space, a caret, a percent sign", async (t) => {
  const paths = ["/a b", "/a^b", "/50%", "/a?b", "/é"];
  const names = paths.map((_, index) => `p${index}`);
  const rows = paths.map((p, index) => row(".a.example", names[index], randomValue(), { path: p }));
  const initial = paths.flatMap((p, index) => [
    { host: ".a.example", name: names[index], value: randomValue(), path: p },
    { host: ".a.example", name: `old${index}`, value: randomValue(), path: p },
  ]);
  const box = await setup(t, { rows, initial });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: paths.length,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
  assert.deepEqual(
    box.jar.state.cookies.map((cookie) => cookie.name).sort(),
    [...names].sort(),
    "the stale cookies of each path are gone, the imported ones stay",
  );
});

test("a site with nothing the store accepts changes none of its existing cookies", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue(), { expiresUnix: NOW - DAY }),
    row(".a.example", random("n"), randomValue(), { path: "/x/../y" }),
  ];
  const box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "keep", value: randomValue() }],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 0,
      unreadable: 0,
      rejected: 1, // a path the store would write another way
      expired: 1,
      staleLeft: 0,
      session: 0,
      status: "none",
    },
  ]);
  assert.deepEqual(box.jar.of("remove"), []);
  assert.deepEqual(box.jar.of("set"), []);
  assert.deepEqual(box.jar.names(), [".a.example/ keep"], "the store is as it was");
});

test("a set the store refuses makes the site partial and keeps the stale cookies; when every set is refused the site's cookies are as they were", async (t) => {
  const bad = random("big");
  const good = random("ok");
  const rows = [row(".a.example", bad, randomValue()), row(".a.example", good, randomValue())];
  const initial = [{ host: ".a.example", name: "stale", value: randomValue() }];
  const box = await setup(t, {
    rows,
    initial,
    jarOptions: { reject: (details) => details.name === bad },
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 1,
      unreadable: 0,
      rejected: 1,
      expired: 0,
      staleLeft: 1,
      session: 0,
      status: "partial",
    },
  ]);
  assert.notEqual(box.jar.find(".a.example", "stale"), undefined, "the stale cookie stays");
  assert.deepEqual(box.jar.of("remove"), []);

  const all = await setup(t, { rows, initial, jarOptions: { reject: () => true } });
  const none = await importing(all);
  assert.deepEqual(none.results, [
    {
      site: "a.example",
      imported: 0,
      unreadable: 0,
      rejected: 2,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "failed",
    },
  ]);
  assert.deepEqual(all.jar.names(), [".a.example/ stale"], "the existing cookies are untouched");
});

test("a cookie the store refuses because an HttpOnly one is in the way is set after that one is removed", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { httpOnly: false })];
  const box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD", httpOnly: true }],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
  assert.equal(box.jar.find(".a.example", "sid").httpOnly, false);
  assert.notEqual(box.jar.find(".a.example", "sid").value, "OLD");
  assert.deepEqual(
    box.jar.state.calls
      .filter((call) => ["set", "remove"].includes(call[0]))
      .map((call) => call[0]),
    ["set", "remove", "set"],
    "refused, removed, set again",
  );
});

test("an HttpOnly cookie that cannot be removed without taking another site's is left, and the cookie counts as rejected", async (t) => {
  const rows = [row("www.a.example", "sid", randomValue(), { httpOnly: false })];
  const box = await setup(t, {
    rows,
    initial: [
      { host: "www.a.example", name: "sid", value: "OLD", httpOnly: true },
      { host: ".a.example", name: "sid", value: "PARENT_SENTINEL" },
    ],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "www.a.example",
      imported: 0,
      unreadable: 0,
      rejected: 1,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "failed",
    },
  ]);
  assert.deepEqual(box.jar.of("remove"), []);
  assert.equal(box.jar.find(".a.example", "sid").value, "PARENT_SENTINEL");
  assert.equal(box.jar.find("www.a.example", "sid").value, "OLD");
});

test("an HttpOnly cookie that is replaced by an HttpOnly one needs no removal", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { httpOnly: true })];
  const box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD", httpOnly: true }],
  });
  const result = await importing(box);
  assert.equal(result.results[0].status, "ok");
  assert.deepEqual(box.jar.of("remove"), []);
});

test("a store that fails to answer fails the import cleanly, and nothing it threw is passed on", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue(), { encrypt: "plain" })];
  const box = await setup(t, { rows, jarOptions: { failGet: true } });
  const result = await importing(box);
  assert.deepEqual(result, { ok: false, code: "failed" });
  assert.equal(joined([result, box.logged, box.emitted]).includes("SENTINEL"), false);
  assert.equal(await idle(box), true);
});

/* ---------- One job at a time ---------- */

test("a second request while one runs is told busy", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue())];
  const box = await setup(t, { rows, keychainMode: "hang" });
  const first = importing(box);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await idle(box), false, "a job is running");
  assert.deepEqual(await box.impl.scan({ source: "chrome", profile: "Default" }), {
    ok: false,
    code: "busy",
  });
  assert.deepEqual(await importing(box), { ok: false, code: "busy" });
  box.impl.cancel();
  assert.deepEqual(await first, { ok: false, code: "cancelled" });
  assert.equal(await idle(box), true, "the job is over before the answer is");
  // `sources` is a read that needs no job.
  assert.equal((await box.impl.sources()).ok, true);
});

test("cancel while the Keychain prompt is up ends the wait, kills the command and sets nothing", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue())];
  const box = await setup(t, { rows, keychainMode: "hang" });
  const pending = importing(box);
  await until(() => box.keychain.state.asked > 0);
  assert.deepEqual(box.emitted, [{ phase: "keychain" }]);
  box.impl.cancel();
  assert.deepEqual(await pending, { ok: false, code: "cancelled" });
  assert.equal(box.keychain.state.killed, true, "the runner's signal was aborted");
  assert.deepEqual(box.jar.state.calls, []);
  assert.deepEqual(box.leftovers(), []);
  // Nothing is held over: the next import starts clean.
  const again = await setup(t, { rows });
  assert.equal((await importing(again)).ok, true);
});

test("cancel between sites leaves the sites done as they are and lists the rest as not imported", async (t) => {
  const rows = ["a", "b", "c"].map((letter) =>
    row(`.${letter}.example`, random("n"), randomValue(), { encrypt: "plain" }),
  );
  const box = await setup(t, {
    rows,
    // The person cancels as the first site is begun: it is finished, and the next is not started.
    beforeSite: async (site, impl) => {
      if (site === "a.example") impl.cancel();
    },
  });
  const result = await importing(box);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.status]),
    [["a.example", "ok"]],
  );
  assert.deepEqual(result.cancelled, ["b.example", "c.example"]);
  assert.notEqual(box.jar.find(".a.example", rows[0].name), undefined);
  assert.equal(box.jar.find(".b.example", rows[1].name), undefined);
  assert.equal(box.jar.state.flushes, 1);
  assert.deepEqual(
    box.emitted.filter((event) => event.phase === "site").map((event) => event.site),
    ["a.example"],
  );
});

test("stop cancels and resolves when the job has ended", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue())];
  const box = await setup(t, { rows, keychainMode: "hang" });
  const pending = importing(box);
  await until(() => box.keychain.state.asked > 0);
  await box.impl.stop();
  assert.equal(await idle(box), true);
  assert.deepEqual(await pending, { ok: false, code: "cancelled" });
  await box.impl.stop();
});

/* ---------- Progress and what is told ---------- */

test("progress counts the sites", async (t) => {
  const rows = ["a", "b"].map((letter) =>
    row(`.${letter}.example`, random("n"), randomValue(), { encrypt: "plain" }),
  );
  const box = await setup(t, { rows });
  await importing(box);
  assert.deepEqual(box.emitted, [
    { phase: "site", site: "a.example", index: 1, total: 2 },
    { phase: "site", site: "b.example", index: 2, total: 2 },
  ]);
});

/* ---------- The reviewer's probes ---------- */

test("a path with a backslash is left out: the store would keep it as another path, and the import could not find it again", async (t) => {
  const rows = [
    row(".a.example", "sid", randomValue(), { encrypt: "plain", path: "/a\\b" }),
    row(".a.example", "ok", randomValue(), { encrypt: "plain" }),
  ];
  const box = await setup(t, { rows });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 1,
      unreadable: 0,
      rejected: 1,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "partial",
    },
  ]);
  assert.deepEqual(
    box.jar.names(),
    [".a.example/ ok"],
    "only the cookie with a path of its own is set",
  );
  // And importing again changes nothing, where a cookie stored as `/a/b` and keyed as `/a%5Cb` was set again each time.
  assert.deepEqual((await importing(box)).results, result.results);
  assert.deepEqual(box.jar.of("remove"), []);
});

test("a set the store refuses for another reason leaves an existing HttpOnly cookie where it is", async (t) => {
  const big = "x".repeat(4200);
  const box = await setup(t, {
    rows: [row("b.example", "sid", big, { encrypt: "plain" })],
    initial: [{ host: "b.example", name: "sid", value: "OLD_HTTP_ONLY", httpOnly: true }],
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "b.example",
      imported: 0,
      unreadable: 0,
      rejected: 1,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "failed",
    },
  ]);
  assert.deepEqual(
    box.jar.of("remove"),
    [],
    "the HttpOnly cookie was not removed to make room for a cookie the store would refuse anyway",
  );
  assert.equal(box.jar.find("b.example", "sid").value, "OLD_HTTP_ONLY");
  assert.equal(box.jar.find("b.example", "sid").httpOnly, true);
});

test("an HttpOnly cookie that is refused never removes the one that is there, whatever the refusal says", async (t) => {
  const rows = [row("b.example", "sid", randomValue(), { encrypt: "plain", httpOnly: true })];
  for (const message of [
    "Failed to set cookie - EXCLUDE_OVERWRITE_HTTP_ONLY",
    "SENTINEL_OTHER_REFUSAL",
  ]) {
    const box = await setup(t, {
      rows,
      initial: [{ host: "b.example", name: "sid", value: "OLD_HTTP_ONLY", httpOnly: true }],
      jarOptions: { rejectWith: () => message },
    });
    const result = await importing(box);
    assert.equal(result.results[0].status, "failed", message);
    assert.deepEqual(box.jar.of("remove"), [], message);
    assert.equal(box.jar.find("b.example", "sid").value, "OLD_HTTP_ONLY", message);
  }
});

test("only a refusal that names the HttpOnly rule makes room: another message over an HttpOnly cookie does not", async (t) => {
  const rows = [row("b.example", "sid", randomValue(), { encrypt: "plain", httpOnly: false })];
  const initial = [{ host: "b.example", name: "sid", value: "OLD", httpOnly: true }];
  for (const [message, removed] of [
    ["Failed to set cookie - EXCLUDE_OVERWRITE_HTTP_ONLY", 1],
    ["The cookie would have overwritten an HttpOnly cookie, and was not allowed to do so.", 1],
    ["Failed to set cookie - EXCLUDE_INVALID_PREFIX", 0],
    ["Failed to set cookie - EXCLUDE_DOMAIN_NON_ASCII", 0],
  ]) {
    let refused = 0;
    const box = await setup(t, {
      rows,
      initial,
      // The first set is refused with the message, and the next is let through, as it is once the cookie in the way is gone.
      jarOptions: { strictHttpOnly: false, rejectWith: () => (refused++ === 0 ? message : null) },
    });
    const result = await importing(box);
    assert.equal(box.jar.of("remove").length, removed, message);
    assert.equal(result.results[0].status, removed ? "ok" : "failed", message);
  }
});

test("a cookie that a page sets for another site during the import is not taken by a stale removal", async (t) => {
  let box;
  box = await setup(t, {
    rows: [row("www.f.example", "x", randomValue(), { encrypt: "plain" })],
    initial: [{ host: "www.f.example", name: "sid", value: "STALE" }],
    // After the import has read the store, a page sets the parent's `sid`, which the removal of the subdomain's stale one would also take.
    beforeSite: async (site) => {
      if (site === "www.f.example")
        await box.jar.cookies.set({
          url: "https://f.example/",
          name: "sid",
          value: "PAGE_VALUE",
          domain: ".f.example",
        });
    },
  });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "www.f.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 1,
      session: 0,
      status: "partial",
    },
  ]);
  assert.equal(
    box.jar.find(".f.example", "sid").value,
    "PAGE_VALUE",
    "the page's cookie is still there",
  );
  assert.notEqual(
    box.jar.find("www.f.example", "sid"),
    undefined,
    "and the stale one that would have taken it",
  );
  assert.deepEqual(box.jar.of("remove"), []);
  // The cookies of that name were read just before the removal that was skipped, and not the whole store again.
  assert.equal(box.jar.of("get").filter((call) => call[2] === "sid").length, 1);
});

test("an HttpOnly cookie that a page sets after the import read the store is still removed to make room, and set again", async (t) => {
  let box;
  box = await setup(t, {
    rows: [row("b.example", "sid", randomValue(), { encrypt: "plain", httpOnly: false })],
    // Nothing is in the way when the import reads the store; before the import sets its first cookie a page sets an HttpOnly cookie of the same key.
    beforeSite: async (site) => {
      if (site === "b.example")
        await box.jar.cookies.set({
          url: "https://b.example/",
          name: "sid",
          value: "PAGE_HTTP_ONLY",
          httpOnly: true,
        });
    },
  });
  assert.deepEqual(box.jar.names(), [], "nothing is in the store to begin with");
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "b.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
  assert.equal(
    box.jar.find("b.example", "sid").httpOnly,
    false,
    "the imported cookie replaced the page's",
  );
  assert.notEqual(box.jar.find("b.example", "sid").value, "PAGE_HTTP_ONLY");
  assert.deepEqual(
    box.jar.state.calls
      .filter(
        (call) => ["set", "remove"].includes(call[0]) && new URL(call[1]).hostname === "b.example",
      )
      .map((call) => call[0]),
    ["set", "set", "remove", "set"],
    "the page's set, the import's refused set, the removal, the import's set again",
  );
});

test("the HttpOnly cookie that appeared is not removed when that would take another site's cookie", async (t) => {
  let box;
  box = await setup(t, {
    rows: [row("www.b.example", "sid", randomValue(), { encrypt: "plain", httpOnly: false })],
    beforeSite: async (site) => {
      if (site === "www.b.example") {
        await box.jar.cookies.set({
          url: "https://www.b.example/",
          name: "sid",
          value: "PAGE_HTTP_ONLY",
          httpOnly: true,
        });
        await box.jar.cookies.set({
          url: "https://b.example/",
          name: "sid",
          value: "PARENT_VALUE",
          domain: ".b.example",
        });
      }
    },
  });
  const result = await importing(box);
  assert.equal(result.results[0].status, "failed");
  assert.deepEqual(box.jar.of("remove"), []);
  assert.equal(box.jar.find("www.b.example", "sid").value, "PAGE_HTTP_ONLY");
  assert.equal(box.jar.find(".b.example", "sid").value, "PARENT_VALUE");
});

test("a store that cannot be asked which cookies a removal would take is not asked to remove", async (t) => {
  const box = await setup(t, {
    rows: [row("www.f.example", "x", randomValue(), { encrypt: "plain" })],
    initial: [
      { host: "www.f.example", name: "sid", value: "STALE" },
      { host: ".f.example", name: "sid", value: "PARENT_VALUE" },
    ],
    jarOptions: { failGetWhen: (filter) => filter.name === "sid" },
  });
  const result = await importing(box);
  assert.deepEqual(box.jar.of("remove"), []);
  assert.equal(box.jar.find(".f.example", "sid").value, "PARENT_VALUE");
  assert.deepEqual(
    [result.results[0].imported, result.results[0].staleLeft, result.results[0].status],
    [1, 1, "partial"],
  );
});

test("a blocking HttpOnly cookie is checked against the cookies that are there now, too", async (t) => {
  let box;
  box = await setup(t, {
    rows: [row("www.f.example", "sid", randomValue(), { encrypt: "plain", httpOnly: false })],
    initial: [{ host: "www.f.example", name: "sid", value: "OLD", httpOnly: true }],
    beforeSite: async (site) => {
      if (site === "www.f.example")
        await box.jar.cookies.set({
          url: "https://f.example/",
          name: "sid",
          value: "PAGE_VALUE",
          domain: ".f.example",
        });
    },
  });
  const result = await importing(box);
  assert.equal(result.results[0].status, "failed");
  assert.equal(box.jar.find(".f.example", "sid").value, "PAGE_VALUE");
  assert.deepEqual(box.jar.of("remove"), []);
});

test("a site whose rows are all expired is `none`, a site with some is `ok`, and a partitioned one is `none` and counted as left out", async (t) => {
  const rows = [
    row(".c.example", "good", "g", { encrypt: "plain" }),
    row(".c.example", "dead", "d", { encrypt: "plain", expiresUnix: NOW - DAY }),
    row(".d.example", "dead", "d", { encrypt: "plain", expiresUnix: NOW - DAY }),
    row(".e.example", "chips", "c", { encrypt: "plain", partitionKey: "https://top.example" }),
    row(".g.example", "v11", "v", { encrypt: "v11" }),
  ];
  const box = await setup(t, { rows });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "c.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 1,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
    {
      site: "d.example",
      imported: 0,
      unreadable: 0,
      rejected: 0,
      expired: 1,
      staleLeft: 0,
      session: 0,
      status: "none",
    },
    {
      site: "e.example",
      imported: 0,
      unreadable: 0,
      rejected: 1,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "none",
    },
    {
      site: "g.example",
      imported: 0,
      unreadable: 1,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "none",
    },
  ]);
  // A site that is `none` is not touched and not read.
  assert.deepEqual(box.jar.names(), [".c.example/ good"]);
  const logged = box.logged.find(([code]) => code === "import");
  assert.deepEqual(logged[1], { sites: 4, ok: 1, partial: 0, none: 3, failed: 0, cancelled: 0 });
});

test("a site is `failed` when the store refused every cookie, and `none` is never used for that", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  const box = await setup(t, { rows, jarOptions: { reject: () => true } });
  assert.equal((await importing(box)).results[0].status, "failed");
  const throwing = await setup(t, { rows, jarOptions: { failGet: true } });
  assert.deepEqual(await importing(throwing), { ok: false, code: "failed" });
});

test("a cookie's value is read out of the store only to compare what a walked site held before and after: never for another site, and never in an answer, an event or a log", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  const box = await setup(t, {
    rows,
    initial: [
      { host: ".a.example", name: "old", value: "STORE_VALUE_SENTINEL" },
      { host: "www.a.example", name: "sid", value: "STORE_VALUE_SENTINEL_2" },
      { host: "other.example", name: "sid", value: "STORE_VALUE_SENTINEL_3" },
    ],
  });
  const looked = new Set();
  const get = box.jar.cookies.get;
  box.jar.cookies.get = async (filter) =>
    (await get(filter)).map((cookie) => {
      const trapped = { ...cookie };
      Object.defineProperty(trapped, "value", {
        enumerable: true,
        get() {
          looked.add(cookie.domain);
          return cookie.value;
        },
      });
      return trapped;
    });
  const result = await importing(box);
  assert.equal(result.ok, true);
  assert.ok(box.jar.of("get").length >= 2, "the store was read, whole and by site");
  assert.deepEqual([...looked], [".a.example"], "only the site that is walked has its values read");
  const sentinels = ["STORE_VALUE_SENTINEL", rows[0].value];
  assert.equal(holds([result, box.emitted, box.logged], sentinels), false);
});

test("no value and no cookie name is in an answer, an event or a log line, and no error carries a message", async (t) => {
  const names = [random("name"), random("name"), random("name")];
  const values = [randomValue(), randomValue(), randomValue()];
  const rows = [
    row(".a.example", names[0], values[0]),
    row("a.example", names[1], values[1], { encrypt: "plain" }),
    row(".b.example", names[2], values[2], { encrypt: "v11" }),
  ];
  const box = await setup(t, {
    rows,
    jarOptions: { reject: (details) => details.name === names[1] },
  });
  const scan = await scanned(box);
  const result = await importing(box);
  const sentinels = [...names, ...values, box.password.toString(), "SENTINEL"];
  assert.equal(holds([scan, result, box.emitted, box.logged], sentinels), false);
  assert.equal(result.ok, true);
  // Only numbers, strings from a fixed list, and the sites.
  for (const [code, counts] of box.logged) {
    assert.match(code, /^[a-z-]+$/);
    for (const value of Object.values(counts ?? {})) assert.equal(typeof value, "number");
  }
  // Even when everything fails.
  const failing = await setup(t, { rows, jarOptions: { failGet: true, reject: () => true } });
  const answer = await importing(failing);
  assert.equal(holds([answer, failing.emitted, failing.logged], sentinels), false);
});

/* ---------- After the review of B PR 4a-2 ---------- */

test("an import that needs the key and was not told the guidance was shown answers needs-guidance before it asks for anything", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".b.example", random("n"), randomValue()),
  ];
  const box = await setup(t, { rows });
  // The window's scan said no key was needed (the file had no encrypted value then); now it has one.
  for (const guided of [undefined, false, "true", 1, null]) {
    const answer = await box.impl.import({ source: "chrome", profile: "Default", guided });
    assert.deepEqual(answer, { ok: false, code: "needs-guidance" }, String(guided));
  }
  assert.equal(box.keychain.state.asked, 0, "the Keychain was not asked");
  assert.deepEqual(
    box.emitted.filter((event) => event.phase === "keychain"),
    [],
    "and no keychain event says it was",
  );
  assert.deepEqual(box.jar.state.calls, [], "nothing was set or read");
  assert.deepEqual(box.leftovers(), [], "no copy of Chrome's file is left");
  assert.equal(await idle(box), true);
  // Told that the guidance was shown, the same import asks, once.
  const done = await importing(box);
  assert.equal(done.ok, true);
  assert.equal(box.keychain.state.asked, 1);
  assert.deepEqual(
    box.emitted.filter((event) => event.phase === "keychain"),
    [{ phase: "keychain" }],
  );
});

test("a profile that needs no key is imported whether or not the guidance was shown", async (t) => {
  const rows = [row(".a.example", random("n"), randomValue(), { encrypt: "plain" })];
  for (const guided of [undefined, false, true]) {
    const box = await setup(t, { rows });
    const answer = await box.impl.import({ source: "chrome", profile: "Default", guided });
    assert.equal(answer.ok, true, String(guided));
    assert.equal(box.keychain.state.asked, 0);
  }
});

test("the scan's needsKey, the import's guidance check and the Keychain call are one test", async (t) => {
  // Rows of every kind a file can hold: whatever the scan calls needing a key is what the import refuses to read unguided and asks the
  // Keychain for, and nothing else is.
  const kinds = {
    v10: [row(".a.example", random("n"), randomValue())],
    plain: [row(".a.example", random("n"), randomValue(), { encrypt: "plain" })],
    v11: [row(".a.example", random("n"), randomValue(), { encrypt: "v11" })],
    mixed: [
      row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
      row(".b.example", random("n"), randomValue()),
    ],
    none: [],
  };
  for (const [kind, rows] of Object.entries(kinds)) {
    const box = await setup(t, { rows });
    const needs = (await scanned(box)).needsKey;
    const unguided = await box.impl.import({ source: "chrome", profile: "Default", guided: false });
    assert.equal(unguided.ok === false && unguided.code === "needs-guidance", needs, kind);
    assert.equal(box.keychain.state.asked, 0, `${kind}: unguided never asks`);
    await importing(box);
    assert.equal(
      box.keychain.state.asked,
      needs ? 1 : 0,
      `${kind}: guided asks exactly when needed`,
    );
  }
});

test("a site the scan counted as importable that comes back with nothing set is a site with nothing imported, with its reason", async (t) => {
  // b.example's rows were encrypted for another host: the scan cannot tell (it decrypts nothing), the import cannot read them.
  const rows = [
    row(".a.example", random("n"), randomValue()),
    row(".b.example", random("n"), randomValue(), { hashHost: "someone-else.example" }),
    row(".b.example", random("n"), randomValue(), { hashHost: "someone-else.example" }),
  ];
  const box = await setup(t, { rows });
  const scan = await scanned(box);
  assert.equal(scan.sites.find((entry) => entry.site === "b.example").importable, 2);
  const result = await importing(box);
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.status, entry.imported, entry.unreadable]),
    [
      ["a.example", "ok", 1, 0],
      ["b.example", "failed", 0, 2],
    ],
    "listed as nothing imported, with the cookies that could not be read",
  );
  assert.equal("changed" in result.results[1], false, "its cookies in JAI are as they were");
  assert.deepEqual(
    box.jar.names().filter((name) => name.includes("b.example")),
    [],
  );
});

test("a site whose cookies are all refused by the mapping, though the scan counted them, is nothing imported with that reason", async (t) => {
  // The scan maps with no value; the import maps with the real one, and a value with a control character is not a cookie.
  const rows = [
    row(".a.example", random("n"), randomValue()),
    row(".b.example", random("n"), "bad\u0001value", { encrypt: "plain" }),
  ];
  const box = await setup(t, { rows });
  const scan = await scanned(box);
  assert.equal(scan.sites.find((entry) => entry.site === "b.example").importable, 1);
  const result = await importing(box);
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.status, entry.rejected]),
    [
      ["a.example", "ok", 0],
      ["b.example", "failed", 1],
    ],
  );
});

test("only the sites the scan counted are walked, reported in progress and listed as cancelled; the rest are `none`", async (t) => {
  const rows = [
    row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".b.example", random("n"), randomValue(), { encrypt: "plain", expiresUnix: NOW - 10 }),
    row(".c.example", random("n"), randomValue(), { encrypt: "plain", expiresUnix: NOW - 10 }),
    row(".d.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".e.example", random("n"), randomValue(), { encrypt: "v11" }),
  ];
  const box = await setup(t, {
    rows,
    beforeSite: async (site, impl) => {
      if (site === "a.example") impl.cancel();
    },
  });
  const scan = await scanned(box);
  const counted = scan.sites.filter((entry) => entry.importable > 0).map((entry) => entry.site);
  assert.deepEqual(counted.sort(), ["a.example", "d.example"]);
  const result = await importing(box);
  assert.equal(result.ok, true);
  assert.deepEqual(
    box.emitted.filter((event) => event.phase === "site"),
    [{ phase: "site", site: "a.example", index: 1, total: 2 }],
    "the total is the sites the confirm step counted",
  );
  assert.deepEqual(result.cancelled, ["d.example"], "only a site that would have been imported");
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.status]),
    [
      ["a.example", "ok"],
      ["b.example", "none"],
      ["c.example", "none"],
      ["e.example", "none"],
    ],
  );
  assert.deepEqual(
    box.jar.names().filter((name) => !name.includes("a.example")),
    [],
  );
});

test("without a cancel, progress runs 1 to n over the counted sites and the results hold the counted ones first", async (t) => {
  const rows = [
    row(".b.example", random("n"), randomValue(), { encrypt: "plain", expiresUnix: NOW - 10 }),
    row(".a.example", random("n"), randomValue(), { encrypt: "plain" }),
    row(".c.example", random("n"), randomValue(), { encrypt: "plain" }),
  ];
  const box = await setup(t, { rows });
  const scan = await scanned(box);
  const result = await importing(box);
  const events = box.emitted.filter((event) => event.phase === "site");
  assert.deepEqual(
    events.map((event) => [event.index, event.total]),
    [
      [1, 2],
      [2, 2],
    ],
  );
  assert.equal(events.length, scan.sites.filter((entry) => entry.importable > 0).length);
  assert.deepEqual(
    result.results.map((entry) => entry.status),
    ["ok", "ok", "none"],
  );
  assert.deepEqual(result.cancelled, []);
});

test("two rows of one cookie (Chrome keeps one per scheme and port) are one cookie: nothing was lost, so the site is ok", async (t) => {
  const name = random("n");
  const rows = [
    row(".a.example", name, randomValue(), { encrypt: "plain", sourceScheme: 1 }),
    row(".a.example", name, randomValue(), { encrypt: "plain", sourceScheme: 2 }),
  ];
  const box = await setup(t, { rows });
  const result = await importing(box);
  assert.deepEqual(result.results, [
    {
      site: "a.example",
      imported: 1,
      unreadable: 0,
      rejected: 0,
      expired: 0,
      staleLeft: 0,
      session: 0,
      status: "ok",
    },
  ]);
});

test("a failed site says its cookies may have changed only when they may have: a store that refuses everything changes nothing; a removal to make room, or a site that threw, may", async (t) => {
  // Every set refused: nothing was touched.
  const rows = [row(".a.example", "sid", randomValue(), { httpOnly: false })];
  const refused = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD", httpOnly: false }],
    jarOptions: { reject: () => true },
  });
  const first = (await importing(refused)).results[0];
  assert.equal(first.status, "failed");
  assert.equal("changed" in first, false);
  assert.equal(refused.jar.find(".a.example", "sid").value, "OLD");
  // The HttpOnly cookie in the way was removed to make room, and then the set was refused again: the old cookie is gone.
  let sets = 0;
  const removed = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD", httpOnly: true }],
    jarOptions: { reject: () => ++sets >= 2 },
  });
  const second = (await importing(removed)).results[0];
  assert.equal(second.status, "failed");
  assert.equal(second.changed, true);
  assert.equal(removed.jar.find(".a.example", "sid"), undefined, "the old cookie was removed");
  // A site that threw after its cookies were set: what it left is not known.
  const threw = await setup(t, {
    rows: [row(".a.example", "sid", randomValue(), { encrypt: "plain" })],
    jarOptions: { failGetWhen: (filter) => Boolean(filter.domain) },
  });
  const third = await importing(threw);
  assert.equal(third.ok, true);
  assert.equal(third.results[0].status, "failed");
  assert.equal(third.results[0].changed, true);
});

/* ---------- After the second review of B PR 4a-2 ---------- */

test("a cookie a page set after the import began, removed to make room while the site's own set was refused, is a change", async (t) => {
  let sets = 0;
  let box;
  box = await setup(t, {
    rows: [row(".a.example", "sid", randomValue(), { httpOnly: false })],
    // The store has nothing when the import reads it, and nothing at the end: a comparison alone sees no change.
    beforeSite: async () => {
      box.jar.state.cookies.push({
        name: "sid",
        value: "PAGE",
        domain: ".a.example",
        hostOnly: false,
        path: "/",
        secure: true,
        httpOnly: true,
        session: true,
        sameSite: "lax",
      });
    },
    jarOptions: { reject: () => ++sets >= 2 },
  });
  const result = (await importing(box)).results[0];
  assert.equal(result.status, "failed");
  assert.equal(box.jar.find(".a.example", "sid"), undefined, "the page's cookie is gone");
  assert.equal(result.changed, true);
});

test("a value that changed while the import ran is a change, though no key did", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  let box;
  box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD" }],
    jarOptions: { reject: () => true },
    // A page sets the same cookie again during the import.
    beforeSite: async () => {
      box.jar.find(".a.example", "sid").value = "NEWER";
    },
  });
  const result = (await importing(box)).results[0];
  assert.equal(result.status, "failed");
  assert.equal(result.changed, true);
});

test("a site that imported nothing and holds what it held says nothing of change, whatever else the store holds", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  const box = await setup(t, {
    rows,
    initial: [
      { host: ".a.example", name: "sid", value: "OLD" },
      { host: ".a.example", name: "other", value: "OLD2" },
      { host: "b.example", name: "sid", value: "B" },
    ],
    jarOptions: { reject: () => true },
  });
  const result = (await importing(box)).results[0];
  assert.equal(result.status, "failed");
  assert.equal("changed" in result, false);
});

test("a site that imported nothing whose store cannot be read afterwards says its cookies may have changed", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  let reads = 0;
  const box = await setup(t, {
    rows,
    initial: [{ host: ".a.example", name: "sid", value: "OLD" }],
    // The site's own read after its sets is the first read of its domain; the comparison after the walk is the second.
    jarOptions: {
      reject: () => true,
      failGetWhen: (filter) => Boolean(filter.domain) && ++reads === 2,
    },
  });
  const result = (await importing(box)).results[0];
  assert.equal(result.status, "failed");
  assert.equal(reads, 2, "the comparison read it");
  assert.equal(result.changed, true);
});

test("a set that the store answers and does not show is still a change that may have been made", async (t) => {
  const rows = [row(".a.example", "sid", randomValue(), { encrypt: "plain" })];
  const box = await setup(t, { rows, jarOptions: { swallow: () => true } });
  const result = (await importing(box)).results[0];
  assert.deepEqual([result.status, result.imported], ["failed", 0]);
  assert.equal(result.changed, true);
  assert.deepEqual(box.jar.names(), []);
});

test("one clock for the whole import: a cookie that expires after its site was counted is still the cookie that site was counted for", async (t) => {
  const rows = [
    row(".a.example", "sid", randomValue(), { encrypt: "plain" }),
    row(".b.example", "sid", randomValue(), { encrypt: "plain", expiresUnix: NOW + 1 }),
  ];
  let box;
  // Each site takes a few seconds to import; the second's cookie would be expired by the clock at its turn.
  box = await setup(t, { rows, beforeSite: async () => box.advance(5) });
  const scan = await scanned(box);
  assert.equal(scan.sites.find((entry) => entry.site === "b.example").importable, 1);
  const result = await importing(box);
  assert.deepEqual(
    result.results.map((entry) => [entry.site, entry.status, entry.imported, entry.expired]),
    [
      ["a.example", "ok", 1, 0],
      ["b.example", "ok", 1, 0],
    ],
    "no site is listed as nothing imported for an expiry that came after the count",
  );
});
