#!/usr/bin/env node
// A probe for the cookie readers, for the person at the keyboard only. It reads the REAL Chrome or Safari cookies on this
// Mac, so it never runs from a test, a script or an agent. Usage:
//   node apps/desktop/scripts/cookie-probe.mjs chrome [profile-folder] [--sites]    (default profile: Default)
//   node apps/desktop/scripts/cookie-probe.mjs safari [--sites]
// Chrome: macOS asks for the "Chrome Safe Storage" Keychain item; answer Allow or Deny. Safari: needs Full Disk Access
// for the terminal. The cookie file is copied (Chrome) and read, never changed.
//
// It prints counts only: the schema version, how many values had each prefix, how many passed the hash check, counts
// across all sites, and the exit code of `security` when the Keychain says no. The per-site counts, which name the sites,
// are printed only with --sites: hostnames are browsing history. It never prints a cookie name, a value or a key, and it
// never prints an error object (the one from `security` carries its output).
import { execFile } from "node:child_process";
import { access, copyFile, lstat, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import {
  ChromeCookiesError,
  createChromeCookies,
  decrypt,
  listSites,
  readChromePassword,
} from "../src/chrome-cookies.ts";
import { ChromeProfilesError, chromeCookiesPath } from "../src/chrome-profiles.ts";
import { summarizeSites } from "../src/cookie-map.ts";
import { SafariCookiesError, readSafariCookies } from "../src/safari-cookies.ts";

const TOP_SITES = 40;
const FLAGS = new Set(["--sites"]);

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(
    "cookie-probe reads real browser cookies and must be run by a person in a terminal. Not running.",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const showSites = args.includes("--sites");
const [browser, profileArg] = args.filter((arg) => !arg.startsWith("--"));
if (
  (browser !== "chrome" && browser !== "safari") ||
  args.some((arg) => arg.startsWith("--") && !FLAGS.has(arg))
) {
  console.error("Usage: cookie-probe.mjs chrome [profile-folder] [--sites] | safari [--sites]");
  process.exit(2);
}

if (showSites)
  console.log("--sites: the output will name the sites, which is your browsing history.");
console.log(
  browser === "chrome"
    ? "This reads this Mac's real Chrome cookies and asks the Keychain for the Chrome key (macOS shows a prompt).\nIt prints counts only."
    : "This reads this Mac's real Safari cookies (Full Disk Access needed). It prints counts only.",
);
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const answer = await terminal.question("Type PROBE to continue: ");
terminal.close();
if (answer.trim() !== "PROBE") {
  console.log("Not confirmed. Nothing was read.");
  process.exit(1);
}

const home = homedir();
const nowSeconds = Math.floor(Date.now() / 1000);
const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );

function printSites(sites) {
  const all = { cookies: 0, importable: 0, session: 0, unsupported: 0, skipped: {} };
  for (const site of sites) {
    all.cookies += site.total;
    all.importable += site.importable;
    all.session += site.session;
    all.unsupported += site.unsupported ?? 0;
    for (const [reason, count] of Object.entries(site.skipped)) {
      all.skipped[reason] = (all.skipped[reason] ?? 0) + count;
    }
  }
  console.log(
    `sites: ${sites.length}, cookies: ${all.cookies}, importable: ${all.importable}, session: ${all.session}, unsupported: ${all.unsupported}`,
  );
  console.log(
    `partitioned: ${all.skipped.partitioned ?? 0}, expired: ${all.skipped.expired ?? 0}, skipped by reason: ${
      Object.entries(all.skipped)
        .map(([reason, count]) => `${reason}=${count}`)
        .join(" ") || "none"
    }`,
  );
  if (!showSites) {
    console.log("Per-site counts are left out. Add --sites to list them (they name the sites).");
    return;
  }
  console.log("WARNING: the hostnames below are your browsing history.");
  for (const site of sites.slice(0, TOP_SITES)) {
    const skipped = Object.entries(site.skipped)
      .map(([reason, count]) => `${reason}=${count}`)
      .join(" ");
    console.log(
      `  ${site.site}: total=${site.total} importable=${site.importable} session=${site.session} unsupported=${site.unsupported ?? 0}${skipped ? ` skipped: ${skipped}` : ""}`,
    );
  }
  if (sites.length > TOP_SITES) console.log(`  ... and ${sites.length - TOP_SITES} more sites`);
}

async function probeChrome() {
  const env = { home, readFile, exists };
  const cookiesPath = await chromeCookiesPath(env, profileArg ?? "Default");
  if (!cookiesPath) {
    console.log("No cookie file for that profile.");
    return 1;
  }
  const reader = createChromeCookies({
    fs: { copyFile, mkdtemp, rm, readdir, lstat, stat },
    tmpRoot: tmpdir(),
    openDatabase: (file) => new DatabaseSync(file),
    now: () => Date.now(),
    uid: process.getuid(),
  });
  await reader.sweep();
  const read = await reader.read(cookiesPath);
  console.log(`schema version: ${read.version}, rows: ${read.rows.length}`);
  if (read.version < 24) {
    console.log(
      "Chrome version too old: no hash check exists before schema 24, so nothing is decrypted.",
    );
    printSites(listSites(read, { nowSeconds }));
    return 0;
  }
  const password = await readChromePassword(
    (file, args, options) =>
      new Promise((resolve, reject) => {
        // No timeout: macOS waits for the person to answer the Keychain prompt.
        execFile(file, args, options, (error, stdout) =>
          error ? reject(error) : resolve({ stdout }),
        );
      }),
  );
  const result = decrypt(read, password);
  const { stats } = result;
  console.log(
    `prefixes: v10=${stats.v10} v11=${stats.v11} plain=${stats.plain} other=${stats.other}`,
  );
  const rate = stats.v10 === 0 ? "n/a" : `${((100 * stats.hashPassed) / stats.v10).toFixed(1)}%`;
  console.log(
    `hash check: ${stats.hashPassed}/${stats.v10} passed (${rate}); hash mismatch=${stats.hashMismatch} bad padding=${stats.badPadding} values not UTF-8=${stats.invalidValue}`,
  );
  printSites(
    result.status === "ok" && result.keyVerified
      ? summarizeSites(result.cookies, { nowSeconds })
      : listSites(read, { nowSeconds }),
  );
  return 0;
}

async function probeSafari() {
  const { cookies, malformed } = await readSafariCookies({ home, readFile });
  console.log(`cookies: ${cookies.length}, malformed records: ${malformed}`);
  printSites(summarizeSites(cookies, { nowSeconds }));
  return 0;
}

try {
  process.exitCode = await (browser === "chrome" ? probeChrome() : probeSafari());
} catch (error) {
  // Only the readers' own errors, whose messages carry no cookie data, are described. Anything else is named, not shown.
  if (error instanceof ChromeCookiesError && error.code === "keychain") {
    console.log(
      error.exitCode === undefined
        ? "security: no exit code (it did not run or was stopped)"
        : `security exit code: ${error.exitCode}`,
    );
  } else if (
    error instanceof ChromeCookiesError ||
    error instanceof ChromeProfilesError ||
    error instanceof SafariCookiesError
  ) {
    console.log(`${error.name}: ${error.code}`);
  } else {
    console.log(`unexpected failure (${error instanceof Error ? error.name : typeof error})`);
  }
  process.exitCode = 3;
}
