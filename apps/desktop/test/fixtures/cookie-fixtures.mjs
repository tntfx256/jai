// Synthetic browser cookie files for the reader tests. Nothing here reads a real browser's data: every file is written
// by the test, in its own temporary folder, with a password and values made up at run time.
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** A new random Keychain-style password and cookie value for each run, so no secret-looking literal is committed. */
export const randomPassword = () => Buffer.from(randomBytes(18).toString("base64"));
export const randomValue = (label = "v") => `${label}-${randomBytes(12).toString("hex")}`;

const deriveKey = (password) => pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");

/**
 * Chrome's macOS value encryption, written independently of the module under test: `v10`, AES-128-CBC, IV of 16 spaces,
 * and from schema 24 SHA-256(host) in front of the value.
 */
export function chromeEncrypt(password, value, { host, version, prefix = "v10", hashHost = host }) {
  const key = deriveKey(password);
  const plain = Buffer.concat([
    version >= 24 ? createHash("sha256").update(hashHost).digest() : Buffer.alloc(0),
    Buffer.from(value),
  ]);
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

/** Chrome's time: microseconds since 1601-01-01, as a BigInt (the real values pass 2^53). */
export const chromeTime = (unixSeconds) => (BigInt(unixSeconds) + 11644473600n) * 1_000_000n;

// 2027-01-01T00:00:00Z, worked out by hand: 1798761600 Unix seconds, and 13443235200000000 on Chrome's clock.
export const JAN_2027 = { unix: 1798761600, chrome: 13443235200000000n };

const SCHEMA = (version) => `
CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
INSERT INTO meta(key, value) VALUES ('version', '${version}'), ('last_compatible_version', '${version}');
CREATE TABLE cookies(
  creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL, name TEXT NOT NULL,
  value TEXT NOT NULL, encrypted_value BLOB NOT NULL, path TEXT NOT NULL, expires_utc INTEGER NOT NULL,
  is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL, last_access_utc INTEGER NOT NULL,
  has_expires INTEGER NOT NULL, is_persistent INTEGER NOT NULL, priority INTEGER NOT NULL, samesite INTEGER NOT NULL,
  source_scheme INTEGER NOT NULL, source_port INTEGER NOT NULL, last_update_utc INTEGER NOT NULL,
  source_type INTEGER NOT NULL, has_cross_site_ancestor INTEGER NOT NULL
);`;

const INSERT = `INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 443, ?, 0, 0)`;

/**
 * One cookie row. `expiresUnix: null` is a session cookie. `encrypt` picks what goes in the value columns: "v10" (the
 * default), "v11" or any other prefix, or "plain" for the unencrypted `value` column. `hashHost` encrypts with another
 * host's hash, as a row would if its host were changed. `hasExpires` and `isPersistent` override the two flags, which
 * follow `expiresUnix` otherwise.
 */
export function chromeRow(fields) {
  return {
    host: ".example.com",
    name: "sid",
    path: "/",
    expiresUnix: JAN_2027.unix,
    secure: true,
    httpOnly: true,
    sameSite: -1,
    sourceScheme: 2,
    partitionKey: "",
    encrypt: "v10",
    ...fields,
  };
}

/** Adds rows to an open Chrome `Cookies` database. Times are real size (past 2^53), as Chrome writes them. */
export function insertChromeRows(db, { version, password, rows }) {
  const insert = db.prepare(INSERT);
  db.exec("BEGIN");
  for (const row of rows) {
    const persistent = row.expiresUnix !== null;
    const plain = row.encrypt === "plain";
    const encrypted = plain
      ? Buffer.alloc(0)
      : chromeEncrypt(password, row.value, {
          host: row.host,
          version,
          prefix: row.encrypt,
          hashHost: row.hashHost ?? row.host,
        });
    insert.run(
      13_300_000_000_000_000n,
      row.host,
      row.partitionKey,
      row.name,
      plain ? row.value : "",
      encrypted,
      row.path,
      persistent ? chromeTime(row.expiresUnix) : 0n,
      row.secure ? 1 : 0,
      row.httpOnly ? 1 : 0,
      13_350_000_000_000_000n,
      row.hasExpires ?? (persistent ? 1 : 0),
      row.isPersistent ?? (persistent ? 1 : 0),
      row.sameSite,
      row.sourceScheme,
      13_340_000_000_000_000n,
    );
  }
  db.exec("COMMIT");
}

/**
 * Creates a Chrome `Cookies` database and closes it. With `keepOpen` the open database comes back instead, for a test
 * that copies it while a write is unfinished; `configure` runs first, before the tables exist (journal mode, cache).
 */
export function writeChromeDb(
  file,
  { version, password, rows },
  { configure, keepOpen = false } = {},
) {
  const db = new DatabaseSync(file);
  try {
    configure?.(db);
    db.exec(SCHEMA(version));
    insertChromeRows(db, { version, password, rows });
  } catch (error) {
    db.close();
    throw error;
  }
  if (keepOpen) return db;
  db.close();
  return undefined;
}

// ---- Safari's Cookies.binarycookies, written from the public description of the format ----

/** A page header of the format: the bytes 00 00 01 00. */
const PAGE_HEADER = Buffer.from([0, 0, 1, 0]);

/** One cookie record: a 56-byte header, then the four NUL-terminated strings. */
export function binaryCookie({
  domain,
  name,
  path = "/",
  value,
  secure = false,
  httpOnly = false,
  expiresApple = 700_000_000,
  creationApple = 0,
}) {
  const strings = [domain, name, path, value].map((text) => Buffer.from(`${text}\0`));
  const offsets = [];
  let at = 56;
  for (const text of strings) {
    offsets.push(at);
    at += text.length;
  }
  const record = Buffer.alloc(at);
  record.writeUInt32LE(at, 0);
  record.writeUInt32LE((secure ? 1 : 0) | (httpOnly ? 4 : 0), 8);
  offsets.forEach((offset, index) => record.writeUInt32LE(offset, 16 + index * 4));
  record.writeDoubleLE(expiresApple, 40);
  record.writeDoubleLE(creationApple, 48);
  strings.forEach((text, index) => text.copy(record, offsets[index]));
  return record;
}

/** A page of the given cookie records. */
export function binaryPage(records) {
  const head = Buffer.alloc(8 + records.length * 4 + 4);
  PAGE_HEADER.copy(head, 0);
  head.writeUInt32LE(records.length, 4);
  let offset = head.length;
  records.forEach((record, index) => {
    head.writeUInt32LE(offset, 8 + index * 4);
    offset += record.length;
  });
  return Buffer.concat([head, ...records]);
}

/**
 * A whole file: "cook", the page count and sizes (big-endian), the pages, and a trailer standing for the checksum.
 * `trailer: false` ends the file at the last page, for a test of a read past the end.
 */
export function binaryCookiesFile(pages, { trailer = true } = {}) {
  const head = Buffer.alloc(8 + pages.length * 4);
  head.write("cook", 0, "latin1");
  head.writeUInt32BE(pages.length, 4);
  pages.forEach((page, index) => head.writeUInt32BE(page.length, 8 + index * 4));
  return Buffer.concat([head, ...pages, ...(trailer ? [Buffer.from("trailer-not-read")] : [])]);
}
