import test from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ChromeCookiesError,
  createChromeCookies,
  decrypt,
  listSites,
  readChromePassword,
} from "../src/chrome-cookies.ts";
import {
  JAN_2027,
  chromeRow,
  insertChromeRows,
  randomPassword,
  randomValue,
  writeChromeDb,
} from "./fixtures/cookie-fixtures.mjs";

// Every cookie here is made up by the test, in a temporary folder. A failing check must not print a cookie value, a
// password or a key, so those are only ever compared through `same`, which names the check and nothing else.
const same = (left, right, label) =>
  assert.ok(Buffer.from(String(left)).equals(Buffer.from(String(right))), label);
const NOW = 1_780_000_000; // in 2026, before JAN_2027

async function sandbox(t) {
  const root = await fsp.mkdtemp(path.join(tmpdir(), "jai-cookie-test-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const tmpRoot = path.join(root, "tmp");
  const profile = path.join(root, "Chrome", "Default");
  await fsp.mkdir(tmpRoot);
  await fsp.mkdir(path.join(profile, "Network"), { recursive: true });
  return { root, tmpRoot, profile, cookies: path.join(profile, "Network", "Cookies") };
}
const realFs = {
  copyFile: fsp.copyFile,
  mkdtemp: fsp.mkdtemp,
  rm: fsp.rm,
  readdir: fsp.readdir,
  lstat: fsp.lstat,
  stat: fsp.stat,
};
const readerFor = (tmpRoot, fsOverrides = {}, envOverrides = {}) =>
  createChromeCookies({
    fs: { ...realFs, ...fsOverrides },
    tmpRoot,
    openDatabase: (file) => new DatabaseSync(file),
    now: () => Date.now(),
    uid: process.getuid(),
    ...envOverrides,
  });
const zero = (buffer) => buffer.every((byte) => byte === 0);
const leftovers = (tmpRoot) =>
  fs.readdirSync(tmpRoot).filter((n) => n.startsWith("jai-chrome-cookies-"));
const fingerprint = (file) =>
  fs.existsSync(file)
    ? `${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}:${fs.statSync(file).mtimeMs}`
    : "absent";
const count = (file, where = "1") => {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM cookies WHERE ${where}`).get().n;
  } finally {
    db.close();
  }
};

const mixedRows = (sentinel) => [
  chromeRow({ host: ".example.com", name: "sid", value: sentinel, sameSite: 1 }),
  chromeRow({ host: "app.example.com", name: "host_only", value: randomValue(), sameSite: 2 }),
  chromeRow({ host: ".example.com", name: "session", value: randomValue(), expiresUnix: null }),
  chromeRow({
    host: ".example.com",
    name: "old",
    value: randomValue(),
    expiresUnix: 1_000_000_000,
  }),
  chromeRow({
    host: ".example.com",
    name: "chips",
    value: randomValue(),
    partitionKey: "https://top.example",
  }),
  chromeRow({ host: ".other.org", name: "o", value: randomValue(), sameSite: 0 }),
];

test("the fixture really has timestamps past 2^53, which node:sqlite refuses to read as numbers", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [chromeRow({ value: randomValue() })],
  });
  const db = new DatabaseSync(box.cookies);
  t.after(() => db.close());
  const row = db
    .prepare(
      "SELECT typeof(expires_utc) AS type, expires_utc > 9007199254740992 AS big FROM cookies",
    )
    .get();
  assert.equal(row.type, "integer");
  assert.equal(row.big, 1);
  assert.throws(() => db.prepare("SELECT expires_utc FROM cookies").get(), {
    code: "ERR_OUT_OF_RANGE",
  });
  assert.throws(() => db.prepare("SELECT creation_utc FROM cookies").get(), {
    code: "ERR_OUT_OF_RANGE",
  });
});

test("a schema 24 file reads through a copy: times converted, flags and partition key kept, the folder gone", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  const sentinel = randomValue("sentinel");
  writeChromeDb(box.cookies, { version: 24, password, rows: mixedRows(sentinel) });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.equal(read.version, 24);
  assert.equal(read.rows.length, 6);
  const byName = Object.fromEntries(read.rows.map((row) => [row.name, row]));
  // 2027-01-01 on Chrome's clock is 13443235200000000: the Unix seconds come out exact.
  assert.equal(byName.sid.expires, JAN_2027.unix);
  assert.equal(byName.sid.expires, 1798761600);
  assert.equal(byName.old.expires, 1_000_000_000);
  assert.equal(byName.session.expires, null);
  assert.equal(byName.sid.secure, true);
  assert.equal(byName.sid.httpOnly, true);
  assert.equal(byName.sid.sameSite, 1);
  assert.equal(byName.o.sameSite, 0);
  assert.equal(byName.sid.sourceScheme, 2);
  assert.equal(byName.chips.partitionKey, "https://top.example");
  assert.equal(byName.sid.partitionKey, "");
  assert.equal(byName.host_only.host, "app.example.com");
  assert.deepEqual(leftovers(box.tmpRoot), []);
});

test("decrypt returns every value whose SHA-256(host_key) prefix checks out, and nothing else", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  const sentinel = randomValue("sentinel");
  writeChromeDb(box.cookies, { version: 24, password, rows: mixedRows(sentinel) });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const result = decrypt(read, Buffer.from(password));
  assert.equal(result.status, "ok");
  assert.equal(result.keyVerified, true);
  assert.equal(result.cookies.length, 6);
  assert.equal(result.stats.v10, 6);
  assert.equal(result.stats.hashPassed, 6);
  const sid = result.cookies.find((cookie) => cookie.name === "sid");
  same(sid.value, sentinel, "the decrypted value is the one that was encrypted");
  assert.equal(sid.host, ".example.com");
  assert.equal(sid.expires, 1798761600);
});

test("a wrong key fails every row, and no plaintext comes back", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: mixedRows(randomValue("sentinel")),
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const result = decrypt(read, randomPassword());
  assert.equal(result.status, "ok");
  assert.equal(result.cookies.length, 0);
  assert.equal(result.keyVerified, false);
  assert.equal(result.stats.hashPassed, 0);
  assert.equal(result.stats.hashMismatch + result.stats.badPadding, 6);
});

test("a row encrypted with the right key but another host's hash is a hash failure, not a cookie", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, {
    version: 24,
    password,
    rows: [
      chromeRow({ name: "good", value: randomValue() }),
      chromeRow({ name: "moved", value: randomValue(), hashHost: ".attacker.example" }),
    ],
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const result = decrypt(read, Buffer.from(password));
  assert.deepEqual(
    result.cookies.map((cookie) => cookie.name),
    ["good"],
  );
  assert.equal(result.stats.hashPassed, 1);
  assert.equal(result.stats.hashMismatch, 1);
  assert.equal(result.stats.badPadding, 0);
});

test("v11, unknown prefixes and unencrypted rows are each counted, and only the plain one is used", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, {
    version: 24,
    password,
    rows: [
      chromeRow({ name: "a", value: randomValue(), encrypt: "v10" }),
      chromeRow({ name: "b", value: randomValue(), encrypt: "v11" }),
      chromeRow({ name: "c", value: randomValue(), encrypt: "v20" }),
      chromeRow({ name: "d", value: randomValue(), encrypt: "zzz" }),
      chromeRow({ name: "e", value: randomValue(), encrypt: "plain" }),
    ],
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const result = decrypt(read, Buffer.from(password));
  assert.deepEqual(
    { rows: 5, plain: 1, v10: 1, v11: 1, other: 2 },
    {
      rows: result.stats.rows,
      plain: result.stats.plain,
      v10: result.stats.v10,
      v11: result.stats.v11,
      other: result.stats.other,
    },
  );
  assert.deepEqual(result.cookies.map((cookie) => cookie.name).sort(), ["a", "e"]);
});

test("schema 23 lists its sites but is refused for decryption as too old, and the password is still zeroed", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, { version: 23, password, rows: mixedRows(randomValue("sentinel")) });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.equal(read.version, 23);
  // Nothing can be imported from it, so the list says so: every row is unsupported.
  const sites23 = listSites(read, { nowSeconds: NOW });
  assert.equal(sites23.length, 3);
  assert.ok(sites23.every((site) => site.importable === 0 && site.unsupported === site.total));
  const buffer = Buffer.from(password);
  const result = decrypt(read, buffer);
  assert.equal(result.status, "too-old");
  assert.equal(result.message, "Chrome version too old");
  assert.ok(!("cookies" in result));
  assert.ok(
    buffer.every((byte) => byte === 0),
    "password zeroed on the too-old path",
  );
});

test("sites are listed with their counts from the plain columns alone, with no key", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: mixedRows(randomValue("sentinel")),
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const sites = listSites(read, { nowSeconds: NOW });
  assert.deepEqual(
    sites.map((site) => [
      site.site,
      site.total,
      site.importable,
      site.session,
      site.skipped,
      site.unsupported,
    ]),
    [
      ["example.com", 4, 2, 1, { expired: 1, partitioned: 1 }, 0],
      ["app.example.com", 1, 1, 0, {}, 0],
      ["other.org", 1, 1, 0, {}, 0],
    ],
  );
});

test("a database without the later columns reads with their defaults; one without a needed column is refused", async (t) => {
  const box = await sandbox(t);
  const db = new DatabaseSync(box.cookies);
  db.exec(`
    CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('version', '24');
    CREATE TABLE cookies(host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER,
      is_httponly INTEGER, encrypted_value BLOB, value TEXT);`);
  db.prepare("INSERT INTO cookies VALUES ('a.com', 'n', '/', ?, 1, 0, x'', 'plainvalue')").run(
    13443235200000000n,
  );
  db.close();
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.equal(read.rows[0].expires, 1798761600);
  assert.equal(read.rows[0].sameSite, -1);
  assert.equal(read.rows[0].partitionKey, "");
  const broken = path.join(box.root, "broken");
  const other = new DatabaseSync(broken);
  other.exec(
    "CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES ('version','24'); CREATE TABLE cookies(host_key TEXT)",
  );
  other.close();
  await assert.rejects(readerFor(box.tmpRoot).read(broken), { code: "schema" });
  assert.deepEqual(leftovers(box.tmpRoot), []);
});

test("a write-ahead log beside the file is copied, and its rows are read", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  const live = path.join(box.root, "live");
  await fsp.mkdir(live);
  const db = writeChromeDb(
    path.join(live, "Cookies"),
    { version: 24, password, rows: [chromeRow({ name: "base", value: randomValue() })] },
    {
      keepOpen: true,
      configure: (d) => d.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0"),
    },
  );
  t.after(() => db.close());
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  insertChromeRows(db, {
    version: 24,
    password,
    rows: [chromeRow({ name: "in_wal", value: randomValue() })],
  });
  // Copy while the writer is open: closing it would fold the log into the file and delete it.
  await fsp.copyFile(path.join(live, "Cookies"), box.cookies);
  await fsp.copyFile(path.join(live, "Cookies-wal"), `${box.cookies}-wal`);
  const mainOnly = path.join(box.root, "main-only");
  await fsp.copyFile(box.cookies, mainOnly);
  assert.equal(count(mainOnly), 1, "the main file alone lacks the row that is in the log");
  const before = [box.cookies, `${box.cookies}-wal`].map(fingerprint);
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.deepEqual(read.rows.map((row) => row.name).sort(), ["base", "in_wal"]);
  assert.deepEqual([box.cookies, `${box.cookies}-wal`].map(fingerprint), before);
  assert.deepEqual(leftovers(box.tmpRoot), []);
});

test("a hot rollback journal is rolled back on the copy, so only committed rows are read", async (t) => {
  const box = await sandbox(t);
  const live = path.join(box.root, "live");
  await fsp.mkdir(live);
  const rows = Array.from({ length: 1200 }, (_, index) =>
    chromeRow({ name: `c${index}`, value: "x".repeat(200), encrypt: "plain" }),
  );
  const db = writeChromeDb(
    path.join(live, "Cookies"),
    { version: 24, password: randomPassword(), rows },
    {
      keepOpen: true,
      configure: (d) => d.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 5"),
    },
  );
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  // An unfinished write: with a small cache its pages are spilled into the file while the old ones sit in the journal.
  db.exec("BEGIN");
  db.exec("UPDATE cookies SET name = 'u' || substr(name, 2)");
  await fsp.copyFile(path.join(live, "Cookies"), box.cookies);
  await fsp.copyFile(path.join(live, "Cookies-journal"), `${box.cookies}-journal`);
  db.exec("ROLLBACK");
  assert.ok(fs.statSync(`${box.cookies}-journal`).size > 0, "the journal copy is not empty");
  const mainOnly = path.join(box.root, "main-only");
  await fsp.copyFile(box.cookies, mainOnly);
  assert.ok(
    count(mainOnly, "name LIKE 'u%'") > 0,
    "without its journal the copy shows the unfinished write",
  );
  const before = [box.cookies, `${box.cookies}-journal`].map(fingerprint);
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.equal(read.rows.length, 1200);
  assert.ok(
    read.rows.every((row) => row.name.startsWith("c")),
    "only the committed state is read",
  );
  assert.deepEqual([box.cookies, `${box.cookies}-journal`].map(fingerprint), before);
  assert.deepEqual(leftovers(box.tmpRoot), []);
});

test("the real file is not changed by a read: same bytes, same modification time", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: mixedRows(randomValue("sentinel")),
  });
  const before = fingerprint(box.cookies);
  const folder = (await fsp.readdir(box.profile)).sort();
  await readerFor(box.tmpRoot).read(box.cookies);
  assert.equal(fingerprint(box.cookies), before);
  assert.deepEqual((await fsp.readdir(box.profile)).sort(), folder);
  assert.deepEqual((await fsp.readdir(path.join(box.profile, "Network"))).sort(), ["Cookies"]);
});

test("the private copy is a 0700 folder while it exists and is removed afterwards, on success and on every error", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [chromeRow({ value: randomValue() })],
  });
  const seen = [];
  const watching = {
    copyFile: async (from, to) => {
      await fsp.copyFile(from, to);
      seen.push((await fsp.stat(path.dirname(to))).mode & 0o777);
    },
  };
  await readerFor(box.tmpRoot, watching).read(box.cookies);
  assert.deepEqual(seen, [0o700]);
  assert.deepEqual(leftovers(box.tmpRoot), []);

  // Not a database.
  const corrupt = path.join(box.root, "corrupt");
  await fsp.writeFile(
    corrupt,
    Buffer.from(`SQLite format 3\0${randomValue("sentinel")}`.repeat(50)),
  );
  await assert.rejects(readerFor(box.tmpRoot).read(corrupt), ChromeCookiesError);
  assert.deepEqual(leftovers(box.tmpRoot), []);
  // Not there.
  await assert.rejects(readerFor(box.tmpRoot).read(path.join(box.root, "missing")), {
    code: "not-found",
  });
  assert.deepEqual(leftovers(box.tmpRoot), []);
  // The copy itself fails.
  const failing = {
    copyFile: async () => Promise.reject(Object.assign(new Error("disk"), { code: "EIO" })),
  };
  await assert.rejects(readerFor(box.tmpRoot, failing).read(box.cookies), { code: "unreadable" });
  assert.deepEqual(leftovers(box.tmpRoot), []);
  // macOS refuses the file (the protection of other apps' data): said apart, and nothing of it is quoted.
  for (const code of ["EPERM", "EACCES"]) {
    const refused = {
      copyFile: async () => Promise.reject(Object.assign(new Error("SENTINEL"), { code })),
    };
    const error = await readerFor(box.tmpRoot, refused)
      .read(box.cookies)
      .catch((thrown) => thrown);
    assert.equal(error.code, "blocked", code);
    assert.doesNotMatch(error.message, /SENTINEL/);
    assert.deepEqual(leftovers(box.tmpRoot), []);
  }
  // A temporary folder that cannot be written is not Chrome's file being refused: Full Disk Access would not help.
  const noTemp = {
    mkdtemp: async () => Promise.reject(Object.assign(new Error("temp"), { code: "EACCES" })),
  };
  await assert.rejects(readerFor(box.tmpRoot, noTemp).read(box.cookies), { code: "unreadable" });
});

const MINUTE = 60_000;
const agedDir = async (folder, minutesOld) => {
  await fsp.mkdir(folder);
  await fsp.writeFile(path.join(folder, "Cookies"), "left behind");
  const when = new Date(Date.now() - minutesOld * MINUTE);
  await fsp.utimes(folder, when, when);
};

test("a sweep removes old leftover copies of this user, and only those", async (t) => {
  const box = await sandbox(t);
  const dir = (name) => path.join(box.tmpRoot, name);
  await agedDir(dir("jai-chrome-cookies-AbC123"), 20); // old: goes
  await agedDir(dir("jai-chrome-cookies-Elev11"), 11); // just over the age: goes
  await agedDir(dir("jai-chrome-cookies-Nine09"), 9); // not old enough: stays
  await agedDir(dir("jai-chrome-cookies-Young1"), 0); // a read in another process: stays
  // The name must be exactly the prefix and six characters, nothing before or after.
  await agedDir(dir("xjai-chrome-cookies-AbC123"), 20);
  await agedDir(dir("jai-chrome-cookies-AbC1234"), 20);
  await agedDir(dir("jai-chrome-cookies-AbC12"), 20);
  await agedDir(dir("other-folder"), 20);
  const elsewhere = path.join(box.root, "elsewhere");
  await fsp.mkdir(elsewhere);
  await fsp.writeFile(path.join(elsewhere, "keep"), "keep");
  await fsp.symlink(elsewhere, dir("jai-chrome-cookies-Lnk123"));
  await fsp.writeFile(dir("jai-chrome-cookies-File12"), "a file");
  const old = new Date(Date.now() - 20 * MINUTE);
  await fsp.utimes(dir("jai-chrome-cookies-File12"), old, old);

  assert.equal(await readerFor(box.tmpRoot).sweep(), 2);
  assert.deepEqual(
    fs.readdirSync(box.tmpRoot).sort(),
    [
      "jai-chrome-cookies-AbC12",
      "jai-chrome-cookies-AbC1234",
      "jai-chrome-cookies-File12",
      "jai-chrome-cookies-Lnk123",
      "jai-chrome-cookies-Nine09",
      "jai-chrome-cookies-Young1",
      "other-folder",
      "xjai-chrome-cookies-AbC123",
    ].sort(),
  );
  assert.ok(fs.existsSync(path.join(elsewhere, "keep")), "the symlink's target is untouched");
  assert.equal(await readerFor(path.join(box.root, "no-such-folder")).sweep(), 0);
});

test("a sweep leaves a folder another user owns, however old", async (t) => {
  const box = await sandbox(t);
  const folder = path.join(box.tmpRoot, "jai-chrome-cookies-AbC123");
  await agedDir(folder, 60);
  assert.equal(await readerFor(box.tmpRoot, {}, { uid: process.getuid() + 1 }).sweep(), 0);
  assert.ok(fs.existsSync(folder));
  assert.equal(await readerFor(box.tmpRoot).sweep(), 1);
});

test("a sweep leaves the copy a read of its own is still using, even when it looks old", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [chromeRow({ value: randomValue() })],
  });
  let sweptDuringRead = -1;
  let reader;
  // An hour on, every folder looks old: only being in use protects the one being read.
  const later = { now: () => Date.now() + 60 * MINUTE };
  reader = readerFor(
    box.tmpRoot,
    {
      copyFile: async (from, to) => {
        await fsp.copyFile(from, to);
        sweptDuringRead = await reader.sweep();
      },
    },
    later,
  );
  await agedDir(path.join(box.tmpRoot, "jai-chrome-cookies-AbC123"), 0);
  const read = await reader.read(box.cookies);
  assert.equal(read.rows.length, 1, "the read was not cut short by the sweep");
  assert.equal(sweptDuringRead, 1, "only the stale one went, not the copy being read");
});

test("the derived key and the password are zeroed when decrypt returns", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, { version: 24, password, rows: mixedRows(randomValue("sentinel")) });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const keys = [];
  const spy = (...args) => {
    const key = pbkdf2Sync(...args);
    keys.push(key);
    return key;
  };
  const buffer = Buffer.from(password);
  const result = decrypt(read, buffer, { pbkdf2Sync: spy, createDecipheriv });
  assert.equal(result.status, "ok");
  assert.equal(keys.length, 1);
  assert.equal(keys[0].length, 16);
  assert.ok(
    keys[0].every((byte) => byte === 0),
    "the derived key is zeroed",
  );
  assert.ok(
    buffer.every((byte) => byte === 0),
    "the password buffer is zeroed",
  );
});

test("the Keychain call uses the exact command, strips one newline, zeroes its own copy, and throws only an exit code", async () => {
  const calls = [];
  const secret = randomValue("keychain");
  const stdout = Buffer.from(`${secret}\n\n`);
  const password = await readChromePassword(async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout };
  });
  assert.deepEqual(calls, [
    {
      file: "/usr/bin/security",
      args: ["find-generic-password", "-w", "-s", "Chrome Safe Storage", "-a", "Chrome"],
      options: { encoding: "buffer" },
    },
  ]);
  same(password, `${secret}\n`, "exactly one trailing newline was removed");
  assert.ok(
    stdout.every((byte) => byte === 0),
    "the command's output buffer is zeroed",
  );

  const leaked = randomValue("leak");
  const refusedOut = Buffer.from(leaked);
  const refusedErr = Buffer.from(leaked);
  const refusal = Object.assign(new Error(`Command failed: security ... ${leaked}`), {
    code: 51,
    stdout: refusedOut,
    stderr: refusedErr,
  });
  const error = await readChromePassword(async () => Promise.reject(refusal)).catch((e) => e);
  assert.ok(error instanceof ChromeCookiesError);
  assert.equal(error.code, "keychain");
  assert.equal(error.exitCode, 51);
  assert.ok(!("cause" in error));
  const text = [
    error.message,
    error.stack,
    JSON.stringify(error, Object.getOwnPropertyNames(error)),
  ].join("\n");
  assert.ok(!text.includes(leaked), "the error carries none of the command's output");
  assert.ok(zero(refusedOut), "the failed command's stdout is zeroed");
  assert.ok(zero(refusedErr), "the failed command's stderr is zeroed");

  const missing = await readChromePassword(async () =>
    Promise.reject(
      Object.assign(new Error(`spawn ${leaked}`), { code: "ENOENT", stdout: Buffer.from(leaked) }),
    ),
  ).catch((e) => e);
  assert.equal(missing.exitCode, undefined);
  const missingText = [
    missing.message,
    missing.stack,
    JSON.stringify(missing, Object.getOwnPropertyNames(missing)),
  ].join("\n");
  assert.ok(
    !missingText.includes(leaked),
    "no output in the error when there is no exit code either",
  );
  const empty = await readChromePassword(async () => ({ stdout: Buffer.from("\n") })).catch(
    (e) => e,
  );
  assert.equal(empty.code, "keychain");
});

test("a cookie value never appears in any error, result summary or thrown object", async (t) => {
  const box = await sandbox(t);
  const sentinel = randomValue("sentinel");
  const password = randomPassword();
  const passwordText = password.toString();
  writeChromeDb(box.cookies, { version: 24, password, rows: mixedRows(sentinel) });
  const old = path.join(box.root, "old");
  writeChromeDb(old, { version: 23, password, rows: mixedRows(sentinel) });
  const corrupt = path.join(box.root, "corrupt");
  await fsp.writeFile(corrupt, Buffer.from(`SQLite format 3\0${sentinel}`.repeat(200)));

  const everything = [];
  const keep = (thing) => {
    everything.push(
      thing instanceof Error
        ? [
            thing.message,
            thing.stack,
            String(thing.cause ?? ""),
            JSON.stringify(thing, Object.getOwnPropertyNames(thing)),
          ].join("\n")
        : JSON.stringify(thing),
    );
  };
  const reader = readerFor(box.tmpRoot);
  // A driver or a filesystem whose own error carries a cookie value.
  const sentinelError = () => new Error(sentinel);
  keep(
    await readerFor(box.tmpRoot, {
      copyFile: async () => {
        throw sentinelError();
      },
    })
      .read(box.cookies)
      .catch((e) => e),
  );
  keep(
    await readerFor(
      box.tmpRoot,
      {},
      {
        openDatabase: () => {
          throw sentinelError();
        },
      },
    )
      .read(box.cookies)
      .catch((e) => e),
  );
  keep(
    await readerFor(box.tmpRoot, {
      stat: async () => {
        throw sentinelError();
      },
    })
      .read(box.cookies)
      .catch((e) => e),
  );
  keep(await reader.read(corrupt).catch((e) => e));
  keep(await reader.read(path.join(box.root, "absent")).catch((e) => e));
  const read = await reader.read(box.cookies);
  keep(listSites(read, { nowSeconds: NOW }));
  const wrong = decrypt(read, randomPassword());
  keep({ ...wrong, cookies: undefined });
  const tooOld = decrypt(await reader.read(old), Buffer.from(password));
  keep(tooOld);
  const good = decrypt(read, Buffer.from(password));
  keep({ ...good, cookies: undefined });
  keep(
    await readChromePassword(async () =>
      Promise.reject(
        Object.assign(new Error(sentinel), { code: 128, stdout: Buffer.from(sentinel) }),
      ),
    ).catch((e) => e),
  );
  const all = everything.join("\n");
  assert.ok(!all.includes(sentinel), "no cookie value in any error or summary");
  assert.ok(!all.includes(passwordText), "no password in any error or summary");
});

test("a value that is not UTF-8 is left out and counted, never imported with replacement characters", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  const good = randomValue();
  const bom = `﻿${randomValue()}`;
  writeChromeDb(box.cookies, {
    version: 24,
    password,
    rows: [
      chromeRow({ name: "good", value: good }),
      chromeRow({ name: "bad", value: Buffer.from([0x66, 0xff, 0xfe, 0x67]) }),
      chromeRow({ name: "bad_truncated", value: Buffer.from([0x61, 0xe2, 0x82]) }),
      chromeRow({ name: "bom_enc", value: bom }),
      chromeRow({ name: "plainbad", value: "placeholder", encrypt: "plain" }),
      chromeRow({ name: "bom_plain", value: bom, encrypt: "plain" }),
    ],
  });
  const db = new DatabaseSync(box.cookies);
  db.exec("UPDATE cookies SET value = CAST(x'66ff67' AS TEXT) WHERE name = 'plainbad'");
  db.close();
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const result = decrypt(read, Buffer.from(password));
  assert.deepEqual(result.cookies.map((cookie) => cookie.name).sort(), [
    "bom_enc",
    "bom_plain",
    "good",
  ]);
  assert.equal(result.stats.invalidValue, 3);
  assert.equal(result.stats.hashPassed, 4, "the key check still passed on the rows left out");
  const byName = Object.fromEntries(result.cookies.map((cookie) => [cookie.name, cookie]));
  same(byName.good.value, good, "a valid value is unchanged");
  // A byte order mark at the start of a value is part of the value.
  same(byName.bom_enc.value, bom, "the byte order mark is kept on an encrypted value");
  same(byName.bom_plain.value, bom, "the byte order mark is kept on a plain value");
  assert.ok(result.cookies.every((cookie) => !cookie.value.includes("�")));
});

test("sites count only what an import can deliver: v10 and plain values; other prefixes are reported apart", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [
      chromeRow({ host: ".example.com", name: "a", value: randomValue(), encrypt: "v10" }),
      chromeRow({ host: ".example.com", name: "b", value: randomValue(), encrypt: "plain" }),
      chromeRow({ host: ".example.com", name: "c", value: randomValue(), encrypt: "v11" }),
      chromeRow({
        host: ".example.com",
        name: "d",
        value: randomValue(),
        expiresUnix: null,
        encrypt: "zzz",
      }),
      chromeRow({ host: ".v11.test", name: "e", value: randomValue(), encrypt: "v11" }),
      chromeRow({ host: ".badplain.test", name: "f", value: "placeholder", encrypt: "plain" }),
    ],
  });
  const db = new DatabaseSync(box.cookies);
  db.exec("UPDATE cookies SET value = CAST(x'66ff67' AS TEXT) WHERE name = 'f'");
  db.close();
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  assert.deepEqual(
    listSites(read, { nowSeconds: NOW }).map((site) => [
      site.site,
      site.total,
      site.importable,
      site.session,
      site.unsupported,
    ]),
    [
      ["example.com", 4, 2, 1, 2],
      ["badplain.test", 1, 0, 0, 1],
      ["v11.test", 1, 0, 0, 1],
    ],
  );
});

test("a cookie is persistent only when the flags say so and it has an expiry; either flag is enough", async (t) => {
  const box = await sandbox(t);
  const row = (name, fields) =>
    chromeRow({ name, value: randomValue(), encrypt: "plain", ...fields });
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [
      // An expiry on a row both flags call a session cookie: still a session cookie.
      row("flags_off", { hasExpires: 0, isPersistent: 0 }),
      row("has_expires_only", { hasExpires: 1, isPersistent: 0 }),
      row("is_persistent_only", { hasExpires: 0, isPersistent: 1 }),
      row("both", {}),
      // A persistent flag with no expiry time is not a date in 1601.
      row("flag_without_time", { expiresUnix: null, hasExpires: 1, isPersistent: 1 }),
    ],
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);
  const expires = Object.fromEntries(read.rows.map((r) => [r.name, r.expires]));
  assert.deepEqual(expires, {
    flags_off: null,
    has_expires_only: JAN_2027.unix,
    is_persistent_only: JAN_2027.unix,
    both: JAN_2027.unix,
    flag_without_time: null,
  });
});

test("a read whose copy folder is removed under it says so, and is not 'not found'", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [chromeRow({ value: randomValue() })],
  });
  const removing = {
    copyFile: async (from, to) => {
      await fsp.rm(path.dirname(to), { recursive: true, force: true });
      await fsp.copyFile(from, to); // the destination folder is gone: ENOENT
    },
  };
  await assert.rejects(readerFor(box.tmpRoot, removing).read(box.cookies), {
    code: "copy-removed",
  });
  assert.deepEqual(leftovers(box.tmpRoot), []);
  // A source that is not there is still "not found", and a missing temporary root is neither.
  await assert.rejects(readerFor(box.tmpRoot).read(path.join(box.root, "absent")), {
    code: "not-found",
  });
  await assert.rejects(readerFor(path.join(box.root, "no-such-folder")).read(box.cookies), {
    code: "unreadable",
  });
});

// A source that Chrome changes while it is copied: the fake copy touches the source's modification time.
const changing = (source, { onCopy } = {}) => {
  const log = { mainCopies: 0, seenInFolderAtMainCopy: [] };
  let tick = 0;
  const touch = async () => {
    tick += 1;
    const when = new Date(1_900_000_000_000 + tick * 1000);
    await fsp.utimes(source, when, when);
  };
  return {
    log,
    touch,
    fs: {
      copyFile: async (from, to) => {
        const isMain = path.basename(to) === "Cookies";
        if (isMain) {
          log.mainCopies += 1;
          log.seenInFolderAtMainCopy.push((await fsp.readdir(path.dirname(to))).sort());
        }
        await fsp.copyFile(from, to);
        if (isMain) await onCopy?.({ to, attempt: log.mainCopies, touch });
      },
    },
  };
};

test("a source that changes while it is copied is copied again from nothing", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, {
    version: 24,
    password,
    rows: [chromeRow({ name: "kept", value: randomValue() })],
  });
  // A journal that exists for the first copy and is gone (committed) for the second.
  await fsp.writeFile(`${box.cookies}-journal`, "not a real journal");
  const spy = changing(box.cookies, {
    onCopy: async ({ attempt, touch }) => {
      if (attempt === 1) {
        await touch();
        await fsp.rm(`${box.cookies}-journal`);
      }
    },
  });
  const read = await readerFor(box.tmpRoot, spy.fs).read(box.cookies);
  assert.equal(spy.log.mainCopies, 2, "copied twice");
  assert.deepEqual(
    spy.log.seenInFolderAtMainCopy,
    [[], []],
    "the retry starts from an empty folder",
  );
  assert.deepEqual(
    read.rows.map((row) => row.name),
    ["kept"],
  );
  assert.deepEqual(leftovers(box.tmpRoot), []);
});

test("a source that changes during both copies is accepted when the copy passes quick_check", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: [chromeRow({ name: "kept", value: randomValue() })],
  });
  const spy = changing(box.cookies, { onCopy: ({ touch }) => touch() });
  const read = await readerFor(box.tmpRoot, spy.fs).read(box.cookies);
  assert.equal(spy.log.mainCopies, 2, "one retry, not more");
  assert.equal(read.rows.length, 1);
});

test("a source that changes during both copies and leaves a damaged copy asks to quit Chrome", async (t) => {
  const box = await sandbox(t);
  writeChromeDb(box.cookies, {
    version: 24,
    password: randomPassword(),
    rows: Array.from({ length: 30 }, (_, i) =>
      chromeRow({ name: `n${i}`, value: randomValue(), encrypt: "plain" }),
    ),
  });
  // An index nothing in the read touches, so a damaged index page shows only to quick_check.
  const db = new DatabaseSync(box.cookies);
  db.exec("CREATE INDEX idx_name ON cookies(name)");
  const root = db
    .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'idx_name'")
    .get().rootpage;
  const pageSize = db.prepare("PRAGMA page_size").get().page_size;
  db.close();
  const spy = changing(box.cookies, {
    onCopy: async ({ to, touch }) => {
      const handle = await fsp.open(to, "r+");
      try {
        await handle.write(Buffer.alloc(pageSize), 0, pageSize, (root - 1) * pageSize);
      } finally {
        await handle.close();
      }
      await touch();
    },
  });
  const error = await readerFor(box.tmpRoot, spy.fs)
    .read(box.cookies)
    .catch((e) => e);
  assert.ok(error instanceof ChromeCookiesError);
  assert.equal(error.code, "torn");
  assert.equal(error.message, "Chrome was writing its cookies; quit Chrome and try again");
  assert.equal(spy.log.mainCopies, 2);
  assert.deepEqual(leftovers(box.tmpRoot), []);
  // The same damage on a source that did not change is not blamed on Chrome: it reads (the index is not used).
  const calm = changing(box.cookies, {
    onCopy: async ({ to }) => {
      const handle = await fsp.open(to, "r+");
      try {
        await handle.write(Buffer.alloc(pageSize), 0, pageSize, (root - 1) * pageSize);
      } finally {
        await handle.close();
      }
    },
  });
  const read = await readerFor(box.tmpRoot, calm.fs).read(box.cookies);
  assert.equal(calm.log.mainCopies, 1);
  assert.equal(read.rows.length, 30);
});

test("the pieces decrypt returns, and the plaintext they make, are zeroed as well as the key", async (t) => {
  const box = await sandbox(t);
  const password = randomPassword();
  writeChromeDb(box.cookies, {
    version: 24,
    password,
    rows: [
      chromeRow({ name: "good", value: randomValue() }),
      chromeRow({ name: "moved", value: randomValue(), hashHost: ".attacker.example" }),
    ],
  });
  const read = await readerFor(box.tmpRoot).read(box.cookies);

  const pieces = [];
  const watching = (...args) => {
    const real = createDecipheriv(...args);
    return {
      update: (data) => {
        const out = real.update(data);
        pieces.push(out);
        return out;
      },
      final: () => {
        const out = real.final();
        pieces.push(out);
        return out;
      },
    };
  };
  const concats = [];
  const originalConcat = Buffer.concat;
  Buffer.concat = (...args) => {
    const out = originalConcat.apply(Buffer, args);
    concats.push(out);
    return out;
  };
  let result;
  try {
    result = decrypt(read, Buffer.from(password), { pbkdf2Sync, createDecipheriv: watching });
  } finally {
    Buffer.concat = originalConcat;
  }
  assert.equal(result.stats.hashPassed, 1);
  assert.equal(result.stats.hashMismatch, 1);
  assert.equal(pieces.length, 4);
  assert.ok(pieces.every(zero), "the update and final buffers are zeroed");
  assert.equal(concats.length, 2);
  assert.ok(
    concats.every(zero),
    "the plaintext, on a passing row and on a mismatching row, is zeroed",
  );

  // When final() throws, what update() gave is zeroed too.
  const held = [];
  const failing = (...args) => {
    const real = createDecipheriv(...args);
    return {
      update: (data) => {
        const out = real.update(data);
        held.push(out);
        return out;
      },
      final: () => {
        throw new Error("bad decrypt");
      },
    };
  };
  const failed = decrypt(read, Buffer.from(password), { pbkdf2Sync, createDecipheriv: failing });
  assert.equal(failed.stats.badPadding, 2);
  assert.equal(held.length, 2);
  assert.ok(held.every(zero), "update's buffer is zeroed when final throws");
});

test("a change to the journal or the log alone, with the main file untouched, is noticed too", async (t) => {
  for (const suffix of ["-journal", "-wal"]) {
    const box = await sandbox(t);
    writeChromeDb(box.cookies, {
      version: 24,
      password: randomPassword(),
      rows: [chromeRow({ name: "kept", value: randomValue() })],
    });
    const sibling = `${box.cookies}${suffix}`;
    await fsp.writeFile(sibling, "not a real journal or log");
    let copies = 0;
    let touched = false;
    const watching = {
      copyFile: async (from, to) => {
        if (path.basename(to) === "Cookies") copies += 1;
        await fsp.copyFile(from, to);
        if (to.endsWith(suffix) && !touched) {
          touched = true;
          const when = new Date(1_900_000_000_000);
          await fsp.utimes(sibling, when, when);
        }
      },
    };
    await readerFor(box.tmpRoot, watching).read(box.cookies);
    assert.equal(copies, 2, `a change to ${suffix} alone makes a second copy`);
  }
});
