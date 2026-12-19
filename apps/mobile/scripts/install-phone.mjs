#!/usr/bin/env node
// Installs a built JAI phone app on a phone connected to this computer, and says what to tap when the phone is not ready.
//   node scripts/install-phone.mjs                  check: lists the phones it can see and what each one still needs; installs nothing
//   node scripts/install-phone.mjs <app> [--device <id>]   installs <app>: an .app folder (iPhone, macOS only) or an .apk (Android)
// It builds nothing, signs nothing, stores nothing and never asks for an Apple or Google password. adb is not bundled (SDK licence):
// it is found through $ADB, $ANDROID_HOME and PATH. The only thing it writes is a temp folder for devicectl's JSON, removed after.
// Exit codes: 0 installed (or a phone is ready, in check mode), 1 the install ran and failed, 2 nothing could be installed yet
// (no phone, a step to take first, a tool missing, a host that cannot do it), 64 bad usage.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";

const LIST_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
export const LINK_PLACEHOLDER = "jai://link?placeholder";
const PLATFORM_TOOLS_URL = "https://developer.android.com/tools/releases/platform-tools";

const USAGE = `Usage: install-phone.mjs [<app> [--device <id>]]
  <app>        an .app folder (iPhone, from a Mac) or an .apk (Android). Leave it out to only check which phones are ready.
  --device id  which phone, when more than one is ready: the id or UDID from the list, or an adb serial.`;

// Runs a program with stdin closed (nothing here ever reads an answer). Never throws: { code, stdout, stderr, missing, timedOut }.
export function run(file, args, { env, timeout }) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr, missing: false, timedOut: false });
        const missing = error.code === "ENOENT";
        resolve({
          code: typeof error.code === "number" ? error.code : 1,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") || (missing ? "" : error.message),
          missing,
          timedOut: error.killed === true && error.signal === "SIGTERM",
        });
      },
    );
    child.stdin?.end();
  });
}

const firstLines = (text, n = 12) => String(text).trim().split("\n").slice(0, n).join("\n");
const hostName = (host) =>
  host === "win32" ? "Windows" : host === "darwin" ? "this Mac" : "Linux";

// ---------- iPhone (devicectl JSON) ----------

// devicectl writes the version as an object ({ components, stringValue: "27.3" }), not a string.
const osVersion = (v) => String(v?.stringValue ?? (typeof v === "string" ? v : ""));

// The phones in `xcrun devicectl list devices --json-output` that are real iPhones, each with the steps still needed before an install.
// Fails closed: a document that does not say `success` or has no device list is an error, never "no phone".
export function detectIphones(json) {
  if (json?.info?.outcome !== "success" || !Array.isArray(json?.result?.devices)) {
    return { ok: false, reason: "devicectl did not report a device list", phones: [] };
  }
  const phones = [];
  for (const d of json.result.devices) {
    const hw = d?.properties?.hardware;
    if (!hw || hw.deviceType !== "iPhone" || (hw.fidelity ?? hw.reality) !== "physical") continue;
    const connection = d.properties.connection ?? {};
    const dev = d.properties.state?.developerModeStatus;
    const developerMode =
      dev && typeof dev === "object" ? (Object.keys(dev)[0] ?? "unknown") : "unknown";
    const phone = {
      id: String(d.identifier ?? ""),
      udid: String(hw.udid ?? ""),
      name: String(d.properties.state?.name ?? hw.marketingName ?? "iPhone"),
      model: String(hw.marketingName ?? "iPhone"),
      os: osVersion(d.properties.software?.osVersionNumber),
      steps: [],
    };
    // An unreachable phone says nothing reliable about its other settings (Developer Mode reads "disabled" for any phone not seen
    // lately), so only the reachability step is given.
    if (typeof connection.state !== "string" || connection.state === "unavailable") {
      phone.steps.push(
        "It is not reachable. Unlock it, plug it into this Mac with a cable (or put it on the same Wi-Fi), then run this again.",
      );
    } else {
      if (connection.pairingState !== "paired")
        phone.steps.push("Plug it in with a cable, unlock it and tap Trust on the phone.");
      if (developerMode === "disabled") {
        phone.steps.push(
          "Turn on Developer Mode: Settings > Privacy & Security > Developer Mode, switch it on, restart the phone and confirm.",
        );
      }
    }
    phones.push(phone);
  }
  return { ok: true, phones };
}

async function listIphones(io) {
  const dir = mkdtempSync(join(tmpdir(), "jai-install-"));
  try {
    const file = join(dir, "devices.json");
    const r = await run("xcrun", ["devicectl", "list", "devices", "--json-output", file], {
      env: io.env,
      timeout: LIST_TIMEOUT_MS,
    });
    if (r.missing)
      return {
        ok: false,
        reason:
          "xcrun is not here. Install Xcode (it provides devicectl), open it once, then run this again.",
      };
    if (r.code !== 0)
      return {
        ok: false,
        reason: `devicectl could not list devices (is Xcode installed and opened once?):\n${firstLines(r.stderr || r.stdout)}`,
      };
    let json;
    try {
      json = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { ok: false, reason: "devicectl wrote no readable device list." };
    }
    return detectIphones(json);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const IPHONE_FROM_OTHER_HOST = (host) =>
  `An iPhone cannot be installed from ${hostName(host)} by this script. The route that exists is a re-signing tool (iloader, Sideloadly or AltServer):
it takes the project's unsigned iPhone app (.ipa), signs it with your own free Apple Account and installs it, which means it asks for your
Apple ID and password (we never see them) and is third-party software whose terms with Apple have not been checked.
A free Apple Account's app lasts 7 days and has to be signed again. More: docs/mobile-install-spike.md.`;

// ---------- Android (adb) ----------

// Parses `adb devices -l`: only the lines after the header, the serial is the first word, the state the second.
export function parseAdbDevices(text) {
  const out = [];
  let seen = false;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!seen) {
      seen = line.startsWith("List of devices attached");
      continue;
    }
    if (!line || line.startsWith("*")) continue;
    const [serial, state = ""] = line.split(/\s+/);
    const model = /\bmodel:(\S+)/.exec(line)?.[1] ?? "";
    out.push({
      serial,
      state: ["device", "unauthorized", "offline"].includes(state) ? state : "other",
      model,
      line,
    });
  }
  return out;
}

async function findAdb(io) {
  const exe = io.host === "win32" ? "adb.exe" : "adb";
  const sdks = [io.env.ANDROID_HOME, io.env.ANDROID_SDK_ROOT].filter(Boolean);
  const home = io.env.HOME ?? io.env.USERPROFILE ?? homedir();
  if (io.host === "darwin") sdks.push(join(home, "Library/Android/sdk"));
  if (io.host === "linux") sdks.push(join(home, "Android/Sdk"));
  if (io.host === "win32" && io.env.LOCALAPPDATA)
    sdks.push(join(io.env.LOCALAPPDATA, "Android/Sdk"));
  const candidates = [io.env.ADB, ...sdks.map((s) => join(s, "platform-tools", exe)), exe].filter(
    Boolean,
  );
  for (const c of candidates) {
    if (c !== exe && !existsSync(c)) continue;
    const r = await run(c, ["version"], { env: io.env, timeout: LIST_TIMEOUT_MS });
    if (r.code === 0) return c;
  }
  return null;
}

const NO_ADB = `adb (Android platform-tools) was not found. It is not bundled with JAI: download "SDK Platform-Tools" from
${PLATFORM_TOOLS_URL} , unzip it, and run this again with ADB set to the adb inside it (or put that folder on PATH).`;

const noAndroidPhone = (adb, host) =>
  `No Android phone found. On the phone (menus differ by brand): Settings > About phone > tap "Build number" 7 times, then Settings > System >
Developer options > turn on USB debugging. Plug the phone in and tap Allow on its prompt.
Xiaomi, Redmi and Poco: tap "MIUI version" (HyperOS: "OS version") 5 times instead, and also turn on "Install via USB" in Developer options.${host === "win32" ? "\nOn Windows, install the phone maker's USB driver if it still does not show up." : ""}
Wireless instead: in Developer options turn on Wireless debugging > "Pair device with pairing code", then run: ${adb} pair <the address it shows>
(it asks for the code), and run this again.`;

async function listAndroid(io) {
  const adb = await findAdb(io);
  if (!adb) return { ok: false, reason: NO_ADB };
  const r = await run(adb, ["devices", "-l"], { env: io.env, timeout: LIST_TIMEOUT_MS });
  if (r.code !== 0)
    return {
      ok: false,
      reason: `adb could not list devices:\n${firstLines(r.stderr || r.stdout)}`,
    };
  // Output without adb's header is not "no phone": it is output this script does not understand.
  if (!r.stdout.includes("List of devices attached"))
    return {
      ok: false,
      reason: `adb printed something unexpected for "devices -l":\n${firstLines(r.stdout || r.stderr)}`,
    };
  return { ok: true, adb, devices: parseAdbDevices(r.stdout) };
}

function androidSteps(d) {
  if (d.state === "unauthorized")
    return [
      'Unlock the phone and tap Allow on its USB debugging prompt (tick "Always allow" to stop it asking again).',
    ];
  if (d.state === "offline")
    return [
      "adb sees it but cannot talk to it. Unplug and replug the cable (or turn Wireless debugging off and on), then run this again.",
    ];
  if (d.state === "other") return [`adb reports it as: ${d.line}`];
  return [];
}

// ---------- the command ----------

function parseArgs(argv) {
  const args = { artifact: null, device: null, help: false };
  const take = (value) => {
    if (!value || value.startsWith("-")) return false;
    args.device = value;
    return true;
  };
  let rest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!rest && a === "--") rest = true;
    else if (!rest && (a === "--help" || a === "-h")) args.help = true;
    else if (!rest && a === "--device") {
      if (!take(argv[++i])) return { error: "--device needs a phone id" };
    } else if (!rest && a.startsWith("--device=")) {
      if (!take(a.slice("--device=".length))) return { error: "--device needs a phone id" };
    } else if (!rest && a.startsWith("-")) return { error: `unknown option ${a}` };
    else if (args.artifact === null) args.artifact = a;
    else return { error: "only one app can be installed at a time" };
  }
  return args;
}

const matches = (p, id) => id === p.id || id === p.udid;

export async function main(argv, io = {}) {
  const host = io.host ?? process.platform;
  const env = io.env ?? process.env;
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  const ctx = { host, env };
  const args = parseArgs(argv);
  if (args.error) {
    err(`${args.error}\n${USAGE}`);
    return 64;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args.artifact === null) return check(ctx, out);

  const ext = extname(args.artifact).toLowerCase();
  if (ext === ".ipa") {
    err(
      "An .ipa is not installed by this script (not tried yet). Give it the .app folder from an Xcode build, or an .apk.",
    );
    return 64;
  }
  if (ext !== ".app" && ext !== ".apk") {
    err(
      `Do not know what to do with ${args.artifact}: give an .app folder (iPhone) or an .apk (Android).\n${USAGE}`,
    );
    return 64;
  }
  const ios = ext === ".app";
  if (ios && host !== "darwin") {
    out(IPHONE_FROM_OTHER_HOST(host));
    return 2;
  }
  let stat = null;
  try {
    stat = statSync(args.artifact);
  } catch {}
  if (!stat || (ios ? !stat.isDirectory() : !stat.isFile())) {
    err(`${args.artifact} is not ${ios ? "an .app folder" : "a file"}: build the app first.`);
    return 64;
  }
  return ios ? installIphone(ctx, args, out, err) : installAndroid(ctx, args, out, err);
}

function afterInstall(out, name) {
  out(`Installed on ${name}. Open JAI on the phone.`);
  out(
    `Link it to this computer: ${LINK_PLACEHOLDER}  (a placeholder: the real link and its code come with the Mac link, a later step).`,
  );
}

async function installIphone(ctx, args, out, err) {
  const listed = await listIphones(ctx);
  if (!listed.ok) {
    err(listed.reason);
    return 2;
  }
  const ready = listed.phones.filter((p) => p.steps.length === 0);
  let phone;
  if (args.device !== null) {
    phone = listed.phones.find((p) => matches(p, args.device));
    if (!phone) {
      err(`No iPhone with the id ${args.device}. Run this without an app to list them.`);
      return 2;
    }
  } else if (ready.length === 1) phone = ready[0];
  else if (ready.length > 1) {
    err(
      `More than one iPhone is ready (${ready.map((p) => `${p.name}: ${p.udid || p.id}`).join("; ")}). Choose one with --device.`,
    );
    return 2;
  } else {
    err(
      listed.phones.length
        ? "No iPhone is ready yet:"
        : "No iPhone found. Plug it in with a cable, unlock it and tap Trust on the phone.",
    );
    for (const p of listed.phones) err(`  ${p.name}: ${p.steps.join(" ")}`);
    return 2;
  }
  if (phone.steps.length) {
    err(`${phone.name} is not ready: ${phone.steps.join(" ")}`);
    return 2;
  }
  out(`Installing on ${phone.name} (${phone.model}, iOS ${phone.os})...`);
  const r = await run(
    "xcrun",
    ["devicectl", "device", "install", "app", "--device", phone.udid || phone.id, args.artifact],
    { env: ctx.env, timeout: INSTALL_TIMEOUT_MS },
  );
  if (r.code !== 0) {
    err(
      r.timedOut
        ? "devicectl did not finish in 5 minutes."
        : "devicectl could not install the app. Its own message:",
    );
    if (!r.timedOut) err(firstLines(r.stderr || r.stdout, 30));
    return 1;
  }
  afterInstall(out, phone.name);
  return 0;
}

// What adb says on the failures that were recorded on an emulator. Anything else is passed through as adb wrote it.
const ANDROID_FAILURES = {
  INSTALL_FAILED_UPDATE_INCOMPATIBLE:
    "The phone already has JAI signed with a different key, so this build cannot replace it. Remove JAI from the phone first (that deletes its chats on the phone) or install the build signed with the same key.",
  INSTALL_FAILED_VERSION_DOWNGRADE:
    "The phone already has a newer JAI than this build. Install a build with a higher version.",
};

async function installAndroid(ctx, args, out, err) {
  const listed = await listAndroid(ctx);
  if (!listed.ok) {
    err(listed.reason);
    return 2;
  }
  // An emulator is only used when it is named: a phone is what this is for.
  const phones = listed.devices.filter(
    (d) => !d.serial.startsWith("emulator-") || d.serial === args.device,
  );
  let phone;
  if (args.device !== null) {
    phone = phones.find((d) => d.serial === args.device);
    if (!phone) {
      err(`adb does not list ${args.device}. Run this without an app to see what it lists.`);
      return 2;
    }
  } else {
    const ready = phones.filter((d) => d.state === "device");
    if (ready.length > 1) {
      err(
        `More than one Android phone is ready (${ready.map((d) => d.serial).join(", ")}). Choose one with --device.`,
      );
      return 2;
    }
    if (ready.length === 0) {
      if (phones.length === 0) err(noAndroidPhone(listed.adb, ctx.host));
      for (const d of phones) err(`${d.serial}: ${androidSteps(d).join(" ")}`);
      return 2;
    }
    phone = ready[0];
  }
  if (phone.state !== "device") {
    err(`${phone.serial}: ${androidSteps(phone).join(" ")}`);
    return 2;
  }
  const name = phone.model ? `${phone.model} (${phone.serial})` : phone.serial;
  out(`Installing on ${name}...`);
  // No -g: the app asks for each permission when it needs it.
  const r = await run(listed.adb, ["-s", phone.serial, "install", "-r", args.artifact], {
    env: ctx.env,
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (r.code === 0 && /^Success/m.test(r.stdout)) {
    afterInstall(out, name);
    return 0;
  }
  const text = `${r.stdout}\n${r.stderr}`;
  const code = /Failure \[([A-Z_]+)/.exec(text)?.[1];
  err(
    r.timedOut
      ? "adb did not finish in 5 minutes."
      : (ANDROID_FAILURES[code] ?? "The phone refused the install. adb says:"),
  );
  err(firstLines(text.trim(), 12));
  return 1;
}

async function check(ctx, out) {
  let ready = 0;
  out(`iPhone (${hostName(ctx.host)}):`);
  if (ctx.host !== "darwin") {
    for (const line of IPHONE_FROM_OTHER_HOST(ctx.host).split("\n")) out(`  ${line}`);
  } else {
    const ios = await listIphones(ctx);
    if (!ios.ok) for (const line of ios.reason.split("\n")) out(`  ${line}`);
    else if (!ios.phones.length)
      out("  No iPhone found. Plug it in with a cable, unlock it and tap Trust on the phone.");
    for (const p of ios.phones ?? []) {
      if (p.steps.length === 0) {
        ready++;
        out(`  ready: ${p.name} (${p.model}, iOS ${p.os}), id ${p.udid || p.id}`);
      } else out(`  not ready: ${p.name}: ${p.steps.join(" ")}`);
    }
  }
  out("Android:");
  const android = await listAndroid(ctx);
  if (!android.ok) for (const line of android.reason.split("\n")) out(`  ${line}`);
  else {
    const phones = android.devices.filter((d) => !d.serial.startsWith("emulator-"));
    if (!phones.length)
      for (const line of noAndroidPhone(android.adb, ctx.host).split("\n")) out(`  ${line}`);
    for (const d of phones) {
      if (d.state === "device") {
        ready++;
        out(`  ready: ${d.model || "Android phone"}, id ${d.serial}`);
      } else out(`  not ready: ${d.serial}: ${androidSteps(d).join(" ")}`);
    }
  }
  return ready > 0 ? 0 : 2;
}

if (import.meta.main) {
  // `| head` closes the pipe early: that is not an error.
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", (e) => e.code !== "EPIPE" && process.exit(1));
  process.exitCode = await main(process.argv.slice(2));
}
