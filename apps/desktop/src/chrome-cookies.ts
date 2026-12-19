import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { siteOf, summarizeSites } from "./cookie-map.ts";
import type { MapOptions, SiteSummary, SourceCookie } from "./cookie-map.ts";

/**
 * Chrome's cookies on macOS: copy the cookie database (and its journal or WAL) into a private temporary folder, read
 * the rows from the copy, delete the folder, and later decrypt the values with the "Chrome Safe Storage" key from the
 * Keychain. The real file is only ever read. Everything that touches the disk, the database or the Keychain is passed
 * in; only a caller in the main process supplies the real ones.
 *
 * Nothing here puts a cookie value, a key or a row in an error, a count or a log line.
 */

const TEMP_PREFIX = "jai-chrome-cookies-";
// What fs.mkdtemp appends to the prefix.
const TEMP_NAME = /^jai-chrome-cookies-[A-Za-z0-9]{6}$/;
// Chrome's cookie schema version that put SHA-256(host_key) in front of every encrypted value.
export const FIRST_HASHED_VERSION = 24;
// Windows FILETIME-style epoch: microseconds from 1601-01-01. These read in SQL, because they pass 2^53.
const EPOCH_DELTA_SECONDS = 11644473600;
const IV = Buffer.alloc(16, 0x20);
// A copy folder younger than this may belong to a read in another process: a sweep leaves it alone.
const SWEEP_MIN_AGE_MS = 10 * 60_000;
// Decoding is strict, so a value that is not UTF-8 is left out rather than imported with U+FFFD in it. A leading byte
// order mark is data in a cookie value, not a marker to strip.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class ChromeCookiesError extends Error {
  /** `blocked`: macOS refused the file (the protection of other apps' data), which Full Disk Access lifts. */
  code: "not-found" | "unreadable" | "blocked" | "schema" | "keychain" | "copy-removed" | "torn";
  /** For `keychain`: the exit code of the `security` command, when it had one. */
  exitCode?: number;
  constructor(code: ChromeCookiesError["code"], message: string, exitCode?: number) {
    super(message);
    this.name = "ChromeCookiesError";
    this.code = code;
    if (exitCode !== undefined) this.exitCode = exitCode;
  }
}

export type ChromeCookiesFs = {
  copyFile: (from: string, to: string) => Promise<void>;
  /** Creates the folder with mode 0700, as fs.mkdtemp does. */
  mkdtemp: (prefix: string) => Promise<string>;
  rm: (target: string, options: { recursive?: boolean; force: boolean }) => Promise<void>;
  readdir: (folder: string) => Promise<string[]>;
  lstat: (target: string) => Promise<{
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    uid: number;
    mtimeMs: number;
  }>;
  stat: (target: string) => Promise<{ size: number; mtimeMs: number }>;
};

export type ChromeCookiesEnv = {
  fs: ChromeCookiesFs;
  /** The folder the private copy goes in; the system temporary folder in the app. */
  tmpRoot: string;
  /** Opens a database file read-write: a copy with a hot journal needs the rollback, which writes. */
  openDatabase: (file: string) => DatabaseSync;
  /** The clock, in milliseconds. */
  now: () => number;
  /** The id of the user running the app: a sweep removes only folders that user owns. */
  uid: number;
};

/** One row of the cookies table, with the times already converted to Unix seconds. */
export type ChromeCookieRow = {
  host: string;
  name: string;
  path: string;
  /** Unix seconds, or null for a session cookie. */
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
  sameSite: number;
  /** Chrome's `source_scheme`: 0 unset, 1 http, 2 https. Read for the record; the mapping does not use it. */
  sourceScheme: number;
  /** `top_frame_site_key`: non-empty for a partitioned cookie. */
  partitionKey: string;
  encrypted: Buffer;
  /** The plaintext column, which is set only on cookies Chrome left unencrypted. */
  value: string;
  /** The plaintext column held bytes that are not UTF-8: `value` is empty and the cookie is not usable. */
  valueInvalid: boolean;
};

export type ChromeCookieRead = { version: number; rows: ChromeCookieRow[] };

// Columns the read cannot go without. Others (has_expires, is_persistent, samesite, source_scheme, top_frame_site_key)
// came with later schema versions; a missing one is read as its default.
const REQUIRED = [
  "host_key",
  "name",
  "path",
  "expires_utc",
  "is_secure",
  "is_httponly",
  "encrypted_value",
  "value",
];

function readRows(db: DatabaseSync): ChromeCookieRead {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").all() as Record<
    string,
    unknown
  >[];
  const version = Number.parseInt(String(meta[0]?.value ?? ""), 10);
  if (!Number.isInteger(version)) {
    throw new ChromeCookiesError("schema", "Chrome's cookie database has no schema version");
  }
  const columns = new Set(
    (db.prepare("PRAGMA table_info(cookies)").all() as Record<string, unknown>[]).map((row) =>
      String(row.name),
    ),
  );
  if (REQUIRED.some((column) => !columns.has(column))) {
    throw new ChromeCookiesError("schema", "Chrome's cookie database lacks an expected column");
  }
  const has = (column: string) => columns.has(column);
  const persistent = has("has_expires")
    ? has("is_persistent")
      ? "(has_expires = 1 OR is_persistent = 1)"
      : "has_expires = 1"
    : has("is_persistent")
      ? "is_persistent = 1"
      : "1";
  // Columns are listed one by one: `creation_utc` and `last_access_utc` are past 2^53 too, and node:sqlite throws on
  // reading any such integer. The expiry is converted here, and only for a cookie that has one.
  const select = [
    "host_key",
    "name",
    "path",
    `CASE WHEN ${persistent} AND expires_utc > 0 THEN expires_utc / 1000000 - ${EPOCH_DELTA_SECONDS} END AS expires_unix`,
    "is_secure",
    "is_httponly",
    has("samesite") ? "COALESCE(samesite, -1) AS samesite" : "-1 AS samesite",
    has("source_scheme") ? "COALESCE(source_scheme, 0) AS source_scheme" : "0 AS source_scheme",
    has("top_frame_site_key")
      ? "COALESCE(top_frame_site_key, '') AS top_frame_site_key"
      : "'' AS top_frame_site_key",
    "encrypted_value",
    // As bytes, so a value that is not UTF-8 is seen as such and not turned into U+FFFD by the driver.
    "CAST(COALESCE(value, '') AS BLOB) AS value",
  ].join(", ");
  const statement = db.prepare(`SELECT ${select} FROM cookies`);
  const rows = (statement.all() as Record<string, unknown>[]).map((row): ChromeCookieRow => {
    let value = "";
    let valueInvalid = false;
    try {
      value = strictUtf8.decode(row.value instanceof Uint8Array ? row.value : new Uint8Array());
    } catch {
      valueInvalid = true;
    }
    return {
      host: String(row.host_key),
      name: String(row.name),
      path: String(row.path),
      expires: row.expires_unix === null ? null : Number(row.expires_unix),
      secure: Number(row.is_secure) === 1,
      httpOnly: Number(row.is_httponly) === 1,
      sameSite: Number(row.samesite),
      sourceScheme: Number(row.source_scheme),
      partitionKey: String(row.top_frame_site_key),
      encrypted:
        row.encrypted_value instanceof Uint8Array
          ? Buffer.from(row.encrypted_value)
          : Buffer.alloc(0),
      value,
      valueInvalid,
    };
  });
  return { version, rows };
}

// What an error carries to the caller: a short code, never the underlying message, which can quote what was read.
const safeCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : "unknown";
};

export type ChromeCookies = {
  /** Reads every cookie row of one cookie file, through a private copy that is gone before this returns. */
  read: (cookiesPath: string) => Promise<ChromeCookieRead>;
  /** Removes copies a crash left behind. Run at startup. Returns how many it removed. */
  sweep: () => Promise<number>;
};

const SIBLINGS = ["-journal", "-wal"];
// Every file the copy can end up with: SQLite adds a shared-memory file beside a write-ahead log it opens.
const COPY_FILES = ["", "-journal", "-wal", "-shm"];
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

const tornError = () =>
  new ChromeCookiesError("torn", "Chrome was writing its cookies; quit Chrome and try again");

function quickCheckPasses(db: DatabaseSync): boolean {
  try {
    const rows = db.prepare("PRAGMA quick_check").all() as Record<string, unknown>[];
    return rows.length === 1 && Object.values(rows[0])[0] === "ok";
  } catch {
    return false;
  }
}

export function createChromeCookies(env: ChromeCookiesEnv): ChromeCookies {
  const { fs } = env;
  // Folders of reads in flight in this process, which a sweep must leave alone.
  const active = new Set<string>();

  async function copyOne(from: string, to: string, required: boolean): Promise<void> {
    try {
      await fs.copyFile(from, to);
    } catch (error) {
      if (!required && codeOf(error) === "ENOENT") return;
      throw error;
    }
  }

  // What the source looks like now: the size and modification time of the file and of a journal or log beside it.
  async function fingerprint(cookiesPath: string): Promise<string> {
    const parts: string[] = [];
    for (const suffix of ["", ...SIBLINGS]) {
      try {
        const info = await fs.stat(`${cookiesPath}${suffix}`);
        parts.push(`${info.size}:${info.mtimeMs}`);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") throw error;
        parts.push("absent");
      }
    }
    return parts.join("|");
  }

  /** Copies the file and what sits beside it. False when the source changed while it was being copied. */
  async function copyAll(cookiesPath: string, copy: string): Promise<boolean> {
    const before = await fingerprint(cookiesPath);
    await copyOne(cookiesPath, copy, true);
    // The rollback journal or the write-ahead log holds writes the main file does not have yet.
    for (const suffix of SIBLINGS) {
      await copyOne(`${cookiesPath}${suffix}`, `${copy}${suffix}`, false);
    }
    return before === (await fingerprint(cookiesPath));
  }

  return {
    async read(cookiesPath) {
      let folder: string | undefined;
      let db: DatabaseSync | undefined;
      let torn = false;
      try {
        folder = await fs.mkdtemp(path.join(env.tmpRoot, TEMP_PREFIX));
        active.add(folder);
        const copy = path.join(folder, "Cookies");
        if (!(await copyAll(cookiesPath, copy))) {
          // Chrome wrote while the copy ran. Start again from nothing, so that a journal committed and deleted since
          // does not stay in the copy beside a file that no longer needs it.
          for (const file of COPY_FILES) await fs.rm(`${copy}${file}`, { force: true });
          torn = !(await copyAll(cookiesPath, copy));
        }
        db = env.openDatabase(copy);
        // A copy taken twice while Chrome wrote may still be whole: only a failed check says it is not.
        if (torn && !quickCheckPasses(db)) throw tornError();
        return readRows(db);
      } catch (error) {
        if (error instanceof ChromeCookiesError) throw error;
        const code = safeCode(error);
        if (code === "ENOENT" && folder !== undefined) {
          // Either the source is not there, or something removed our folder (a sweep from another process).
          const folderGone = await fs.lstat(folder).then(
            () => false,
            (lstatError) => codeOf(lstatError) === "ENOENT",
          );
          throw folderGone
            ? new ChromeCookiesError(
                "copy-removed",
                "The copy of Chrome's cookies was removed while it was read",
              )
            : new ChromeCookiesError("not-found", "Chrome's cookie file was not found");
        }
        // A refusal before our folder is there is of the temporary folder, not of Chrome's file. Inside our own folder nothing is refused.
        if (folder !== undefined && (code === "EPERM" || code === "EACCES"))
          throw new ChromeCookiesError("blocked", "macOS blocked Chrome's cookie file");
        if (torn) throw tornError();
        throw new ChromeCookiesError("unreadable", `Chrome's cookies could not be read (${code})`);
      } finally {
        try {
          db?.close();
        } catch {
          // Closing a database that failed to open is not worth another error.
        }
        if (folder) {
          active.delete(folder);
          // A failed removal leaves the copy for the next sweep; it must not hide the read's own result.
          await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
    async sweep() {
      let removed = 0;
      const entries = await fs.readdir(env.tmpRoot).catch(() => [] as string[]);
      for (const entry of entries) {
        if (!TEMP_NAME.test(entry)) continue;
        const target = path.join(env.tmpRoot, entry);
        if (active.has(target)) continue;
        try {
          const info = await fs.lstat(target);
          // A symlink or a file with our prefix is not ours, nor is a folder of another user.
          if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== env.uid) continue;
          // A young folder may belong to a read running in another process.
          if (env.now() - info.mtimeMs < SWEEP_MIN_AGE_MS) continue;
          await fs.rm(target, { recursive: true, force: true });
          removed += 1;
        } catch {
          // Gone already, or not removable: the next sweep tries again.
        }
      }
      return removed;
    },
  };
}

export type RowKind = "plain" | "v10" | "v11" | "other";
/** How a row's value is stored: not encrypted, `v10` (the one format read here), `v11`, or something else. */
export const kindOf = (blob: Buffer): RowKind => {
  if (blob.length === 0) return "plain";
  const prefix = blob.subarray(0, 3).toString("latin1");
  return prefix === "v10" || prefix === "v11" ? prefix : "other";
};

export type ChromeSiteSummary = SiteSummary & {
  /** Rows this reader cannot import: `v11` or unknown prefixes, a value that is not UTF-8, or a schema before 24. */
  unsupported: number;
};

/**
 * Sites with their cookie counts. Needs no key: only the plain columns are read. A row counts as importable only when
 * `decrypt` could deliver it (`v10`, or a plaintext value, in a schema from 24 on); the rest are `unsupported`, so the
 * list does not promise more than an import returns.
 */
export function listSites(read: ChromeCookieRead, options: MapOptions): ChromeSiteSummary[] {
  const supported: SourceCookie[] = [];
  const others = new Map<string, { count: number; session: number }>();
  for (const row of read.rows) {
    const kind = kindOf(row.encrypted);
    if (
      read.version >= FIRST_HASHED_VERSION &&
      (kind === "v10" || (kind === "plain" && !row.valueInvalid))
    ) {
      supported.push(toSource(row, ""));
      continue;
    }
    const site = siteOf(row.host);
    const entry = others.get(site) ?? { count: 0, session: 0 };
    entry.count += 1;
    if (row.expires === null) entry.session += 1;
    others.set(site, entry);
  }
  const sites = new Map<string, ChromeSiteSummary>(
    summarizeSites(supported, options).map((summary) => [
      summary.site,
      { ...summary, unsupported: 0 },
    ]),
  );
  for (const [site, entry] of others) {
    const summary = sites.get(site) ?? {
      site,
      total: 0,
      importable: 0,
      session: 0,
      skipped: {},
      unsupported: 0,
    };
    summary.total += entry.count;
    summary.session += entry.session;
    summary.unsupported += entry.count;
    sites.set(site, summary);
  }
  return [...sites.values()].sort((a, b) => b.total - a.total || a.site.localeCompare(b.site));
}

const toSource = (row: ChromeCookieRow, value: string): SourceCookie => ({
  host: row.host,
  name: row.name,
  value,
  path: row.path,
  expires: row.expires,
  secure: row.secure,
  httpOnly: row.httpOnly,
  sameSite: row.sameSite,
  partitionKey: row.partitionKey,
});

export type DecryptStats = {
  rows: number;
  /** Rows Chrome stored unencrypted (no encrypted value). */
  plain: number;
  /** Rows with a `v10` value, the one format read here. */
  v10: number;
  /** Rows with a `v11` value (not used on macOS): skipped. */
  v11: number;
  /** Rows with any other prefix: skipped. */
  other: number;
  /** `v10` rows whose value decrypted and carried the right SHA-256(host_key): the key is proven by these. */
  hashPassed: number;
  /** `v10` rows that decrypted to a value with a different hash, or too short to carry one. */
  hashMismatch: number;
  /** `v10` rows whose padding was wrong, which is what a wrong key usually looks like. */
  badPadding: number;
  /** Rows whose value, decrypted or plain, is not UTF-8: left out, never imported with replacement characters. */
  invalidValue: number;
};

export type ChromeDecryptResult =
  | { status: "too-old"; version: number; message: string; stats: DecryptStats }
  | { status: "ok"; cookies: SourceCookie[]; keyVerified: boolean; stats: DecryptStats };

export type CryptoDeps = {
  pbkdf2Sync: typeof pbkdf2Sync;
  createDecipheriv: typeof createDecipheriv;
};

/**
 * Decrypts the rows with the Keychain password. Takes the password Buffer and zeroes it, and the key derived from it,
 * before returning. Only the `v10` format is read. From schema 24 every plaintext starts with SHA-256(host_key): a row
 * counts only when that matches, which is also what proves the key. Earlier schemas have no such check, so a wrong key
 * could pass for a right one: they are refused ("Chrome version too old").
 */
export function decrypt(
  read: ChromeCookieRead,
  password: Buffer,
  deps: CryptoDeps = { pbkdf2Sync, createDecipheriv },
): ChromeDecryptResult {
  const stats: DecryptStats = {
    rows: read.rows.length,
    plain: 0,
    v10: 0,
    v11: 0,
    other: 0,
    hashPassed: 0,
    hashMismatch: 0,
    badPadding: 0,
    invalidValue: 0,
  };
  let key: Buffer | undefined;
  try {
    if (read.version < FIRST_HASHED_VERSION) {
      return {
        status: "too-old",
        version: read.version,
        message: "Chrome version too old",
        stats,
      };
    }
    key = deps.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
    const hashes = new Map<string, Buffer>();
    const cookies: SourceCookie[] = [];
    for (const row of read.rows) {
      const kind = kindOf(row.encrypted);
      if (kind === "plain") {
        stats.plain += 1;
        if (row.valueInvalid) stats.invalidValue += 1;
        else cookies.push(toSource(row, row.value));
        continue;
      }
      if (kind === "v11") {
        stats.v11 += 1;
        continue;
      }
      if (kind === "other") {
        stats.other += 1;
        continue;
      }
      stats.v10 += 1;
      let head: Buffer | undefined;
      let tail: Buffer | undefined;
      let plaintext: Buffer;
      try {
        const decipher = deps.createDecipheriv("aes-128-cbc", key, IV);
        head = decipher.update(row.encrypted.subarray(3));
        tail = decipher.final();
        plaintext = Buffer.concat([head, tail]);
      } catch {
        stats.badPadding += 1;
        continue;
      } finally {
        // The pieces hold the plaintext too, and one of them is all there is when `final` throws.
        head?.fill(0);
        tail?.fill(0);
      }
      let expected = hashes.get(row.host);
      if (!expected) {
        expected = createHash("sha256").update(row.host, "utf8").digest();
        hashes.set(row.host, expected);
      }
      if (plaintext.length < 32 || !plaintext.subarray(0, 32).equals(expected)) {
        stats.hashMismatch += 1;
        plaintext.fill(0);
        continue;
      }
      stats.hashPassed += 1;
      try {
        cookies.push(toSource(row, strictUtf8.decode(plaintext.subarray(32))));
      } catch {
        stats.invalidValue += 1;
      }
      plaintext.fill(0);
    }
    return { status: "ok", cookies, keyVerified: stats.hashPassed > 0, stats };
  } finally {
    key?.fill(0);
    password.fill(0);
  }
}

export type RunBuffer = (
  file: string,
  args: string[],
  options: { encoding: "buffer" },
) => Promise<{ stdout: Buffer }>;

/**
 * Asks the macOS Keychain for Chrome's "Chrome Safe Storage" password, which makes macOS ask the person. The result is
 * a Buffer for `decrypt`, which zeroes it. On a refusal or a cancel this throws only the exit code: the error `run`
 * threw is dropped, because it carries the command's output.
 */
export async function readChromePassword(run: RunBuffer): Promise<Buffer> {
  let stdout: Buffer;
  try {
    ({ stdout } = await run(
      "/usr/bin/security",
      ["find-generic-password", "-w", "-s", "Chrome Safe Storage", "-a", "Chrome"],
      { encoding: "buffer" },
    ));
  } catch (error) {
    const own = error as { code?: unknown; stdout?: unknown; stderr?: unknown } | null;
    if (own?.stdout instanceof Uint8Array) own.stdout.fill(0);
    if (own?.stderr instanceof Uint8Array) own.stderr.fill(0);
    const exitCode = typeof own?.code === "number" ? own.code : undefined;
    throw new ChromeCookiesError(
      "keychain",
      exitCode === undefined
        ? "The Keychain did not give Chrome's key"
        : `The Keychain did not give Chrome's key (exit code ${exitCode})`,
      exitCode,
    );
  }
  // `security -w` ends the password with one newline.
  const end =
    stdout.length > 0 && stdout[stdout.length - 1] === 0x0a ? stdout.length - 1 : stdout.length;
  const password = Buffer.from(stdout.subarray(0, end));
  stdout.fill(0);
  if (password.length === 0) {
    throw new ChromeCookiesError("keychain", "The Keychain gave an empty key");
  }
  return password;
}
