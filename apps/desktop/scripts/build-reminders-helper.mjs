// Compiles Apple Reminders' Swift helper (reminders-helper/) to dist/reminders-helper, next to main.js, where main.ts looks for it and
// what the Mac package ships (docs/reminders-plan.md). `pnpm build` runs this; the app never compiles at run time. A build whose source
// and target are unchanged keeps the binary it has. Without the Command Line Tools the build goes on without it and JAI says Reminders
// is not available; `pnpm package:mac` refuses to package without it.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const desktop = path.join(import.meta.dirname, "..");
export const remindersHelperSource = path.join(desktop, "reminders-helper/reminders-helper.swift");
export const remindersHelperPath = path.join(desktop, "dist/reminders-helper");
/** `requestFullAccessToReminders` is in macOS 14 and later. */
export const REMINDERS_HELPER_MIN_MACOS = "14.0";

const compile = (args) =>
  new Promise((resolve) => {
    execFile("/usr/bin/swiftc", args, { timeout: 300_000 }, (error, _stdout, stderr) =>
      resolve(error ? String(stderr || error.message).trim() : null),
    );
  });

/** Builds the helper unless the one in dist/ was built from the same source for the same target. True when a binary is there. */
export async function buildRemindersHelper({ log = console } = {}) {
  if (process.platform !== "darwin") return false;
  const output = remindersHelperPath;
  const target = `${arch() === "x64" ? "x86_64" : "arm64"}-apple-macos${REMINDERS_HELPER_MIN_MACOS}`;
  const stamp = `${output}.sha256`;
  const hash = createHash("sha256")
    .update(readFileSync(remindersHelperSource))
    .update(target)
    .digest("hex");
  if (existsSync(output) && existsSync(stamp) && readFileSync(stamp, "utf8") === hash) return true;
  rmSync(stamp, { force: true });
  mkdirSync(path.dirname(output), { recursive: true });
  const temp = `${output}.${process.pid}.${randomUUID()}.tmp`;
  const problem = existsSync("/usr/bin/swiftc")
    ? await compile(["-O", "-target", target, remindersHelperSource, "-o", temp])
    : "no /usr/bin/swiftc";
  if (problem || !existsSync(temp)) {
    rmSync(temp, { force: true });
    rmSync(output, { force: true });
    log.warn(`The Reminders helper was not built: ${problem ?? "no output"}`);
    return false;
  }
  renameSync(temp, output);
  writeFileSync(stamp, hash);
  log.log(`Built the Reminders helper for ${target}.`);
  return true;
}

// Only when run as the script (the real path: argv[1] keeps symlinks).
const runAsScript = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};
if (runAsScript()) await buildRemindersHelper();
