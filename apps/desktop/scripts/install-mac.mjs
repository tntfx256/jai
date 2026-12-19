#!/usr/bin/env node
// Build JAI and replace the installed copy in ~/Applications under its selected identity.
// Usage: pnpm install:mac [--no-open] [--dest <path/to/App.app>] [--source <path/to/App.app>]
//   --source  install this .app instead of building the package
//   --dest    where to install (default ~/Applications/<app name>.app)
//   --no-open do not open the app afterwards
// Relative paths resolve against pnpm's INIT_CWD, which is the repository root when run through pnpm.
// It never reads or writes the app's data folder.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packageIdentity } from "./app-identity.mjs";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const plist = (app, key) =>
  execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", `Print :${key}`, join(app, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();

export function bundleInfo(app) {
  return { id: plist(app, "CFBundleIdentifier"), executable: plist(app, "CFBundleExecutable") };
}

export function verifySignature(app) {
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
}

// Leftovers from an interrupted run: <name>.installing-<pid> and <name>.previous-<pid> next to the destination.
export function leftovers(dest) {
  const dir = dirname(dest),
    name = basename(dest);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(
      (entry) => entry.startsWith(`${name}.installing-`) || entry.startsWith(`${name}.previous-`),
    )
    .map((entry) => join(dir, entry));
}

// The real path of a process's executable: ps shows argv[0], which can be relative, a symlink or a custom name,
// so ask lsof for the file the process actually runs.
function executableOf(pid, executable) {
  try {
    const files = execFileSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter((line) => line.startsWith("n"))
      .map((line) => line.slice(1));
    const main = files.find((file) => file.endsWith(`/Contents/MacOS/${executable}`));
    return main ? realpathSync.native(main) : null;
  } catch {
    return null;
  }
}

// Running processes whose executable file has this name, with the real path of that file.
function processesNamed(executable) {
  const lines = execFileSync("/bin/ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).split("\n");
  return lines
    .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((match) => match && basename(match[2]) === executable)
    .map((match) => ({ pid: Number(match[1]), path: executableOf(Number(match[1]), executable) }))
    .filter((proc) => proc.path);
}

// Processes whose executable is exactly <app>/Contents/MacOS/<executable>. Helpers under Frameworks never match,
// and neither does another copy of the app elsewhere that shares its bundle id.
export function runningFrom(app, executable) {
  if (!existsSync(app)) return [];
  // native realpath returns the on-disk letter case, as lsof does, so a --dest typed in another case still matches.
  const target = join(realpathSync.native(app), "Contents/MacOS", executable);
  return processesNamed(executable)
    .filter((proc) => proc.path === target)
    .map((proc) => proc.pid);
}

// Other running copies of an app with this bundle id at another path.
function runningElsewhere(app, { id, executable }) {
  const own = existsSync(app) ? realpathSync.native(app) : resolve(app);
  const apps = [
    ...new Set(
      processesNamed(executable).map((proc) =>
        proc.path.slice(0, -`/Contents/MacOS/${executable}`.length),
      ),
    ),
  ];
  return apps.filter(
    (other) =>
      other !== own &&
      (() => {
        try {
          return bundleInfo(other).id === id;
        } catch {
          return false;
        }
      })(),
  );
}

// The destination must be absent or an app with the same bundle id; a symlink is refused so the link target is not
// left behind with the old app.
export function checkDest(dest, { id }) {
  if (
    !existsSync(dest) &&
    !(() => {
      try {
        return lstatSync(dest).isSymbolicLink();
      } catch {
        return false;
      }
    })()
  )
    return;
  if (lstatSync(dest).isSymbolicLink()) {
    let target = "its target";
    try {
      target = realpathSync(dest);
    } catch {}
    throw new Error(`${dest} is a symlink; install to the real path (${target}) instead.`);
  }
  let existing;
  try {
    existing = bundleInfo(dest).id;
  } catch {
    throw new Error(`${dest} exists but is not an app; move it away first.`);
  }
  if (existing !== id)
    throw new Error(`${dest} is a different app (${existing}, not ${id}); not replacing it.`);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// Electron turns SIGTERM into app.quit(), so JAI runs its before-quit shutdown (it waits for the engine to stop).
// Never escalates to SIGKILL: if the app does not exit in time, stop and let the user quit it.
export async function quitRunning(
  pids,
  { timeoutMs = 600_000, noticeMs = 5_000, log = console.log } = {},
) {
  for (const pid of pids) {
    log(`Quitting the running app (pid ${pid})…`);
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  const start = Date.now();
  const end = start + timeoutMs;
  let told = false;
  while (pids.some(alive)) {
    // JAI asks before it quits while a chat or agent is working, and waits for the answer: say so, and leave time to give it.
    if (!told && Date.now() >= start + noticeMs) {
      told = true;
      log(
        'JAI has not quit yet. If it is asking "Quit JAI?", choose Quit JAI to go on (it asks while a chat or agent is working); otherwise it is still stopping its tools. After Cancel, or to keep the installed app, press Ctrl+C here.',
      );
    }
    if (Date.now() > end)
      throw new Error(
        `The running app (pid ${pids.filter(alive).join(", ")}) did not quit within ${timeoutMs / 1000} s. Its "Quit JAI?" question may be unanswered or cancelled, or it is still stopping its tools: quit it yourself and run this again.`,
      );
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Copy next to the destination first, so a failed copy never leaves you without an app. The swap is two renames on
// the same volume; if the second fails, the first is undone.
export function replaceApp(source, dest, { log = console.log } = {}) {
  mkdirSync(dirname(dest), { recursive: true });
  const staging = `${dest}.installing-${process.pid}`,
    previous = `${dest}.previous-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  try {
    execFileSync("/usr/bin/ditto", [source, staging], { stdio: "pipe" });
    verifySignature(staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`Copying ${source} failed; ${dest} was not changed. ${error.message}`);
  }
  const hadPrevious = existsSync(dest);
  try {
    if (hadPrevious) renameSync(dest, previous);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`Could not move ${dest} aside; it was not changed. ${error.message}`);
  }
  try {
    renameSync(staging, dest);
  } catch (error) {
    if (hadPrevious) renameSync(previous, dest);
    rmSync(staging, { recursive: true, force: true });
    throw new Error(`Replacing ${dest} failed and the previous app was put back. ${error.message}`);
  }
  if (hadPrevious) rmSync(previous, { recursive: true, force: true });
  log(`Installed ${dest}`);
}

export function parseArgs(argv, cwd = process.env.INIT_CWD ?? process.cwd()) {
  const options = { open: true, dest: null, source: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "--no-open") options.open = false;
    else if (arg === "--dest" || arg === "--source") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a path`);
      if (!value.replace(/\/+$/, "").endsWith(".app"))
        throw new Error(`${arg} must be an .app path, not ${value}`);
      options[arg.slice(2)] = resolve(cwd, value);
    } else throw new Error(`Unknown option ${arg}`);
  }
  options.dest ??= join(
    homedir(),
    "Applications",
    options.source ? basename(options.source) : `${packageIdentity().display}.app`,
  );
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  for (const leftover of leftovers(options.dest)) {
    console.warn(
      `Leftover from an interrupted install, not touched: ${leftover}` +
        (leftover.includes(".previous-") && !existsSync(options.dest)
          ? ` (rename it to ${options.dest} to get the old app back)`
          : ""),
    );
  }
  let source = options.source;
  if (!source) {
    // The build deletes the selected release bundle first, so never build while a copy runs from there.
    const release = resolve(desktop, "../../release", `${packageIdentity().display}.app`);
    let releaseExecutable = null;
    try {
      releaseExecutable = bundleInfo(release).executable;
    } catch {} // missing or incomplete: nothing runs from it
    if (releaseExecutable && runningFrom(release, releaseExecutable).length)
      throw new Error(
        `JAI is running from ${release}, which the build would delete. Quit it first.`,
      );
    execFileSync("pnpm", ["run", "package:mac"], { cwd: desktop, stdio: "inherit" });
    source = release;
  }
  verifySignature(source);
  const info = bundleInfo(source);
  checkDest(options.dest, info);
  // Keep the installed name's on-disk letter case even if --dest was typed differently.
  if (existsSync(options.dest)) options.dest = realpathSync.native(options.dest);
  await quitRunning(
    runningFrom(
      options.dest,
      existsSync(options.dest) ? bundleInfo(options.dest).executable : info.executable,
    ),
  );
  replaceApp(source, options.dest);
  if (!options.open) return;
  const others = runningElsewhere(options.dest, info);
  if (others.length) {
    console.warn(
      `Not opening: another copy with the same bundle id is running (${others.join(", ")}). It shares JAI's single-instance lock, so opening would only bring that one forward.`,
    );
    return;
  }
  execFileSync("/usr/bin/open", [options.dest]);
  console.log(`Opened ${options.dest}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
