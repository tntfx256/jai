import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINK_PLACEHOLDER,
  detectIphones,
  main,
  parseAdbDevices,
} from "../scripts/install-phone.mjs";

// The script runs against fake `xcrun` and `adb` programs put first on PATH. The devicectl JSON is written by hand with invented ids
// and names; its shape (info.outcome, properties.hardware / connection / state / software) is the one `devicectl list devices
// --json-output` wrote on 16 December 2026 (devicectl 699.4). The adb `devices -l` lines for a ready phone and an emulator were seen
// on an emulator; the `unauthorized` and `offline` lines are from adb's documentation, not seen here.

const phoneJson = ({
  id,
  udid,
  name,
  model = "iPhone 16 Pro Max",
  os = "27.3",
  type = "iPhone",
  fidelity = "physical",
  state = "disconnected",
  pairing = "paired",
  dev = "enabled",
}) => ({
  identifier: id,
  properties: {
    hardware: { deviceType: type, fidelity, marketingName: model, osPlatform: "iOS", udid },
    connection: { pairingState: pairing, state, transportType: "wired" },
    state: { name, developerModeStatus: { [dev]: {} } },
    // The real list writes the version as an object, not a string.
    software: { osVersionNumber: { components: [27, 3, 0, 0, 0], stringValue: os } },
  },
});
const document = (...devices) => ({ info: { outcome: "success" }, result: { devices } });

const READY = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000001",
  udid: "UDID-READY",
  name: "Test iPhone",
});
const AWAY = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000002",
  udid: "UDID-AWAY",
  name: "Away iPhone",
  model: "iPhone 12 Pro Max",
  state: "unavailable",
  dev: "disabled",
});
const NO_DEV = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000003",
  udid: "UDID-NODEV",
  name: "Fresh iPhone",
  dev: "disabled",
});
const UNPAIRED = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000004",
  udid: "UDID-UNPAIRED",
  name: "Unpaired iPhone",
  pairing: "unpaired",
});
const SECOND = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000005",
  udid: "UDID-SECOND",
  name: "Second iPhone",
});
const SIMULATOR = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000006",
  udid: "UDID-SIM",
  name: "Sim iPhone",
  fidelity: "simulated",
  state: "disconnected",
});
const IPAD = phoneJson({
  id: "AAAAAAAA-0000-4000-8000-000000000007",
  udid: "UDID-IPAD",
  name: "Test iPad",
  type: "iPad",
});
const WATCH = {
  identifier: "AAAAAAAA-0000-4000-8000-000000000008",
  properties: {
    hardware: { deviceType: "appleWatch", udid: "UDID-WATCH" },
    connection: { state: "disconnected" },
    state: { name: "Watch" },
  },
};

const ADB_NONE = "List of devices attached\n\n";
const ADB_READY =
  "List of devices attached\nR58M1234ABC            device usb:1-1 product:x model:Pixel_9 device:y transport_id:1\n\n";
const ADB_EMULATOR =
  "List of devices attached\nemulator-5554          device product:sdk model:sdk_gphone device:emu64a transport_id:2\n\n";
const ADB_UNAUTH =
  "List of devices attached\nR58M1234ABC            unauthorized usb:1-1 transport_id:3\n\n";
const ADB_OFFLINE =
  "List of devices attached\nR58M1234ABC            offline usb:1-1 transport_id:4\n\n";
const ADB_TWO =
  "List of devices attached\nR58M1234ABC            device usb:1-1 model:Pixel_9 transport_id:1\nS99X9876ZYX            device usb:1-2 model:Galaxy transport_id:5\n\n";

// A sandbox: fake programs, a log of their argv, and the environment to run them with.
function sandbox({
  devices,
  adbDevices = ADB_NONE,
  devicectlExit = 0,
  installExit = 0,
  installStdout = "Success\n",
  installStderr = "",
  xcrun = true,
  adb = ["adb", "adb.exe"],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-install-test-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // PATH holds the fakes and symlinks to the three tools they use, nothing else: the real xcrun and adb must never be reachable
  // (the real xcrun would find a real phone).
  const tools = join(dir, "tools");
  mkdirSync(tools);
  for (const tool of ["sh", "cp", "cat"]) {
    const found = ["/bin", "/usr/bin"].map((d) => join(d, tool)).find((f) => existsSync(f));
    symlinkSync(found, join(tools, tool));
  }
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  writeFileSync(
    join(dir, "devices.json"),
    devices === undefined ? "" : typeof devices === "string" ? devices : JSON.stringify(devices),
  );
  writeFileSync(join(dir, "adb-devices.txt"), adbDevices);
  writeFileSync(join(dir, "install-stdout.txt"), installStdout);
  writeFileSync(join(dir, "install-stderr.txt"), installStderr);
  const program = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nif read -r _x; then echo "STDIN WAS READ" >> "${log}"; fi\n${body}\n`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  if (xcrun) {
    program(
      "xcrun",
      `echo "xcrun $*" >> "${log}"
case "$2 $3" in
  "list devices") out=""; while [ $# -gt 0 ]; do [ "$1" = "--json-output" ] && out="$2"; shift; done
    [ ${devicectlExit} -ne 0 ] && { echo "devicectl: broke" >&2; exit ${devicectlExit}; }
    cp "${join(dir, "devices.json")}" "$out"; echo "$out" >> "${join(dir, "json-paths.txt")}" ;;
  "device install") [ ${installExit} -ne 0 ] && { cat "${join(dir, "install-stderr.txt")}" >&2; exit ${installExit}; }; echo "Installed" ;;
esac`,
    );
  }
  for (const name of [].concat(adb || [])) {
    program(
      name,
      `echo "adb $*" >> "${log}"
case "$1" in
  version) echo "Android Debug Bridge version 1.0.41" ;;
  devices) cat "${join(dir, "adb-devices.txt")}" ;;
  -s) cat "${join(dir, "install-stdout.txt")}"; cat "${join(dir, "install-stderr.txt")}" >&2; exit ${installExit} ;;
esac`,
    );
  }
  return {
    dir,
    env: { PATH: `${bin}:${tools}`, HOME: join(dir, "home") },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function runMain(argv, box, host = "darwin") {
  const out = [];
  const err = [];
  const code = await main(argv, {
    host,
    env: box.env,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function withBox(options, body) {
  const box = sandbox(options);
  try {
    await body(box);
  } finally {
    box.cleanup();
  }
}

const app = (box) => {
  const path = join(box.dir, "JAI.app");
  mkdirSync(path, { recursive: true });
  return path;
};
const apk = (box) => {
  const path = join(box.dir, "jai.apk");
  writeFileSync(path, "not a real apk");
  return path;
};

test("detectIphones keeps real iPhones only and gives each the steps it still needs", () => {
  const found = detectIphones(document(READY, AWAY, NO_DEV, UNPAIRED, SIMULATOR, IPAD, WATCH));
  assert.equal(found.ok, true);
  assert.deepEqual(
    found.phones.map((p) => p.name),
    ["Test iPhone", "Away iPhone", "Fresh iPhone", "Unpaired iPhone"],
  );
  const by = Object.fromEntries(found.phones.map((p) => [p.name, p.steps]));
  assert.deepEqual(by["Test iPhone"], []);
  assert.equal(found.phones[0].os, "27.3");
  assert.equal(
    by["Away iPhone"].length,
    1,
    "an unreachable phone gets only the reachability step, not a stale Developer Mode step",
  );
  assert.match(by["Away iPhone"][0], /not reachable/);
  assert.match(by["Fresh iPhone"].join(" "), /Developer Mode/);
  assert.match(by["Unpaired iPhone"].join(" "), /Trust/);
});

test("detectIphones fails closed on a document it does not understand", () => {
  for (const bad of [
    null,
    {},
    { info: { outcome: "failure" }, result: { devices: [] } },
    { info: { outcome: "success" }, result: {} },
    { info: { outcome: "success" } },
  ]) {
    assert.equal(detectIphones(bad).ok, false);
  }
  // A phone that does not say whether it is reachable is not called ready.
  const odd = {
    identifier: "x",
    properties: {
      hardware: { deviceType: "iPhone", fidelity: "physical", udid: "U" },
      connection: {},
      state: { name: "Odd" },
    },
  };
  assert.notDeepEqual(detectIphones(document(odd)).phones[0].steps, []);
});

test("parseAdbDevices reads only the lines after the header, serial first", () => {
  const text =
    "* daemon not running; starting now at tcp:5037\n* daemon started successfully\nList of devices attached\nR58M1234ABC device usb:1-1 model:Pixel_9 transport_id:1\nadb-XYZ._adb-tls-connect._tcp offline\nemulator-5554 device\nweird no permissions (udev)\n\n";
  assert.deepEqual(
    parseAdbDevices(text).map((d) => [d.serial, d.state, d.model]),
    [
      ["R58M1234ABC", "device", "Pixel_9"],
      ["adb-XYZ._adb-tls-connect._tcp", "offline", ""],
      ["emulator-5554", "device", ""],
      ["weird", "other", ""],
    ],
  );
  assert.deepEqual(parseAdbDevices("nothing useful"), []);
});

test("an iPhone .app installs on the one ready phone, by its UDID, and the temp JSON is removed", async () => {
  await withBox({ devices: document(READY, AWAY, SIMULATOR, IPAD) }, async (box) => {
    const path = app(box);
    const r = await runMain([path], box);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Installing on Test iPhone/);
    assert.match(r.out, /Open JAI on the phone/);
    assert.ok(r.out.includes(LINK_PLACEHOLDER));
    const calls = box.calls();
    assert.equal(calls.filter((c) => c.startsWith("xcrun devicectl device install app")).length, 1);
    assert.ok(
      calls.includes(`xcrun devicectl device install app --device UDID-READY ${path}`),
      calls.join("\n"),
    );
    assert.ok(!calls.some((c) => c.includes("STDIN")), "nothing read from stdin");
    const jsonPath = readFileSync(join(box.dir, "json-paths.txt"), "utf8").trim();
    assert.ok(!existsSync(jsonPath), "the temp JSON is gone");
  });
});

test("two ready iPhones need --device, which takes the UDID or the devicectl id", async () => {
  await withBox({ devices: document(READY, SECOND) }, async (box) => {
    const path = app(box);
    const none = await runMain([path], box);
    assert.equal(none.code, 2);
    assert.match(none.err, /More than one iPhone/);
    assert.ok(!box.calls().some((c) => c.includes("device install")));
    const byUdid = await runMain([path, "--device", "UDID-SECOND"], box);
    assert.equal(byUdid.code, 0, byUdid.err);
    assert.ok(
      box.calls().includes(`xcrun devicectl device install app --device UDID-SECOND ${path}`),
    );
    const byId = await runMain([path, `--device=${SECOND.identifier}`], box);
    assert.equal(byId.code, 0, byId.err);
    const unknown = await runMain([path, "--device", "nope"], box);
    assert.equal(unknown.code, 2);
  });
});

test("an iPhone that is not ready gets its steps and nothing is installed", async () => {
  for (const [phone, pattern] of [
    [AWAY, /not reachable/],
    [NO_DEV, /Developer Mode/],
    [UNPAIRED, /Trust/],
  ]) {
    await withBox({ devices: document(phone) }, async (box) => {
      const r = await runMain([app(box)], box);
      assert.equal(r.code, 2);
      assert.match(r.err, pattern);
      assert.ok(!box.calls().some((c) => c.includes("device install")));
    });
  }
  await withBox({ devices: document(IPAD, SIMULATOR) }, async (box) => {
    const r = await runMain([app(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /No iPhone found/);
  });
});

test("--device naming a phone that is not ready is refused with its steps", async () => {
  await withBox({ devices: document(READY, NO_DEV) }, async (box) => {
    const r = await runMain([app(box), "--device", "UDID-NODEV"], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /Developer Mode/);
    assert.ok(!box.calls().some((c) => c.includes("device install")));
  });
});

test("devicectl failing, an unreadable list and a missing xcrun are errors, never 'no phone'", async () => {
  await withBox({ devices: document(READY), devicectlExit: 3 }, async (box) => {
    const r = await runMain([app(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /could not list devices/);
    assert.match(r.err, /broke/);
  });
  await withBox({ devices: "not json" }, async (box) => {
    const r = await runMain([app(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /no readable device list/);
  });
  await withBox({ devices: { info: { outcome: "failure" } } }, async (box) => {
    const r = await runMain([app(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /did not report a device list/);
  });
  await withBox({ xcrun: false }, async (box) => {
    const r = await runMain([app(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /Install Xcode/);
  });
});

test("a failed devicectl install exits 1 and shows devicectl's own message", async () => {
  await withBox(
    {
      devices: document(READY),
      installExit: 1,
      installStderr: "ERROR: The application could not be verified.\n",
    },
    async (box) => {
      const r = await runMain([app(box)], box);
      assert.equal(r.code, 1);
      assert.match(r.err, /The application could not be verified/);
      assert.ok(!r.out.includes("Open JAI"));
    },
  );
});

test("an iPhone from Windows or Linux is not installed: the re-signing route is named with its caveats, nothing runs", async () => {
  for (const host of ["win32", "linux"]) {
    await withBox({ devices: document(READY) }, async (box) => {
      const r = await runMain([join(box.dir, "JAI.app")], box, host);
      assert.equal(r.code, 2);
      assert.match(r.out, /iloader, Sideloadly or AltServer/);
      assert.match(r.out, /Apple ID and password/);
      assert.match(r.out, /7 days/);
      assert.match(r.out, /not been checked/);
      assert.deepEqual(box.calls(), []);
    });
  }
});

test("an .apk installs on the one ready phone with -r and without -g", async () => {
  await withBox({ adbDevices: ADB_READY }, async (box) => {
    const path = apk(box);
    const r = await runMain([path], box);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Pixel_9/);
    const install = box.calls().filter((c) => c.startsWith("adb -s"));
    assert.deepEqual(install, [`adb -s R58M1234ABC install -r ${path}`]);
    // The whole word: the random folder in the path can hold "-g" too.
    assert.ok(!install[0].split(" ").includes("-g"));
    assert.ok(r.out.includes(LINK_PLACEHOLDER));
  });
});

test("Android works from Windows and Linux hosts too (adb.exe on Windows)", async () => {
  await withBox({ adbDevices: ADB_READY, adb: "adb.exe" }, async (box) => {
    const win = await runMain([apk(box)], box, "win32");
    assert.equal(win.code, 0, win.err);
  });
  await withBox({ adbDevices: ADB_READY }, async (box) => {
    const linux = await runMain([apk(box)], box, "linux");
    assert.equal(linux.code, 0, linux.err);
  });
});

test("adb is found through ADB and ANDROID_HOME before PATH", async () => {
  await withBox({ adbDevices: ADB_READY, adb: "my-adb" }, async (box) => {
    const withAdbVar = await runMain([apk(box)], {
      ...box,
      env: { ...box.env, ADB: join(box.dir, "bin", "my-adb") },
    });
    assert.equal(withAdbVar.code, 0, withAdbVar.err);
  });
  await withBox({ adbDevices: ADB_READY, adb: false }, async (box) => {
    const sdk = join(box.dir, "sdk", "platform-tools");
    mkdirSync(sdk, { recursive: true });
    writeFileSync(
      join(sdk, "adb"),
      `#!/bin/sh\ncase "$1" in version) echo v ;; devices) cat "${join(box.dir, "adb-devices.txt")}" ;; *) echo Success ;; esac\n`,
    );
    chmodSync(join(sdk, "adb"), 0o755);
    const r = await runMain([apk(box)], {
      ...box,
      env: { ...box.env, ANDROID_HOME: join(box.dir, "sdk") },
    });
    assert.equal(r.code, 0, r.err);
  });
});

test("no adb: says where to get it and exits 2", async () => {
  await withBox({ adb: false }, async (box) => {
    const r = await runMain([apk(box)], box, "linux");
    assert.equal(r.code, 2);
    assert.match(r.err, /not bundled/);
    assert.match(r.err, /platform-tools/);
  });
});

test("Android phones that are not ready get their steps; an emulator is ignored unless named", async () => {
  await withBox({ adbDevices: ADB_NONE }, async (box) => {
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /USB debugging/);
    assert.match(r.err, /adb pair/);
    assert.match(r.err, /Install via USB/, "Xiaomi needs a second switch");
    assert.ok(!/USB driver/.test(r.err));
    const win = await runMain([apk(box)], box, "win32");
    assert.match(win.err, /USB driver/);
  });
  await withBox({ adbDevices: ADB_UNAUTH }, async (box) => {
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /Allow/);
  });
  await withBox({ adbDevices: ADB_OFFLINE }, async (box) => {
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /Unplug and replug/);
  });
  await withBox({ adbDevices: ADB_EMULATOR }, async (box) => {
    const ignored = await runMain([apk(box)], box);
    assert.equal(ignored.code, 2);
    assert.ok(!box.calls().some((c) => c.startsWith("adb -s")));
    const named = await runMain([apk(box), "--device", "emulator-5554"], box);
    assert.equal(named.code, 0, named.err);
    assert.ok(box.calls().some((c) => c.startsWith("adb -s emulator-5554 install -r")));
  });
  await withBox({ adbDevices: ADB_TWO }, async (box) => {
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /More than one Android phone/);
    const named = await runMain([apk(box), "--device", "S99X9876ZYX"], box);
    assert.equal(named.code, 0, named.err);
  });
});

test("the two recorded adb failures are put in plain words; any other failure shows adb's own text", async () => {
  const cases = [
    [
      "INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package io.example signatures do not match newer version",
      /different key/,
    ],
    ["INSTALL_FAILED_VERSION_DOWNGRADE", /newer JAI/],
    [
      "INSTALL_FAILED_USER_RESTRICTED: Install canceled by user",
      /The phone refused the install\. adb says:/,
    ],
  ];
  for (const [failure, pattern] of cases) {
    await withBox(
      {
        adbDevices: ADB_READY,
        installExit: 1,
        installStdout: `Performing Streamed Install\nadb: failed to install x.apk: Failure [${failure}]\n`,
      },
      async (box) => {
        const r = await runMain([apk(box)], box);
        assert.equal(r.code, 1);
        assert.match(r.err, pattern);
        assert.match(r.err, /Failure \[INSTALL_FAILED/, "adb's own line is kept");
        assert.ok(!r.out.includes("Open JAI"));
      },
    );
  }
  // Exit 0 without "Success" is not an install.
  await withBox({ adbDevices: ADB_READY, installStdout: "weird\n" }, async (box) => {
    assert.equal((await runMain([apk(box)], box)).code, 1);
  });
});

test("check mode lists the phones and installs nothing: 0 when one is ready, 2 when none is", async () => {
  await withBox({ devices: document(READY, AWAY), adbDevices: ADB_READY }, async (box) => {
    const r = await runMain([], box);
    assert.equal(r.code, 0);
    assert.match(r.out, /ready: Test iPhone/);
    assert.match(r.out, /not ready: Away iPhone: It is not reachable/);
    assert.match(r.out, /ready: Pixel_9/);
    assert.ok(!box.calls().some((c) => c.includes("device install") || c.startsWith("adb -s")));
    const jsonPath = readFileSync(join(box.dir, "json-paths.txt"), "utf8").trim();
    assert.ok(!existsSync(jsonPath), "check mode leaves no temp JSON either");
    assert.ok(!r.out.includes("emulator-"), "an emulator is not listed as a phone");
  });
  await withBox({ devices: document(AWAY), adbDevices: ADB_NONE }, async (box) => {
    const r = await runMain([], box);
    assert.equal(r.code, 2);
    assert.match(r.out, /No Android phone found/);
  });
  await withBox({ devices: document(READY), adbDevices: ADB_NONE }, async (box) => {
    const win = await runMain([], box, "win32");
    assert.equal(win.code, 2, "from Windows an iPhone does not count as ready");
    assert.match(win.out, /iloader/);
    assert.ok(!box.calls().some((c) => c.startsWith("xcrun")));
  });
});

test("usage errors exit 64 and run nothing", async () => {
  await withBox({ devices: document(READY), adbDevices: ADB_READY }, async (box) => {
    for (const argv of [
      ["--nope"],
      ["a.apk", "b.apk"],
      ["--device"],
      ["notes.txt"],
      ["x.ipa"],
      [join(box.dir, "missing.apk")],
      [join(box.dir, "missing.app")],
    ]) {
      const r = await runMain(argv, box);
      assert.equal(r.code, 64, argv.join(" "));
    }
    // A folder named .apk, and a file named .app, are not what they say.
    mkdirSync(join(box.dir, "dir.apk"));
    writeFileSync(join(box.dir, "file.app"), "x");
    assert.equal((await runMain([join(box.dir, "dir.apk")], box)).code, 64);
    assert.equal((await runMain([join(box.dir, "file.app")], box)).code, 64);
    assert.deepEqual(box.calls(), []);
    const help = await runMain(["--help"], box);
    assert.equal(help.code, 0);
    assert.match(help.out, /Usage/);
  });
});

test("--device must have a value that is not an option, in both spellings; -- allows an app named like an option", async () => {
  await withBox({ devices: document(READY), adbDevices: ADB_READY }, async (box) => {
    for (const argv of [
      ["a.apk", "--device="],
      ["a.apk", "--device", ""],
      ["a.apk", "--device", "--x"],
      ["a.apk", "--device"],
    ]) {
      assert.equal((await runMain(argv, box)).code, 64, argv.join(" "));
    }
    assert.deepEqual(box.calls(), []);
    const odd = join(box.dir, "-odd.apk");
    writeFileSync(odd, "x");
    const r = await runMain(["--", odd], box);
    assert.equal(r.code, 0, r.err);
  });
});

test("--device naming an Android phone that is not ready is refused with its steps", async () => {
  await withBox({ adbDevices: ADB_UNAUTH }, async (box) => {
    const r = await runMain([apk(box), "--device", "R58M1234ABC"], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /Allow/);
    assert.ok(!box.calls().some((c) => c.startsWith("adb -s")));
  });
});

test("adb output it does not understand is an error, not 'no phone'; adb failing is one too", async () => {
  await withBox({ adbDevices: "something else entirely\n" }, async (box) => {
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /unexpected/);
    assert.ok(!/USB debugging/.test(r.err));
  });
  await withBox({ adbDevices: ADB_READY }, async (box) => {
    writeFileSync(
      join(box.dir, "bin", "adb"),
      '#!/bin/sh\ncase "$1" in version) echo v ;; *) echo "adb: server broke" >&2; exit 1 ;; esac\n',
    );
    const r = await runMain([apk(box)], box);
    assert.equal(r.code, 2);
    assert.match(r.err, /could not list devices/);
    assert.match(r.err, /server broke/);
  });
});

test("a phone that does not say whether it is reachable is not ready, even when everything else is fine", () => {
  const odd = {
    identifier: "x",
    properties: {
      hardware: { deviceType: "iPhone", fidelity: "physical", udid: "U" },
      connection: { pairingState: "paired" },
      state: { name: "Odd", developerModeStatus: { enabled: {} } },
    },
  };
  assert.match(detectIphones(document(odd)).phones[0].steps.join(" "), /not reachable/);
});
