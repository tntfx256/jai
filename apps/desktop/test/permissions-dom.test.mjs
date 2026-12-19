import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Permissions as a person uses it: the real section (Permissions.tsx) and the real Settings dialog rendered into a DOM, over a
// fake of the main process's answers (`window.jai.permissions`) that keeps every call and can hold an answer back. What is checked is what
// the DOM shows, the calls made and where the keyboard is. macOS is never asked: the module that asks it is tested in permissions.test.mjs.
const { PermissionsSettings, countWork, reopenWarning } = await load("Permissions");
const { createAgentStore } = await load("agentStore");
const { SettingsDialog } = await load("SettingsDialog");
await stopEsbuild();
after(() => dom.close());
// A test that fails before it unmounts must not leave its rows for the next one to find.
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { click, settle, run } = dom;
const doc = dom.document;

/* ---------- A fake of the main process's side ---------- */

const defer = () => {
  const gate = {};
  gate.promise = new Promise((resolve, reject) => {
    gate.resolve = resolve;
    gate.reject = reject;
  });
  return gate;
};
const FIRST = {
  fullDisk: "off",
  microphone: "not-determined",
  screen: "off",
  accessibility: "off",
  automation: "per-app",
  localNetwork: "per-app",
  reminders: "not-determined",
};
/** `holds`: answers the test settles by hand, in the order the calls come; anything else answers at once from `status` and `answer`. */
function fake(initial = {}) {
  const f = {
    calls: [],
    status: { ...FIRST, ...initial },
    answer: { request: "opened", revoke: "opened", open: "opened", reopen: "ok" },
    holds: { status: [], request: [], revoke: [], open: [], reopen: [] },
    rejects: new Set(),
  };
  const call = (name, args, value) => {
    f.calls.push([name, ...args]);
    const hold = f.holds[name].shift();
    if (hold) return hold.promise;
    if (f.rejects.has(name)) return Promise.reject(new Error("secret text"));
    return Promise.resolve(value());
  };
  f.api = {
    status: () => call("status", [], () => ({ ...f.status })),
    request: (id) => call("request", [id], () => f.answer.request),
    revoke: (id) => call("revoke", [id], () => f.answer.revoke),
    open: (id) => call("open", [id], () => f.answer.open),
    reopen: () => call("reopen", [], () => f.answer.reopen),
  };
  f.hold = (name) => {
    const gate = defer();
    f.holds[name].push(gate);
    return gate;
  };
  f.count = (name) => f.calls.filter((c) => c[0] === name).length;
  return f;
}

const FDA = "Full Disk Access";
const MIC = "Microphone";
const SCREEN = "Screen Recording";
const CONTROL = "Device Control and Data Access";
const AUTOMATION = "Automation";
const NETWORK = "Local Network";

const rowOf = (title) => doc.querySelector(`[data-permission="${title}"]`);
const statusOf = (title) =>
  rowOf(title).querySelector('[role="status"] > span:last-child').textContent;
/** The row's own button (the one beside its title), not one of the buttons under it. */
const buttonOf = (title) => rowOf(title).firstElementChild.querySelector("button");
const inRow = (title, text) =>
  [...rowOf(title).querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const labelOf = (title) => buttonOf(title)?.textContent.trim() ?? null;
const textOf = (title) => rowOf(title).textContent.replace(/\s+/g, " ");
const stepsOf = (title) => [...rowOf(title).querySelectorAll("ol li")].map((li) => li.textContent);
const alertOf = (title) => rowOf(title).querySelector('[role="alert"]')?.textContent ?? null;
const comeBack = () => run(() => dom.win.dispatchEvent(new dom.win.Event("focus")));

async function mount(f, props = {}) {
  const view = await dom.mount(h(PermissionsSettings, { api: f.api, ...props }));
  await settle(10);
  return view;
}

/* ---------- Reading the statuses ---------- */

test("the section opens on Checking… with its buttons held, then every row shows what macOS said, from one read", async () => {
  const f = fake();
  const gate = f.hold("status");
  const view = await dom.mount(h(PermissionsSettings, { api: f.api }));
  await settle(5);
  for (const title of [FDA, MIC, SCREEN, NETWORK, CONTROL, AUTOMATION]) {
    assert.equal(statusOf(title), "Checking…", title);
    assert.equal(buttonOf(title).disabled, true, title);
  }
  gate.resolve({ ...FIRST });
  await settle(5);
  assert.equal(f.count("status"), 1);
  const shown = (title) => [statusOf(title), labelOf(title)];
  assert.deepEqual(shown(FDA), ["Off", "Request…"]);
  assert.deepEqual(shown(MIC), ["Not asked", "Request"]);
  assert.deepEqual(shown(SCREEN), ["Off", "Request…"]);
  assert.deepEqual(shown(CONTROL), ["Off", "Request…"]);
  assert.deepEqual(shown(AUTOMATION), ["Set for each app", "Manage…"]);
  assert.deepEqual(shown(NETWORK), ["Set in System Settings", "Manage…"]);
  assert.deepEqual(shown("Reminders"), ["Not asked", "Request"]);
  assert.match(
    doc.body.textContent,
    /macOS gives JAI’s permissions to the commands its agents run\./,
  );
  const headings = [...doc.querySelectorAll("h3")].map((x) => x.textContent);
  assert.deepEqual(headings, [
    FDA,
    MIC,
    SCREEN,
    NETWORK,
    "Reminders",
    "Working with other apps",
    CONTROL,
    AUTOMATION,
  ]);
  assert.match(textOf(FDA), /Lets agents’ commands read Mail, Messages and Safari data\./);
  await view.unmount();
});

test("each status code is drawn as the boards draw it", async () => {
  const table = [
    [FDA, "fullDisk", "on", "On", "Revoke…"],
    [FDA, "fullDisk", "off", "Off", "Request…"],
    [FDA, "fullDisk", "unknown", "Couldn’t check", "Check Again"],
    [MIC, "microphone", "on", "On", "Revoke"],
    [MIC, "microphone", "not-determined", "Not asked", "Request"],
    [MIC, "microphone", "denied", "Denied", "Request…"],
    [MIC, "microphone", "restricted", "Restricted on this Mac", null],
    [MIC, "microphone", "unknown", "Couldn’t check", "Check Again"],
    [SCREEN, "screen", "on", "On", "Revoke…"],
    [SCREEN, "screen", "off", "Off", "Request…"],
    [CONTROL, "accessibility", "on", "On", "Revoke…"],
    [CONTROL, "accessibility", "off", "Off", "Request…"],
    [AUTOMATION, "automation", "per-app", "Set for each app", "Manage…"],
    // What a row cannot say is not believed: Screen Recording has no "denied".
    [SCREEN, "screen", "denied", "Couldn’t check", "Check Again"],
    [FDA, "fullDisk", "something new", "Couldn’t check", "Check Again"],
  ];
  for (const [title, key, code, status, label] of table) {
    const f = fake({ [key]: code });
    const view = await mount(f);
    assert.deepEqual([statusOf(title), labelOf(title)], [status, label], `${key} ${code}`);
    await view.unmount();
  }
});

test("a status that cannot be read says so on four rows and leaves Automation as it is; Check Again reads it again", async () => {
  const f = fake();
  f.rejects.add("status");
  const view = await mount(f);
  for (const title of [FDA, MIC, SCREEN, CONTROL]) {
    assert.deepEqual([statusOf(title), labelOf(title)], ["Couldn’t check", "Check Again"], title);
  }
  assert.deepEqual([statusOf(AUTOMATION), labelOf(AUTOMATION)], ["Set for each app", "Manage…"]);
  f.rejects.delete("status");
  f.status.fullDisk = "on";
  const gate = f.hold("status");
  await click(buttonOf(FDA));
  assert.equal(statusOf(FDA), "Checking…", "the row is checking while it asks");
  assert.equal(buttonOf(FDA).disabled, true);
  gate.resolve({ ...f.status });
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["On", "Revoke…"]);
  assert.equal(doc.activeElement, buttonOf(FDA), "the keyboard is back on the row's button");
  await view.unmount();
});

test("statuses are read when the section opens and when the window comes back, and not otherwise", async () => {
  const f = fake();
  const view = await mount(f);
  await settle(80);
  assert.equal(f.count("status"), 1, "nothing polls");
  f.status.fullDisk = "on";
  await comeBack();
  await settle(5);
  assert.equal(f.count("status"), 2);
  assert.equal(statusOf(FDA), "On");
  await view.unmount();
  await comeBack();
  await settle(5);
  assert.equal(f.count("status"), 2, "a closed section does not listen");
});

test("an answer is used only if no read began after it", async () => {
  const f = fake();
  const view = await mount(f);
  const older = f.hold("status");
  const newer = f.hold("status");
  await comeBack();
  await comeBack();
  newer.resolve({ ...FIRST, fullDisk: "on" });
  await settle(5);
  assert.equal(statusOf(FDA), "On");
  older.resolve({ ...FIRST, fullDisk: "off" });
  await settle(5);
  assert.equal(statusOf(FDA), "On", "the older answer did not overwrite the newer one");
  await view.unmount();
});

test("a status change is read out politely with the row's name, and the row's button is the same one after a read", async () => {
  const f = fake();
  const view = await mount(f);
  const live = rowOf(FDA).querySelector('[role="status"]');
  const button = buttonOf(FDA);
  button.focus();
  assert.equal(live.getAttribute("aria-live"), null, "role=status is polite by itself");
  assert.match(live.textContent, /^Full Disk Access, Off$/);
  assert.equal(live.querySelector(".sr-only").textContent, "Full Disk Access, ");
  f.status.fullDisk = "on";
  await comeBack();
  await settle(5);
  assert.equal(rowOf(FDA).querySelector('[role="status"]'), live, "the same live region");
  assert.match(live.textContent, /^Full Disk Access, On$/);
  assert.equal(buttonOf(FDA), button, "not drawn anew");
  assert.equal(doc.activeElement, button, "the keyboard stayed");
  await view.unmount();
});

/* ---------- Request ---------- */

test("Request… opens System Settings, the row waits with its steps, and coming back on shows On", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(FDA));
  assert.deepEqual(f.calls.at(-1), ["request", "fullDisk"]);
  assert.equal(statusOf(FDA), "Waiting for you in System Settings");
  assert.equal(labelOf(FDA), "Open Again");
  assert.deepEqual(stepsOf(FDA), [
    "Choose Privacy & Security, then Full Disk Access.",
    "Turn on JAI. Not listed? Add it with +. Already on? Remove it with −, then add it.",
    "Come back here.",
  ]);
  assert.equal(doc.activeElement, buttonOf(FDA));
  await click(buttonOf(FDA));
  assert.deepEqual(f.calls.at(-1), ["open", "fullDisk"]);
  f.status.fullDisk = "on";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["On", "Revoke…"]);
  assert.deepEqual(stepsOf(FDA), []);
  await view.unmount();
});

test("coming back with Full Disk Access still off says Still off and asks whether the entry is an older build's", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(FDA));
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["Still off", "Request…"]);
  assert.match(
    textOf(FDA),
    /Already on in System Settings\? The entry may be from an older build\. Remove JAI with −, then add it with \+\./,
  );
  assert.match(textOf(FDA), /Just turned it on\?/);
  assert.ok(inRow(FDA, "Reopen JAI…"));
  // Requesting again goes back to waiting; turning it on and coming back ends it.
  await click(buttonOf(FDA));
  assert.equal(statusOf(FDA), "Waiting for you in System Settings");
  f.status.fullDisk = "on";
  await comeBack();
  await settle(5);
  assert.equal(statusOf(FDA), "On");
  await view.unmount();
});

test("another row that is still off asks only whether it was just turned on", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  assert.deepEqual(stepsOf(SCREEN), [
    "Choose Privacy & Security, then Screen & System Audio Recording.",
    "Turn on JAI. Not in the list? Add it with +.",
    "Come back here.",
  ]);
  await comeBack();
  await settle(5);
  assert.equal(statusOf(SCREEN), "Still off");
  assert.match(textOf(SCREEN), /Turned it on\?/);
  assert.doesNotMatch(textOf(SCREEN), /older build/);
  await view.unmount();
});

test("a read that began before the row waited does not end the wait", async () => {
  const f = fake();
  const view = await mount(f);
  const early = f.hold("status");
  await comeBack();
  await click(buttonOf(SCREEN));
  assert.equal(statusOf(SCREEN), "Waiting for you in System Settings");
  early.resolve({ ...FIRST });
  await settle(5);
  assert.equal(statusOf(SCREEN), "Waiting for you in System Settings", "still waiting");
  await comeBack();
  await settle(5);
  assert.equal(statusOf(SCREEN), "Still off", "a read that began after it does");
  await view.unmount();
});

test("Microphone not asked: macOS is asking, the button is held, then the answer is read and the keyboard comes back", async () => {
  const f = fake({ microphone: "not-determined" });
  const view = await mount(f);
  const asked = f.hold("request");
  buttonOf(MIC).focus();
  await click(buttonOf(MIC));
  assert.deepEqual(f.calls.at(-1), ["request", "microphone"]);
  assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["Waiting for your answer to macOS", "Request"]);
  assert.equal(buttonOf(MIC).disabled, true);
  f.status.microphone = "on";
  asked.resolve("answered");
  await settle(10);
  assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["On", "Revoke"]);
  assert.equal(doc.activeElement, buttonOf(MIC), "the keyboard is on the row's button again");
  await view.unmount();
});

test("Microphone denied before: Request… goes to System Settings, with its three steps", async () => {
  const f = fake({ microphone: "denied" });
  const view = await mount(f);
  await click(buttonOf(MIC));
  assert.deepEqual(stepsOf(MIC), [
    "Choose Privacy & Security, then Microphone.",
    "Turn on JAI.",
    "Come back here.",
  ]);
  assert.equal(labelOf(MIC), "Open Again");
  await view.unmount();
});

test("Device Control and Data Access: the macOS alert, its steps, and On when the window comes back", async () => {
  const f = fake();
  f.answer.request = "alert";
  const view = await mount(f);
  await click(buttonOf(CONTROL));
  assert.deepEqual(f.calls.at(-1), ["request", "accessibility"]);
  assert.deepEqual(stepsOf(CONTROL), [
    "In the macOS alert, choose Open System Settings.",
    "Turn on JAI under Device Control and Data Access.",
    "Come back here.",
  ]);
  f.status.accessibility = "on";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(CONTROL), labelOf(CONTROL)], ["On", "Revoke…"]);
  await view.unmount();
});

test("Automation's Manage… opens its pane, and coming back leaves it per app, with no Still off", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(AUTOMATION));
  assert.deepEqual(f.calls.at(-1), ["request", "automation"]);
  assert.deepEqual(stepsOf(AUTOMATION), [
    "Choose Privacy & Security, then Automation.",
    "Turn apps on or off under JAI.",
    "Come back here.",
  ]);
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(AUTOMATION), labelOf(AUTOMATION)], ["Set for each app", "Manage…"]);
  assert.deepEqual(stepsOf(AUTOMATION), []);
  await view.unmount();
});

test("Local Network's Manage… opens its pane with the steps, and coming back leaves it as it was, with no Still off", async () => {
  const f = fake();
  const view = await mount(f);
  assert.match(textOf(NETWORK), /Lets agents’ commands reach devices on your network/);
  await click(buttonOf(NETWORK));
  assert.deepEqual(f.calls.at(-1), ["request", "localNetwork"]);
  assert.deepEqual(stepsOf(NETWORK), [
    "Choose Privacy & Security, then Local Network.",
    "Turn on JAI. Not listed? Run the command again: macOS asks the first time, and lists JAI then.",
    "Come back here.",
  ]);
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(NETWORK), labelOf(NETWORK)], ["Set in System Settings", "Manage…"]);
  assert.deepEqual(stepsOf(NETWORK), []);
  await view.unmount();
});

test("a request that failed, or was rejected, says how to do it by hand, and the row stays as it was", async () => {
  for (const how of ["failed", "rejected"]) {
    const f = fake();
    if (how === "failed") f.answer.request = "failed";
    else f.rejects.add("request");
    const view = await mount(f);
    await click(buttonOf(FDA));
    assert.equal(
      alertOf(FDA),
      "System Settings didn’t open. Open it yourself, then Privacy & Security, then Full Disk Access.",
      how,
    );
    assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["Off", "Request…"], how);
    assert.doesNotMatch(doc.body.textContent, /secret/);
    f.answer.request = "opened";
    f.rejects.delete("request");
    await click(buttonOf(FDA));
    assert.equal(alertOf(FDA), null, "the next try clears it");
    await view.unmount();
  }
  const f = fake();
  f.answer.request = "failed";
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  assert.match(alertOf(SCREEN), /then Screen & System Audio Recording\.$/);
  await view.unmount();
});

test("an answer to an older request than the latest is ignored", async () => {
  const f = fake();
  const view = await mount(f);
  const first = f.hold("request");
  await click(buttonOf(FDA));
  await click(buttonOf(FDA));
  assert.equal(statusOf(FDA), "Waiting for you in System Settings");
  first.resolve("failed");
  await settle(5);
  assert.equal(alertOf(FDA), null, "the late failure of the first request says nothing");
  assert.equal(statusOf(FDA), "Waiting for you in System Settings");
  await view.unmount();
});

/* ---------- Revoke ---------- */

test("Revoke… on Full Disk Access asks first, with the keyboard on Cancel; Cancel changes nothing and gives the keyboard back", async () => {
  const f = fake({ fullDisk: "on" });
  const view = await mount(f);
  await click(buttonOf(FDA));
  const ask = rowOf(FDA).querySelector('[role="group"]');
  assert.equal(ask.getAttribute("aria-label"), "Revoke Full Disk Access");
  assert.equal(
    ask.querySelector("p").textContent,
    "Agents’ commands lose Mail, Messages and Safari data. Turn JAI off in System Settings.",
  );
  assert.equal(buttonOf(FDA).disabled, true, "the row's own button is held while it asks");
  assert.equal(doc.activeElement.textContent.trim(), "Cancel");
  assert.equal(f.count("revoke"), 0);
  await click(inRow(FDA, "Cancel"));
  assert.equal(rowOf(FDA).querySelector('[role="group"]'), null);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["On", "Revoke…"]);
  assert.equal(doc.activeElement, buttonOf(FDA));
  assert.equal(f.count("revoke"), 0);
  await view.unmount();
});

test("confirming opens System Settings and waits; coming back with it off is done, and with it still on says Still on", async () => {
  const f = fake({ fullDisk: "on" });
  const view = await mount(f);
  await click(buttonOf(FDA));
  await click(inRow(FDA, "Open System Settings"));
  assert.deepEqual(f.calls.at(-1), ["revoke", "fullDisk"]);
  assert.equal(statusOf(FDA), "Waiting for you in System Settings");
  assert.deepEqual(stepsOf(FDA), [
    "Choose Privacy & Security, then Full Disk Access.",
    "Turn off JAI, or remove it with −.",
    "Come back here.",
  ]);
  assert.equal(doc.activeElement, buttonOf(FDA), "the keyboard is on Open Again");
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["Still on", "Revoke…"]);
  assert.match(textOf(FDA), /Turned it off\?/);
  // Turn it off after all, and come back again.
  f.status.fullDisk = "off";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["Off", "Request…"]);
  assert.deepEqual(stepsOf(FDA), []);
  await view.unmount();
});

test("Screen Recording and Device Control and Data Access ask first in their own words", async () => {
  const f = fake({ screen: "on", accessibility: "on" });
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  assert.equal(
    rowOf(SCREEN).querySelector('[role="group"] p').textContent,
    "Agents’ commands stop seeing the screen. Turn JAI off in System Settings.",
  );
  await click(buttonOf(CONTROL));
  assert.equal(
    rowOf(CONTROL).querySelector('[role="group"] p').textContent,
    "Agents’ commands stop controlling other apps. Turn JAI off in System Settings.",
  );
  await view.unmount();
});

test("Revoke on Microphone acts at once: Revoking…, tccutil's answer, and then the status as macOS gives it", async () => {
  const f = fake({ microphone: "on" });
  const view = await mount(f);
  const reset = f.hold("revoke");
  buttonOf(MIC).focus();
  await click(buttonOf(MIC));
  assert.equal(rowOf(MIC).querySelector('[role="group"]'), null, "it does not ask first");
  assert.deepEqual(f.calls.at(-1), ["revoke", "microphone"]);
  assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["Revoking…", "Revoke"]);
  assert.equal(buttonOf(MIC).disabled, true);
  f.status.microphone = "not-determined";
  reset.resolve("reset");
  await settle(10);
  assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["Not asked", "Request"]);
  assert.equal(doc.activeElement, buttonOf(MIC));
  await view.unmount();
});

test("a Microphone that still reads On after a reset says Still on", async () => {
  const f = fake({ microphone: "on" });
  f.answer.revoke = "reset";
  const view = await mount(f);
  await click(buttonOf(MIC));
  await settle(10);
  assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["Still on", "Revoke"]);
  await view.unmount();
});

test("a Microphone revoke that failed, was refused, or was rejected says so, and the row is still On", async () => {
  for (const how of ["failed", "refused", "rejected"]) {
    const f = fake({ microphone: "on" });
    if (how === "rejected") f.rejects.add("revoke");
    else f.answer.revoke = how;
    const view = await mount(f);
    await click(buttonOf(MIC));
    await settle(5);
    assert.equal(alertOf(MIC), "macOS didn’t revoke it. Turn JAI off in System Settings.", how);
    assert.deepEqual([statusOf(MIC), labelOf(MIC)], ["On", "Revoke"], how);
    assert.doesNotMatch(doc.body.textContent, /secret/);
    await view.unmount();
  }
});

/* ---------- Reopen ---------- */

test("Reopen JAI… asks first, naming the work that stops; Cancel goes back to the warning and Reopen JAI reopens", async () => {
  const f = fake();
  const view = await mount(f, { working: () => ({ chats: 0, agents: 2 }) });
  await click(buttonOf(SCREEN));
  await comeBack();
  await settle(5);
  await click(inRow(SCREEN, "Reopen JAI…"));
  const ask = rowOf(SCREEN).querySelector('[role="group"]');
  assert.equal(ask.getAttribute("aria-label"), "Reopen JAI");
  assert.equal(ask.querySelector("p").textContent, "Reopening stops the 2 agents at work.");
  assert.equal(statusOf(SCREEN), "Still off");
  assert.equal(buttonOf(SCREEN).disabled, true);
  assert.equal(doc.activeElement.textContent.trim(), "Cancel");
  assert.equal(f.count("reopen"), 0);
  await click(inRow(SCREEN, "Cancel"));
  assert.ok(inRow(SCREEN, "Reopen JAI…"), "back to the warning");
  assert.equal(f.count("reopen"), 0);
  await click(inRow(SCREEN, "Reopen JAI…"));
  await click(inRow(SCREEN, "Reopen JAI"));
  assert.equal(f.count("reopen"), 1);
  await view.unmount();
});

test("a reopen that is under way cannot be asked for again or cancelled", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  await comeBack();
  await settle(5);
  await click(inRow(SCREEN, "Reopen JAI…"));
  const gate = f.hold("reopen");
  await click(inRow(SCREEN, "Reopen JAI"));
  assert.equal(inRow(SCREEN, "Reopen JAI").disabled, true);
  assert.equal(inRow(SCREEN, "Cancel").disabled, true);
  await click(inRow(SCREEN, "Reopen JAI"));
  assert.equal(f.count("reopen"), 1);
  gate.resolve("failed");
  await settle(5);
  assert.ok(inRow(SCREEN, "Reopen JAI…"), "it failed: back to the warning");
  await view.unmount();
});

test("what failed is no longer said once the status changed by hand, and is while it has not", async () => {
  const f = fake({ microphone: "on" });
  const view = await mount(f);
  f.answer.request = "failed";
  f.answer.revoke = "failed";
  await click(buttonOf(FDA));
  await click(buttonOf(MIC));
  await settle(5);
  assert.ok(alertOf(FDA) && alertOf(MIC));
  await comeBack();
  await settle(5);
  assert.ok(alertOf(FDA) && alertOf(MIC), "nothing changed");
  f.status.fullDisk = "on";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), alertOf(FDA)], ["On", null]);
  assert.ok(alertOf(MIC), "the other row's failure stays");
  f.status.microphone = "denied";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(MIC), alertOf(MIC)], ["Denied", null]);
  await view.unmount();
});

test("a revoke that is asked about is not once it was turned off by hand, and the keyboard goes to the row's button", async () => {
  const f = fake({ fullDisk: "on" });
  const view = await mount(f);
  await click(buttonOf(FDA));
  assert.equal(doc.activeElement.textContent.trim(), "Cancel");
  f.status.fullDisk = "off";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(FDA), labelOf(FDA)], ["Off", "Request…"]);
  assert.equal(rowOf(FDA).querySelector('[role="group"]'), null);
  assert.equal(doc.activeElement, buttonOf(FDA));
  await view.unmount();
});

test("a button that a read takes away gives the keyboard to the row's button", async () => {
  const f = fake();
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  await comeBack();
  await settle(5);
  await run(() => inRow(SCREEN, "Reopen JAI…").focus());
  f.status.screen = "on";
  await comeBack();
  await settle(5);
  assert.deepEqual([statusOf(SCREEN), labelOf(SCREEN)], ["On", "Revoke…"]);
  assert.equal(doc.activeElement, buttonOf(SCREEN));
  await view.unmount();
});

test("the reopen question says nothing about agents when none are at work, and counts chats and agents when they are", async () => {
  assert.equal(reopenWarning({ chats: 0, agents: 0 }), "JAI closes and opens again.");
  assert.equal(reopenWarning({ chats: 1, agents: 0 }), "Reopening stops the 1 chat at work.");
  assert.equal(
    reopenWarning({ chats: 3, agents: 1 }),
    "Reopening stops the 3 chats and 1 agent at work.",
  );
  assert.equal(reopenWarning({ chats: 0, agents: 2 }), "Reopening stops the 2 agents at work.");
  for (const [working, text] of [
    [undefined, "JAI closes and opens again."],
    [() => ({ chats: 0, agents: 0 }), "JAI closes and opens again."],
    [() => ({ chats: 2, agents: 1 }), "Reopening stops the 2 chats and 1 agent at work."],
  ]) {
    const f = fake();
    const view = await mount(f, { working });
    await click(buttonOf(SCREEN));
    await comeBack();
    await settle(5);
    await click(inRow(SCREEN, "Reopen JAI…"));
    assert.equal(rowOf(SCREEN).querySelector('[role="group"] p').textContent, text);
    if (text === "JAI closes and opens again.")
      assert.doesNotMatch(rowOf(SCREEN).querySelector('[role="group"]').textContent, /agent/i);
    await view.unmount();
  }
});

test("a reopen that failed says so and goes back to the warning", async () => {
  const f = fake();
  f.answer.reopen = "failed";
  const view = await mount(f);
  await click(buttonOf(SCREEN));
  await comeBack();
  await settle(5);
  await click(inRow(SCREEN, "Reopen JAI…"));
  await click(inRow(SCREEN, "Reopen JAI"));
  await settle(5);
  assert.equal(alertOf(SCREEN), "JAI didn’t reopen. Quit it and open it again.");
  assert.ok(inRow(SCREEN, "Reopen JAI…"));
  await view.unmount();
});

test("the chats at work are counted from their summaries, and the agents from the lists of agents", () => {
  const list = (id, workState) => ({ id, workState });
  const agents = createAgentStore();
  agents.set("a", [list("g1", "working"), list("g2", "ready")]);
  agents.set("b", [list("g3", "working"), list("g4", "failed")]);
  assert.deepEqual(
    countWork(
      [{ status: "running" }, { status: "idle" }, { status: "error" }, { status: "running" }],
      agents.all(),
    ),
    { chats: 2, agents: 2 },
  );
  agents.forget("b");
  assert.deepEqual(countWork([], agents.all()), { chats: 0, agents: 1 });
});

/* ---------- In the Settings dialog ---------- */

function dialogApi(f) {
  return {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    instructionsStatus: async () => ({
      value: "jai@1",
      defaultTag: "jai@1",
      scope: "global",
      files: [],
      skipped: [],
    }),
    memoryStatus: async () => ({
      value: "learned@4",
      defaultTag: "learned@4",
      available: ["learned@1", "learned@2", "learned@3", "learned@4", "none@1"],
    }),
    permissions: f.api,
  };
}
const navNames = () =>
  [...doc.querySelectorAll(".settings-nav button")].map((b) => b.textContent.trim());

test("Permissions is the last of seven sections, after Prompt (Appearance is first, Accounts second), and opens its own surface", async () => {
  const f = fake();
  const view = await dom.mount(
    h(SettingsDialog, {
      open: true,
      onClose() {},
      api: dialogApi(f),
      preview: true,
      initialSection: "providers",
    }),
  );
  await settle(20);
  assert.deepEqual(navNames(), [
    "Appearance",
    "Accounts",
    "Providers",
    "Automatic",
    "Plugins",
    "Prompt",
    "Permissions",
  ]);
  assert.equal(f.count("status"), 0, "the section is not read until it is opened");
  await click(
    [...doc.querySelectorAll(".settings-nav button")].find(
      (b) => b.textContent.trim() === "Permissions",
    ),
  );
  await settle(10);
  const surface = doc.querySelector(".settings-surface");
  assert.equal(surface.getAttribute("aria-label"), "Permissions");
  assert.equal(
    doc.querySelector(".settings-nav [aria-current=page]").textContent.trim(),
    "Permissions",
  );
  assert.equal(f.count("status"), 1);
  assert.equal(statusOf(FDA), "Off");
  // JAI itself takes pictures of the screen now (docs/design/fullscreen-overlay.md): the row says so.
  assert.ok(doc.body.textContent.includes("Lets JAI and agents’ commands see the screen."));
  await view.unmount();
});

test("Settings opens on Permissions when asked to, and a closed dialog does not read statuses when the window comes back", async () => {
  const f = fake();
  const view = await dom.mount(
    h(SettingsDialog, {
      open: true,
      onClose() {},
      api: dialogApi(f),
      initialSection: "permissions",
      preview: true,
    }),
  );
  await settle(20);
  assert.equal(doc.querySelector(".settings-surface").getAttribute("aria-label"), "Permissions");
  assert.equal(f.count("status"), 1);
  await view.rerender(
    h(SettingsDialog, {
      open: false,
      onClose() {},
      api: dialogApi(f),
      initialSection: "permissions",
      preview: true,
    }),
  );
  await settle(20);
  await comeBack();
  await settle(5);
  assert.equal(f.count("status"), 1);
  await view.unmount();
});

test("inside the dialog the keyboard comes back to the row's button after Check Again and after a Microphone request", async () => {
  const f = fake();
  f.rejects.add("status");
  const view = await dom.mount(
    h(SettingsDialog, {
      open: true,
      onClose() {},
      api: dialogApi(f),
      initialSection: "permissions",
      preview: true,
      working: () => ({ chats: 0, agents: 0 }),
    }),
  );
  await settle(20);
  assert.equal(labelOf(FDA), "Check Again");
  f.rejects.delete("status");
  f.status.microphone = "not-determined";
  buttonOf(FDA).focus();
  await click(buttonOf(FDA));
  await settle(10);
  assert.equal(statusOf(FDA), "Off");
  assert.equal(doc.activeElement, buttonOf(FDA));
  const asked = f.hold("request");
  buttonOf(MIC).focus();
  await click(buttonOf(MIC));
  assert.equal(buttonOf(MIC).disabled, true);
  f.status.microphone = "denied";
  asked.resolve("answered");
  await settle(10);
  assert.equal(statusOf(MIC), "Denied");
  assert.equal(doc.activeElement, buttonOf(MIC));
  await view.unmount();
});
