import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Permissions, For schedules (Permissions.tsx `ScheduleRows`, docs/design/settings-permissions.md): Wake the Mac and Open at
// Login as a person uses them, over fakes of the main process's answers (schedules-host.ts). What is checked is what the rows show and
// the calls made.
const {
  PermissionsSettings,
  WAKE_FAILED,
  WAKE_OFF_FAILED,
  WAKE_OFF_ASK,
  WAKE_STILL_OFF,
  LOGIN_OFF_WARNING,
  LOGIN_FAILED,
  wakeSteps,
  loginSteps,
} = await load("Permissions");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { click, settle, run } = dom;
const doc = dom.document;

const permissions = {
  status: async () => ({
    fullDisk: "off",
    microphone: "not-determined",
    screen: "off",
    accessibility: "off",
    automation: "per-app",
    localNetwork: "per-app",
  }),
  request: async () => "opened",
  revoke: async () => "opened",
  open: async () => "opened",
  reopen: async () => "ok",
};

/** The main process's side: `wake` and `login` are what the next read says; `allow` and `off` what those calls answer. */
function fake({
  wake = { state: "not-registered" },
  login = { state: "on", schedulesOn: true },
} = {}) {
  const f = {
    calls: [],
    wake,
    login,
    allow: null,
    off: null,
    open: { ok: true },
    fail: new Set(),
    ignore: false,
    holds: [],
  };
  const call = (name, value) => {
    f.calls.push(name);
    if (f.fail.has(name)) return Promise.reject(new Error("no"));
    if (name === "wakeStatus" && f.holds.length) {
      const gate = f.holds.shift();
      return gate.promise.then(() => value());
    }
    return Promise.resolve(value());
  };
  f.api = {
    wakeStatus: () => call("wakeStatus", () => f.wake),
    allowWake: () => call("allowWake", () => f.allow ?? f.wake),
    wakeOff: () => call("wakeOff", () => f.off ?? { state: "not-registered" }),
    openLoginItems: () => call("openLoginItems", () => f.open),
    loginItem: () => call("loginItem", () => f.login),
    setLoginItem: (open) => {
      f.calls.push(["setLoginItem", open]);
      if (f.fail.has("setLoginItem")) return Promise.reject(new Error("no"));
      if (!f.ignore) f.login = { state: open ? "on" : "off", schedulesOn: f.login.schedulesOn };
      return Promise.resolve(f.login);
    },
  };
  f.count = (name) => f.calls.filter((c) => c === name).length;
  /** The next wake status read waits for `release()`. */
  f.hold = () => {
    let release;
    const promise = new Promise((resolve) => (release = resolve));
    f.holds.push({ promise });
    return release;
  };
  return f;
}

const WAKE = "Wake the Mac";
const LOGIN = "Open at Login";
const rowOf = (title) => doc.querySelector(`[data-permission="${title}"]`);
const statusOf = (title) =>
  rowOf(title).querySelector('[role="status"] > span:last-child').textContent;
const buttonOf = (title) => rowOf(title).firstElementChild.querySelector("button");
const labelOf = (title) => buttonOf(title)?.textContent.trim() ?? null;
const inRow = (title, text) =>
  [...rowOf(title).querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const stepsOf = (title) => [...rowOf(title).querySelectorAll("ol li")].map((li) => li.textContent);
const alertOf = (title) => rowOf(title).querySelector('[role="alert"]')?.textContent ?? null;
const textOf = (title) => rowOf(title).textContent.replace(/\s+/g, " ");
const comeBack = () => run(() => dom.win.dispatchEvent(new dom.win.Event("focus")));

async function mount(f) {
  const view = await dom.mount(h(PermissionsSettings, { api: permissions, schedules: f?.api }));
  await settle(10);
  return view;
}

test("For schedules shows only when the app has the calls", async () => {
  const none = await mount(undefined);
  assert.ok(!doc.body.textContent.includes("For schedules"));
  assert.equal(rowOf(WAKE), null);
  await none.unmount();
  const f = fake();
  const view = await mount(f);
  assert.ok(doc.body.textContent.includes("For schedules"));
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Off", "Allow…"]);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["On", "Turn Off"]);
  // Read once when the section opens: nothing polls.
  await settle(20);
  assert.equal(f.count("wakeStatus"), 1);
  await view.unmount();
});

test("Allow… waits in Login Items with the steps, and the row is On when the person comes back having approved", async () => {
  const f = fake();
  f.allow = { state: "requires-approval" };
  const view = await mount(f);
  await click(buttonOf(WAKE));
  await settle(5);
  assert.equal(f.count("allowWake"), 1);
  assert.equal(statusOf(WAKE), "Waiting for you in System Settings");
  assert.deepEqual(stepsOf(WAKE), wakeSteps);
  assert.equal(labelOf(WAKE), "Open Again");
  await click(buttonOf(WAKE));
  await settle(5);
  assert.equal(f.count("openLoginItems"), 1);
  f.wake = { state: "enabled", next: new Date(Date.now() + 864e5).toISOString() };
  await comeBack();
  await settle(5);
  assert.match(statusOf(WAKE), /^On · next wake Tomorrow \d\d:\d\d$/);
  assert.equal(labelOf(WAKE), "Turn Off…");
  assert.deepEqual(stepsOf(WAKE), []);
  await view.unmount();
});

test("back from Login Items without approving: Still off, with what to do", async () => {
  const f = fake();
  f.allow = { state: "requires-approval" };
  const view = await mount(f);
  await click(buttonOf(WAKE));
  await settle(5);
  f.wake = { state: "requires-approval" };
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Still off", "Approve…"]);
  assert.ok(textOf(WAKE).includes(WAKE_STILL_OFF));
  await view.unmount();
});

test("an approval macOS still waits for reads Needs your approval; an On helper with no wakes says so", async () => {
  const waiting = await mount(fake({ wake: { state: "requires-approval" } }));
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Needs your approval", "Approve…"]);
  await waiting.unmount();
  const on = await mount(fake({ wake: { state: "enabled" } }));
  assert.equal(statusOf(WAKE), "On · no wakes set");
  await on.unmount();
});

test("Turn Off… asks first; Cancel keeps it, Turn Off removes the helper", async () => {
  const f = fake({ wake: { state: "enabled" } });
  const view = await mount(f);
  await click(buttonOf(WAKE));
  await settle(5);
  assert.ok(textOf(WAKE).includes(WAKE_OFF_ASK));
  assert.equal(buttonOf(WAKE).disabled, true);
  await click(inRow(WAKE, "Cancel"));
  await settle(5);
  assert.ok(!textOf(WAKE).includes(WAKE_OFF_ASK));
  assert.equal(f.count("wakeOff"), 0);
  await click(buttonOf(WAKE));
  await settle(5);
  await click(inRow(WAKE, "Turn Off"));
  await settle(5);
  assert.equal(f.count("wakeOff"), 1);
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Off", "Allow…"]);
  await view.unmount();
});

test("a turn-off or an allow that fails says so under the row", async () => {
  const f = fake({ wake: { state: "enabled" } });
  f.off = { state: "enabled", reason: "The helper refused.", failed: true };
  const view = await mount(f);
  await click(buttonOf(WAKE));
  await settle(5);
  await click(inRow(WAKE, "Turn Off"));
  await settle(5);
  assert.equal(alertOf(WAKE), WAKE_OFF_FAILED);
  assert.equal(statusOf(WAKE), "On · no wakes set");
  await view.unmount();

  const g = fake();
  g.allow = { state: "not-found", reason: "macOS didn't register the wake helper: no." };
  const second = await mount(g);
  await click(buttonOf(WAKE));
  await settle(5);
  assert.equal(alertOf(WAKE), WAKE_FAILED);
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Off", "Allow…"]);
  await second.unmount();
});

test("the preview shows automatic wake as coming soon, with no action", async () => {
  const view = await mount(
    fake({ wake: { state: "unavailable" }, login: { state: "unavailable", schedulesOn: false } }),
  );
  for (const title of [WAKE, LOGIN]) {
    assert.equal(statusOf(title), title === WAKE ? "Coming soon" : "Not in this build");
    assert.equal(buttonOf(title), null);
  }
  await view.unmount();
});

test("Open at Login turns off and on at once; off while a schedule is on warns", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.deepEqual(f.calls.at(-1), ["setLoginItem", false]);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["Off", "Turn On"]);
  assert.ok(textOf(LOGIN).includes(LOGIN_OFF_WARNING));
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.deepEqual(f.calls.at(-1), ["setLoginItem", true]);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["On", "Turn Off"]);
  f.fail.add("setLoginItem");
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.equal(alertOf(LOGIN), LOGIN_FAILED);
  await view.unmount();
});

test("Open at Login removed in Login Items: Turn On… opens Login Items and waits with the steps", async () => {
  const f = fake({ login: { state: "requires-approval", schedulesOn: false } });
  // macOS keeps waiting for the person: the choice is stored, the item stays off until they add it.
  f.ignore = true;
  const view = await mount(f);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["Off in System Settings", "Turn On…"]);
  await click(buttonOf(LOGIN));
  await settle(5);
  // The choice is kept before Login Items opens.
  const order = f.calls.filter((c) => c === "openLoginItems" || c[0] === "setLoginItem");
  assert.deepEqual(order, [["setLoginItem", true], "openLoginItems"]);
  assert.deepEqual(stepsOf(LOGIN), loginSteps);
  f.login = { state: "on", schedulesOn: false };
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["On", "Turn Off"]);
  await view.unmount();
});

test("a change macOS doesn't make says so", async () => {
  const f = fake();
  f.ignore = true;
  const view = await mount(f);
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.equal(alertOf(LOGIN), LOGIN_FAILED);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["On", "Turn Off"]);
  await view.unmount();
});

test("a read begun before a turn-off doesn't put the row back to On", async () => {
  const f = fake({ wake: { state: "enabled" } });
  const view = await mount(f);
  const release = f.hold();
  await comeBack();
  await settle(2);
  await click(buttonOf(WAKE));
  await settle(2);
  await click(inRow(WAKE, "Turn Off"));
  await settle(5);
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Off", "Allow…"]);
  release();
  await settle(5);
  assert.deepEqual([statusOf(WAKE), labelOf(WAKE)], ["Off", "Allow…"]);
  await view.unmount();
});

test("a read begun before Allow… isn't taken as the answer from Login Items", async () => {
  const f = fake();
  f.allow = { state: "requires-approval" };
  const view = await mount(f);
  const release = f.hold();
  await comeBack();
  await settle(2);
  await click(buttonOf(WAKE));
  await settle(5);
  assert.equal(statusOf(WAKE), "Waiting for you in System Settings");
  f.wake = { state: "not-registered" };
  release();
  await settle(5);
  // Still waiting: the person hasn't been to Login Items as far as that read knows.
  assert.equal(statusOf(WAKE), "Waiting for you in System Settings");
  await view.unmount();
});

test("Turn On… that macOS takes at once doesn't open Login Items; one that can't be kept says so", async () => {
  const f = fake({ login: { state: "requires-approval", schedulesOn: false } });
  const view = await mount(f);
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.equal(f.count("openLoginItems"), 0);
  assert.deepEqual([statusOf(LOGIN), labelOf(LOGIN)], ["On", "Turn Off"]);
  await view.unmount();

  const g = fake({ login: { state: "requires-approval", schedulesOn: false } });
  g.fail.add("setLoginItem");
  const second = await mount(g);
  await click(buttonOf(LOGIN));
  await settle(5);
  assert.equal(g.count("openLoginItems"), 0);
  assert.equal(alertOf(LOGIN), LOGIN_FAILED);
  await second.unmount();
});
