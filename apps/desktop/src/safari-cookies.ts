import path from "node:path";
import type { SourceCookie } from "./cookie-map.ts";

/**
 * Safari's `Cookies.binarycookies`: unencrypted, a documented binary layout. Parsing is a pure function of the bytes;
 * reading takes the home folder and the file read from the caller.
 *
 * The layout below is from public descriptions of the format (the "binary cookies" write-ups and format specifications
 * that reverse-engineered it). Apple does not document it, and the flag bits, the field offsets and the epoch have NOT
 * been checked against a file written by this macOS. A field Safari adds later is ignored: every string is found by
 * its own offset, and the trailing checksum and property list are never read.
 *
 *   file    "cook" | page count (u32 big-endian) | page sizes (u32 big-endian, one per page) | pages | checksum, plist
 *   page    00 00 01 00 | cookie count (u32 LE) | cookie offsets (u32 LE, from the page start) | 00000000 | cookies
 *   cookie  size u32 | 4 bytes unknown | flags u32 (bit 0 secure, bit 2 HttpOnly) | 4 bytes unknown |
 *           offsets u32 from the cookie start to: url (the domain), name, path, value | 8 bytes zero |
 *           expiry f64 | creation f64 (seconds since 2001-01-01, little-endian) | NUL-terminated strings
 *   all numbers are little-endian unless marked
 */

export class SafariCookiesError extends Error {
  code: "permission" | "not-found" | "unreadable" | "not-cookies" | "truncated";
  constructor(code: SafariCookiesError["code"], message: string) {
    super(message);
    this.name = "SafariCookiesError";
    this.code = code;
  }
}

export type SafariCookiesEnv = {
  home: string;
  readFile: (file: string) => Promise<Uint8Array>;
};

export type SafariParse = {
  cookies: SourceCookie[];
  /**
   * Records (or whole pages) left out: offsets that did not hold together, a string that is not UTF-8, or an expiry
   * that is not a positive number.
   */
  malformed: number;
};

/** Seconds from the Unix epoch to 2001-01-01, the epoch of Safari's times. */
const APPLE_EPOCH = 978307200;
const RECORD_HEADER = 56;
const FLAG_SECURE = 1;
const FLAG_HTTP_ONLY = 4;
// Strict: a string that is not UTF-8 makes its record malformed instead of being imported with U+FFFD in it. A leading
// byte order mark is data in a cookie, not a marker to strip.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const safariCookiesPath = (home: string): string =>
  path.join(
    home,
    "Library",
    "Containers",
    "com.apple.Safari",
    "Data",
    "Library",
    "Cookies",
    "Cookies.binarycookies",
  );

/** A NUL-terminated string at `start` inside [recordStart, recordEnd), or null when it does not fit. */
function cString(
  bytes: Uint8Array,
  recordStart: number,
  recordEnd: number,
  offset: number,
): string | null {
  const start = recordStart + offset;
  if (offset < RECORD_HEADER || start >= recordEnd) return null;
  const record = bytes.subarray(start, recordEnd);
  const length = record.indexOf(0);
  if (length === -1) return null;
  try {
    return utf8.decode(record.subarray(0, length));
  } catch {
    return null;
  }
}

function parseRecord(
  view: DataView,
  bytes: Uint8Array,
  pageStart: number,
  pageSize: number,
  offset: number,
): SourceCookie | null {
  // The record must start inside the page and hold its own header.
  if (offset + RECORD_HEADER > pageSize) return null;
  const start = pageStart + offset;
  const size = view.getUint32(start, true);
  if (size < RECORD_HEADER || offset + size > pageSize) return null;
  const end = start + size;
  const host = cString(bytes, start, end, view.getUint32(start + 16, true));
  const name = cString(bytes, start, end, view.getUint32(start + 20, true));
  const cookiePath = cString(bytes, start, end, view.getUint32(start + 24, true));
  const value = cString(bytes, start, end, view.getUint32(start + 28, true));
  if (host === null || name === null || cookiePath === null || value === null) return null;
  const flags = view.getUint32(start + 8, true);
  const expiry = view.getFloat64(start + 40, true);
  // A cookie with no usable expiry is not read as a session cookie, which would be a guess: it is left out.
  if (!Number.isFinite(expiry) || expiry <= 0) return null;
  return {
    host,
    name,
    value,
    path: cookiePath,
    expires: expiry + APPLE_EPOCH,
    secure: (flags & FLAG_SECURE) !== 0,
    httpOnly: (flags & FLAG_HTTP_ONLY) !== 0,
    sameSite: -1,
    partitionKey: "",
  };
}

/**
 * The cookies in a `Cookies.binarycookies` file. A file that is not one, or is cut short, throws. A record whose own
 * offsets run outside its page, whose strings are not UTF-8, or whose expiry is not positive is left out and counted.
 * Nothing in an error quotes the file.
 */
export function parseBinaryCookies(bytes: Uint8Array): SafariParse {
  if (bytes.length < 8)
    throw new SafariCookiesError("truncated", "The Safari cookie file is truncated");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes[0] !== 0x63 || // c
    bytes[1] !== 0x6f || // o
    bytes[2] !== 0x6f || // o
    bytes[3] !== 0x6b // k
  ) {
    throw new SafariCookiesError("not-cookies", "This is not a Safari cookie file");
  }
  const pageCount = view.getUint32(4, false);
  const table = 8 + pageCount * 4;
  if (pageCount > bytes.length || table > bytes.length) {
    throw new SafariCookiesError("truncated", "The Safari cookie file is truncated");
  }
  const cookies: SourceCookie[] = [];
  let malformed = 0;
  let pageStart = table;
  for (let page = 0; page < pageCount; page += 1) {
    const pageSize = view.getUint32(8 + page * 4, false);
    if (pageStart + pageSize > bytes.length) {
      throw new SafariCookiesError("truncated", "The Safari cookie file is truncated");
    }
    const here = pageStart;
    pageStart += pageSize;
    // 4 bytes of header, a count, and the offsets that count implies.
    if (pageSize < 8 || view.getUint32(here, false) !== 0x00000100) {
      malformed += 1;
      continue;
    }
    const count = view.getUint32(here + 4, true);
    if (8 + count * 4 > pageSize) {
      malformed += 1;
      continue;
    }
    for (let index = 0; index < count; index += 1) {
      const cookie = parseRecord(
        view,
        bytes,
        here,
        pageSize,
        view.getUint32(here + 8 + index * 4, true),
      );
      if (cookie) cookies.push(cookie);
      else malformed += 1;
    }
  }
  return { cookies, malformed };
}

/** Reads and parses Safari's cookie file. `file` overrides the default location, for a file the person picked. */
export async function readSafariCookies(
  env: SafariCookiesEnv,
  file?: string,
): Promise<SafariParse> {
  let bytes: Uint8Array;
  try {
    bytes = await env.readFile(file ?? safariCookiesPath(env.home));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // Without Full Disk Access macOS answers a read of Safari's folder with EPERM, or EACCES.
    if (code === "EPERM" || code === "EACCES") {
      throw new SafariCookiesError("permission", "Safari's cookies need Full Disk Access");
    }
    if (code === "ENOENT")
      throw new SafariCookiesError("not-found", "Safari's cookie file was not found");
    throw new SafariCookiesError("unreadable", "Safari's cookie file could not be read");
  }
  return parseBinaryCookies(bytes);
}
