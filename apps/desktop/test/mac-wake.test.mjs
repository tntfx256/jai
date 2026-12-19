import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  UNAVAILABLE_REASON,
  WAKE_LIMIT,
  createMacWake,
  plannedWakes,
  wakeClientPath,
} from "../src/mac-wake.ts";

// The wake helper's client as JAI calls it (mac-wake.ts), over a fake runner: what each answer becomes, the path picked inside the app,
// and which wakes are asked for. Nothing here runs the client or touches macOS.

const CLIENT = "/Applications/JAI.app/Contents/MacOS/jai-wake";

function fake(...answers) {
  const calls = [];
  const run = async (file, args, timeoutMs) => {
    calls.push({ file, args, timeoutMs });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, run };
}
const reply = (object, code = 0) => ({ stdout: `${JSON.stringify(object)}\n`, code });

test("without the client, every call says automatic wake is deferred", async () => {
  const runner = fake();
  const wake = createMacWake({ clientPath: null, run: runner.run });
  assert.deepEqual(await wake.status(), { state: "unavailable", reason: UNAVAILABLE_REASON });
  assert.deepEqual(await wake.register(), { state: "unavailable", reason: UNAVAILABLE_REASON });
  assert.deepEqual(await wake.openSettings(), { ok: false, reason: UNAVAILABLE_REASON });
  assert.deepEqual(await wake.setWakes([new Date(Date.now() + 60_000)]), {
    ok: false,
    state: "unavailable",
    reason: UNAVAILABLE_REASON,
  });
  assert.equal(runner.calls.length, 0);
});

test("status and register read the client's state", async () => {
  const runner = fake(
    reply({ status: "enabled" }),
    reply({ status: "requires-approval" }),
    reply({ status: "not-registered" }),
    reply({ status: "something new" }),
  );
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.deepEqual(await wake.status(), { state: "enabled" });
  assert.deepEqual(await wake.register(), { state: "requires-approval" });
  assert.deepEqual(await wake.status(), { state: "not-registered" });
  assert.deepEqual(await wake.status(), {
    state: "not-found",
    reason: "The wake helper gave an answer JAI can't read.",
  });
  assert.deepEqual(
    runner.calls.map((call) => [call.file, ...call.args]),
    [
      [CLIENT, "status"],
      [CLIENT, "register"],
      [CLIENT, "status"],
      [CLIENT, "status"],
    ],
  );
});

test("a failed command keeps the client's sentence and state", async () => {
  const runner = fake(
    reply({ error: "macOS didn't register the wake helper: no.", status: "not-found" }, 1),
    reply({ error: "jai-wake runs only from inside JAI.app.", status: "not-found" }, 1),
    { stdout: "not json\n", code: 0 },
  );
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.deepEqual(await wake.register(), {
    state: "not-found",
    reason: "macOS didn't register the wake helper: no.",
  });
  assert.deepEqual(await wake.status(), {
    state: "not-found",
    reason: "jai-wake runs only from inside JAI.app.",
  });
  assert.deepEqual(await wake.status(), {
    state: "not-found",
    reason: "The wake helper gave an answer JAI can't read.",
  });
});

test("a client that can't run, or doesn't answer in time, becomes a plain sentence", async () => {
  const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  const killed = Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });
  const runner = fake(missing, killed, new Error("odd"));
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.equal(
    (await wake.status()).reason,
    "JAI's wake helper is missing from the app. Reinstall JAI.",
  );
  assert.deepEqual(await wake.setWakes([]), {
    ok: false,
    reason: "The wake helper didn't answer in time.",
  });
  assert.deepEqual(await wake.openSettings(), {
    ok: false,
    reason: "The wake helper couldn't be started.",
  });
});

test("openSettings asks the client to open Login Items", async () => {
  const runner = fake(reply({ ok: true }));
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.deepEqual(await wake.openSettings(), { ok: true });
  assert.deepEqual(runner.calls[0].args, ["settings"]);
});

test("setWakes sends future times once each, soonest first, within a year and at most 64", async () => {
  const now = new Date("2026-12-09T08:00:00.000Z");
  const runner = fake(reply({ scheduled: 3 }));
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run, now: () => now });
  const result = await wake.setWakes([
    new Date("2026-12-10T09:00:00.400Z"),
    new Date("2026-12-09T09:00:00.000Z"),
    new Date("2026-12-10T09:00:00.900Z"), // the same second as the first
    new Date("2026-12-09T07:59:00.000Z"), // past
    new Date("2028-01-01T00:00:00.000Z"), // beyond a year
    new Date("invalid"),
    new Date("2026-12-31T23:30:00.000Z"),
  ]);
  assert.deepEqual(result, { ok: true, scheduled: 3 });
  assert.deepEqual(runner.calls[0].args, [
    "set",
    "2026-12-09T09:00:00Z",
    "2026-12-10T09:00:00Z",
    "2026-12-31T23:30:00Z",
  ]);
});

test("setWakes with nothing cancels every wake, and a refusal keeps the daemon's sentence", async () => {
  const runner = fake(
    reply({ scheduled: 0 }),
    reply(
      {
        error: "The wake helper refused the connection or isn't running (4099).",
        status: "requires-approval",
      },
      1,
    ),
    reply({ scheduled: "many" }),
  );
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.deepEqual(await wake.setWakes([]), { ok: true, scheduled: 0 });
  assert.deepEqual(runner.calls[0].args, ["set"]);
  assert.deepEqual(await wake.setWakes([]), {
    ok: false,
    reason: "The wake helper refused the connection or isn't running (4099).",
    state: "requires-approval",
  });
  assert.deepEqual(await wake.setWakes([]), {
    ok: false,
    reason: "The wake helper gave an answer JAI can't read.",
  });
});

test("plannedWakes keeps the soonest 64", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  const hours = Array.from(
    { length: 100 },
    (_, i) => new Date(now.getTime() + (100 - i) * 3_600_000),
  );
  const planned = plannedWakes(hours, now);
  assert.equal(planned.length, WAKE_LIMIT);
  assert.equal(planned[0].getTime(), now.getTime() + 3_600_000);
  assert.equal(planned.at(-1).getTime(), now.getTime() + WAKE_LIMIT * 3_600_000);
});

test("the client is found beside the app's executable, only in the packaged app on a Mac", () => {
  const execPath = "/Applications/JAI.app/Contents/MacOS/Electron";
  const exists = (file) => file === CLIENT;
  assert.equal(wakeClientPath({ execPath, packaged: true, platform: "darwin", exists }), CLIENT);
  assert.equal(wakeClientPath({ execPath, packaged: false, platform: "darwin", exists }), null);
  assert.equal(wakeClientPath({ execPath, packaged: true, platform: "linux", exists }), null);
  assert.equal(
    wakeClientPath({ execPath, packaged: true, platform: "darwin", exists: () => false }),
    null,
  );
  assert.equal(
    wakeClientPath({
      execPath: "/repo/node_modules/electron/dist/Electron",
      packaged: true,
      platform: "darwin",
      exists: () => true,
    }),
    null,
  );
});

test("the public build excludes wake programs and retains the isolated helper source", () => {
  const source = readFileSync(new URL("../scripts/package-mac.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /copyWakeHelper|Contents\/Library\/LaunchDaemons/);
  assert.match(source, /jai-wake\|jai-wake-helper/);
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /createMacWake\(\{ clientPath: null \}\)/);
  assert.doesNotMatch(main, /wakeClientPath/);
  const build = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    .scripts.build;
  assert.doesNotMatch(build, /node scripts\/build-wake-helper\.mjs/);
  const plist = readFileSync(
    new URL("../wake-helper/io.tntfx.jai.wake.plist", import.meta.url),
    "utf8",
  );
  assert.match(plist, /<string>Contents\/MacOS\/jai-wake-helper<\/string>/);
  assert.match(plist, /<key>io\.tntfx\.jai\.wake<\/key>/);
  assert.match(plist, /<string>io\.tntfx\.jai\.desktop<\/string>/);
  const daemon = readFileSync(new URL("../wake-helper/daemon.swift", import.meta.url), "utf8");
  // The caller check names the client's identifier and the daemon's own team; without a team every connection is refused.
  assert.match(
    daemon,
    /certificate leaf\[subject\.OU\] = \\"\\\(team\)\\" and identifier \\"jai-wake\\"/,
  );
  assert.match(daemon, /Listener\(accepting: team != nil\)/);
});

test("unregister runs the client's unregister and reads its state", async () => {
  const runner = fake(
    reply({ status: "not-registered" }),
    reply({ error: "macOS didn't remove the wake helper: no.", status: "enabled" }, 1),
  );
  const wake = createMacWake({ clientPath: CLIENT, run: runner.run });
  assert.deepEqual(await wake.unregister(), { state: "not-registered" });
  assert.deepEqual(await wake.unregister(), {
    state: "enabled",
    reason: "macOS didn't remove the wake helper: no.",
  });
  assert.deepEqual(
    runner.calls.map((call) => call.args),
    [["unregister"], ["unregister"]],
  );
  assert.deepEqual(await createMacWake({ clientPath: null }).unregister(), {
    state: "unavailable",
    reason: UNAVAILABLE_REASON,
  });
});
