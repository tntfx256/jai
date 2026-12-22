import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMenuTemplate } from "../src/app-menu.ts";
import {
  RELEASES_ADDRESS,
  checksForUpdates,
  createUpdateCheck,
  newestUpdate,
  parseVersion,
} from "../src/update-check.ts";

const DAY = 24 * 60 * 60_000;
const release = (version, extra = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  assets: [{ name: `JAI-v${version}-mac-arm64.zip` }],
  html_url: "https://evil.example/download",
  body: "Get it at https://evil.example",
  ...extra,
});
const reply = (releases) => () => new Response(JSON.stringify(releases));

/** A check over a temporary profile, with a fake GitHub: no test here reaches the network. */
function setup(t, { version = "0.1.0-preview.1", answer = reply([]), stored, ...options } = {}) {
  const profile = mkdtempSync(join(tmpdir(), "jai-update-check-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const file = join(profile, "update-check.json");
  if (stored !== undefined) writeFileSync(file, stored);
  const seen = { requests: [], announced: [], opened: [], logs: [], changes: 0 };
  const state = { ghost: false, posted: { focused: false }, answer };
  const make = () =>
    createUpdateCheck({
      file,
      version,
      ghost: () => state.ghost,
      announce: (found) => {
        seen.announced.push(found);
        return state.posted;
      },
      changed: () => seen.changes++,
      fetch: async (address, init) => {
        seen.requests.push({ address, init });
        return state.answer(init);
      },
      log: (line) => seen.logs.push(line),
      ...options,
    });
  const menu = (check) => check.menu((address) => seen.opened.push(address));
  const saved = () => JSON.parse(readFileSync(file, "utf8"));
  return { file, seen, state, make, menu, saved };
}
const clock = (t) => t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 22) });

test("versions: three numbers, then stable above preview, then the preview's number", () => {
  const order = ["0.1.0-preview.1", "0.1.0-preview.2", "0.1.0-preview.10", "0.1.0", "0.1.1"];
  for (let index = 0; index + 1 < order.length; index++) {
    const [older, newer] = [order[index], order[index + 1]];
    assert.equal(newestUpdate([release(newer)], older), newer, `${older} < ${newer}`);
    assert.equal(newestUpdate([release(older)], newer), null, `${newer} > ${older}`);
  }
  assert.equal(
    newestUpdate(
      order.toReversed().map((v) => release(v)),
      order[0],
    ),
    "0.1.1",
  );
  assert.equal(newestUpdate([release("0.10.0"), release("0.9.0")], "0.1.0"), "0.10.0");
  assert.equal(newestUpdate([release("0.1.0")], "0.1.0"), null, "the running version is no update");
});

test("a stable version is not offered a preview; a preview is offered both", () => {
  const releases = [release("0.2.0-preview.1")];
  assert.equal(newestUpdate(releases, "0.1.0"), null);
  assert.equal(newestUpdate(releases, "0.1.0-preview.1"), "0.2.0-preview.1");
});

test("a draft, a release without the Mac app and a tag outside the grammar are ignored", () => {
  const ignored = [
    release("9.0.0", { draft: true }),
    release("9.0.0", { draft: undefined }),
    release("9.0.0", { assets: [{ name: "JAI-v8.0.0-mac-arm64.zip" }] }),
    release("9.0.0", { assets: undefined }),
    release("9.0.0", { tag_name: "9.0.0" }),
    ...[
      "09.0.0",
      "9.00.0",
      "9.0.0-preview.01",
      "9.0.0-beta.1",
      "9.0.0-preview.1.2",
      "9.0.0+build",
      "9.0",
      "9.0.0 ",
      "9.0.0\n",
      "1234567.0.0",
      "999999.999999.999999-preview.999",
    ].map((version) => release(version)),
    null,
    "v9.0.0",
    {},
  ];
  assert.equal(newestUpdate(ignored, "0.1.0-preview.1"), null);
  // A tag of 32 characters is the longest read.
  assert.ok(parseVersion("999999.999999.999999-preview.99"));
});

test("only the official packaged app checks", () => {
  const official = {
    cleanSlatePackage: true,
    installed: true,
    name: "jai-desktop",
    hiddenFixture: false,
    version: "0.1.0-preview.1",
  };
  assert.equal(checksForUpdates(official), true);
  for (const other of [
    { cleanSlatePackage: false },
    { installed: false },
    { name: "jai-fork-com.example.jai" },
    { name: "jai-source-0123456789abcdef" },
    { hiddenFixture: true },
    { version: "45.7.0-nightly.1" },
    { version: "v0.1.0" },
  ])
    assert.equal(checksForUpdates({ ...official, ...other }), false, JSON.stringify(other));
});

test("a newer release shows in Help, is announced once, and opens an address built from its version", async (t) => {
  clock(t);
  const { seen, make, menu, saved, file } = setup(t, {
    answer: reply([release("0.1.0-preview.1"), release("0.1.0-preview.2")]),
  });
  const check = make();
  assert.deepEqual([menu(check).enabled, menu(check).available], [true, null]);
  await check.check();

  const [{ address, init }] = seen.requests;
  assert.equal(address, RELEASES_ADDRESS);
  assert.equal(address, "https://api.github.com/repos/tntfx256/jai/releases?per_page=10");
  assert.deepEqual(init.headers, { "User-Agent": "JAI" });
  assert.deepEqual([init.credentials, init.redirect], ["omit", "error"]);

  const updates = menu(check);
  const help = buildMenuTemplate({
    send: () => assert.fail("not a pane command"),
    state: { paneVisible: false, canGoBack: false, canGoForward: false, loading: false },
    help: { show() {}, copyDiagnostics() {}, updates },
  }).find((entry) => entry.role === "help").submenu;
  const item = help.find((entry) => entry.id === "update-available");
  assert.equal(item.label, "Update Available: 0.1.0-preview.2…");
  item.click();
  assert.deepEqual(seen.opened, ["https://github.com/tntfx256/jai/releases/tag/v0.1.0-preview.2"]);

  assert.deepEqual(seen.announced, ["0.1.0-preview.2"]);
  t.mock.timers.tick(DAY);
  await make().check();
  assert.equal(seen.requests.length, 2);
  assert.deepEqual(seen.announced, ["0.1.0-preview.2"], "one notification for one version");
  assert.equal(saved().announced, "0.1.0-preview.2");
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a version found while JAI was in front is announced by a later check", async (t) => {
  clock(t);
  const { seen, state, make, saved } = setup(t, { answer: reply([release("0.2.0")]) });
  const check = make();
  for (const posted of [{ focused: true }, { focused: false, paused: true }]) {
    state.posted = posted;
    await check.check();
    assert.equal(saved().announced, undefined);
    t.mock.timers.tick(DAY);
  }
  state.posted = { focused: false };
  await check.check();
  assert.equal(saved().announced, "0.2.0");
  t.mock.timers.tick(DAY);
  await check.check();
  assert.equal(seen.announced.length, 3);
});

test("one request a day, also across restarts, and the item is there after a restart", async (t) => {
  clock(t);
  const { seen, make, menu } = setup(t, { answer: reply([release("0.2.0")]) });
  await make().check();
  t.mock.timers.tick(DAY - 1);
  const restarted = make();
  await restarted.check();
  assert.equal(seen.requests.length, 1);
  assert.equal(menu(restarted).available, "0.2.0");
  t.mock.timers.tick(1);
  await restarted.check();
  assert.equal(seen.requests.length, 2);
});

test("a saved time ahead of the clock does not hold checks off", async (t) => {
  clock(t);
  const { seen, make } = setup(t, {
    stored: JSON.stringify({ enabled: true, lastAttempt: Date.now() + 30 * DAY }),
  });
  await make().check();
  assert.equal(seen.requests.length, 1);
});

test("after an update the saved version is no longer offered", (t) => {
  const { make, menu } = setup(t, {
    version: "0.2.0",
    stored: JSON.stringify({ enabled: true, available: "0.2.0" }),
  });
  assert.equal(menu(make()).available, null);
});

test("it starts after about a minute, then asks once a day while running; stopping ends it", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: Date.UTC(2026, 11, 22),
  });
  const { seen, make } = setup(t);
  const settle = () => new Promise((done) => setImmediate(done));
  const check = make();
  check.start();
  t.mock.timers.tick(59_000);
  assert.equal(seen.requests.length, 0);
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(seen.requests.length, 1);
  for (let hour = 0; hour < 48; hour++) {
    t.mock.timers.tick(60 * 60_000);
    await settle();
  }
  assert.equal(seen.requests.length, 3);
  check.stop();
  t.mock.timers.tick(2 * DAY);
  await settle();
  assert.equal(seen.requests.length, 3);
});

test("no releases yet, offline, 403, bad JSON, a non-list and an oversized reply show nothing", async (t) => {
  clock(t);
  const offline = () => {
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  };
  for (const [answer, logged] of [
    [reply([]), null],
    [offline, "Update check failed: ENOTFOUND"],
    [() => new Response("rate limited", { status: 403 }), "Update check failed: HTTP 403"],
    [() => new Response("<html>"), "Update check failed: SyntaxError"],
    [reply({ message: "Not Found" }), "Update check failed: the reply is not a list of releases"],
    [
      reply([release("9.0.0", { body: "x".repeat(1024 * 1024) })]),
      "Update check failed: the reply is over 1 MB",
    ],
  ]) {
    const { seen, make, menu } = setup(t, { answer });
    const check = make();
    await check.check();
    await check.check();
    assert.equal(seen.requests.length, 1, "a failure counts as the day's attempt");
    assert.equal(menu(check).available, null);
    assert.deepEqual(seen.announced, []);
    assert.deepEqual(seen.logs, logged ? [logged] : []);
  }
});

test("a failure keeps what an earlier check found", async (t) => {
  clock(t);
  const { state, make, menu } = setup(t, { answer: reply([release("0.2.0")]) });
  const check = make();
  await check.check();
  t.mock.timers.tick(DAY);
  state.answer = () => new Response("", { status: 500 });
  await check.check();
  assert.equal(menu(check).available, "0.2.0");
});

test("a request that takes too long is given up", async (t) => {
  const { seen, make } = setup(t, {
    timeout: 10,
    answer: (init) =>
      new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      ),
  });
  const alive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(alive));
  await make().check();
  assert.deepEqual(seen.logs, ["Update check failed: TimeoutError"]);
});

test("off means no request and no item, and stays off after a restart", async (t) => {
  clock(t);
  const { seen, make, menu } = setup(t, { answer: reply([release("0.2.0")]) });
  const check = make();
  await check.check();
  menu(check).toggle();
  assert.deepEqual([menu(check).enabled, menu(check).available], [false, null]);
  t.mock.timers.tick(2 * DAY);
  await make().check();
  assert.equal(seen.requests.length, 1);
  assert.equal(menu(make()).enabled, false);
});

test("turning it off cancels the check in progress, and its late answer changes nothing", async (t) => {
  let answer;
  const { seen, make, menu, saved } = setup(t, {
    answer: () => new Promise((resolve) => (answer = resolve)),
  });
  const check = make();
  const running = check.check();
  menu(check).toggle();
  assert.equal(seen.requests[0].init.signal.aborted, true);
  answer(new Response(JSON.stringify([release("0.2.0")])));
  await running;
  assert.deepEqual([seen.announced, seen.logs, saved().available], [[], [], undefined]);
});

test("Ghost mode: nothing is asked or counted until it is off", async (t) => {
  const { seen, state, make, saved } = setup(t);
  state.ghost = true;
  const check = make();
  await check.check();
  assert.equal(seen.requests.length, 0);
  assert.throws(saved, /ENOENT/);
  state.ghost = false;
  await check.check();
  assert.equal(seen.requests.length, 1);
});

test("a damaged file means no check until the person turns it on again", async (t) => {
  for (const stored of [
    "{",
    "null",
    "[]",
    '{"enabled":"yes"}',
    '{"enabled":true,"lastAttempt":"today"}',
    '{"enabled":true,"available":"<b>9.0.0</b>"}',
    `{"enabled":true,"pad":"${"x".repeat(5000)}"}`,
  ]) {
    const { seen, make, menu, saved } = setup(t, { stored });
    const check = make();
    await check.check();
    assert.equal(seen.requests.length, 0, stored.slice(0, 60));
    assert.equal(menu(check).enabled, false);
    assert.equal(seen.logs.length, 1);
    menu(check).toggle();
    assert.equal(seen.requests.length, 1);
    assert.equal(saved().enabled, true);
  }
});

test("main.ts makes the check only past the gate, and it asks with Node's fetch, not Electron's", () => {
  const source = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  const main = source("main.ts");
  assert.match(
    main,
    /if \(\s*checksForUpdates\(\{\s*cleanSlatePackage,\s*installed,\s*name: app\.getName\(\),\s*hiddenFixture: hiddenInstalledFixture,\s*version,\s*\}\)\s*\)\s*updateCheck = createUpdateCheck\(/,
  );
  assert.equal(main.match(/createUpdateCheck\(/g).length, 1);
  assert.doesNotMatch(source("update-check.ts"), /from "electron"|net\.fetch/);
});
