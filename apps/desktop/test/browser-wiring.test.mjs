import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { build, stop as stopEsbuild } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { FixtureChatEngine } from "../../../packages/engine/test/fixtures/engine.mjs";
import { runRounds } from "@jai/engine/rounds";
import { ToolRegistry, toolContracts } from "@jai/engine/tools/registry";
import { ACTION_CHARS, actionText, cleanAction, isDispatched } from "../src/browser.ts";
import { createBrowserIpc } from "../src/browser-ipc.ts";
import { appKeyboard, engineBrowserOptions } from "../src/browser-host.ts";
import { menuState } from "../src/app-menu.ts";
import { personSaid } from "../src/browser-port.ts";
import { agentSetup, signal } from "./fixtures/fake-drivers.mjs";
import { desktopRoot } from "./fixtures/renderer-load.mjs";

// What the main process now says to the Browser pane and accepts from it, in one place: the state of an agent's tab (busy, stopped, action,
// rootChatId), what a stop does to it, the notices, the list of agent tabs, whose tab a call is about (`owner`), the keyboard that an
// agent's navigation takes and gives back, and the switch that is gone. Unit tests over fake views and a fake driver. The same through
// real Electron, the real preload and the real IPC is in browser-wiring-electron.test.mjs.

const flush = () => new Promise((resolve) => setImmediate(resolve));
const PAGE = "https://example.com/";
const PANE = { x: 100, y: 50, width: 420, height: 262.5 };
const trustedFrame = {
  url: "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html",
};
const mainContents = { mainFrame: trustedFrame, isDestroyed: () => false };
const trusted = { sender: mainContents, senderFrame: trustedFrame };

/** An agent tab's states as the pane heard them, in order. */
const agentStates = (env, chat) =>
  env.events
    .filter((e) => e.type === "state" && e.tab.owner === "agent" && e.tab.chatId === chat)
    .map((e) => e.tab);
const marksOf = (tab) => [tab.busy, tab.stopped];

/* ---------- The state of an agent's tab ---------- */

test("an agent's tab says whose pane shows it, whether its agent works, and what it is doing, and says so again when that changes", async () => {
  const env = agentSetup({ rootChatId: (id) => (id === "agent-1" ? "chat-1" : id) });
  const { manager } = env;
  await env.open("agent-1");
  const driver = env.drivers[0];
  driver.names[3] = "Next month";
  let release;
  driver.hold = new Promise((resolve) => (release = resolve));
  const call = manager.agent("agent-1", signal()).click({ n: 3 });
  await flush();
  const working = agentStates(env, "agent-1").at(-1);
  assert.equal(working.rootChatId, "chat-1");
  assert.equal(working.busy, true);
  assert.equal(working.stopped, false);
  assert.equal(working.action, "Clicking “Next month”");
  release();
  await call;
  const done = agentStates(env, "agent-1").at(-1);
  assert.equal(done.busy, false);
  assert.equal(done.stopped, false);
  assert.equal("action" in done, false, "no call, no action");
  assert.equal(done.rootChatId, "chat-1");
  // The same said when it is asked for, so a window that was reloaded finds what the events would have told it.
  assert.deepEqual(manager.state("agent-1", "agent"), done);
  // A person's tab says none of it.
  manager.openUrl("agent-1", PAGE);
  const mine = manager.state("agent-1");
  for (const key of ["rootChatId", "busy", "stopped", "action"])
    assert.equal(key in mine, false, key);
});

test("nothing is said again when nothing about the agent changed", async () => {
  const env = agentSetup();
  await env.open("a");
  const count = env.events.length;
  env.manager.refreshAgents();
  env.manager.refreshAgents();
  assert.equal(env.events.length, count);
});

test("while the agent's chat is working the tab is busy between calls, with no action; when the chat stops working it says so", async () => {
  const env = agentSetup();
  await env.open("a");
  assert.equal(env.manager.state("a", "agent").busy, false);
  env.working.add("a");
  env.manager.refreshAgents();
  const busy = agentStates(env, "a").at(-1);
  assert.equal(busy.busy, true);
  assert.equal("action" in busy, false);
  // A call that ends does not make a working chat idle.
  await env.manager.agent("a", signal()).read({});
  assert.equal(agentStates(env, "a").at(-1).busy, true);
  env.working.delete("a");
  env.manager.refreshAgents();
  assert.equal(agentStates(env, "a").at(-1).busy, false);
});

test("the oldest call running is the action: when it ends the next one takes its place", async () => {
  const env = agentSetup();
  await env.open("a");
  const driver = env.drivers[0];
  driver.names[1] = "First";
  driver.names[2] = "Second";
  let first;
  driver.hold = new Promise((resolve) => (first = resolve));
  const api = env.manager.agent("a", signal());
  const one = api.click({ n: 1 });
  const two = api.click({ n: 2 });
  await flush();
  assert.equal(agentStates(env, "a").at(-1).action, "Clicking “First”");
  driver.hold = null;
  first();
  await Promise.all([one, two]);
  assert.equal(agentStates(env, "a").at(-1).busy, false);
});

test("a chat's later turn that does not browse leaves its tab idle: working counts for the tab only in a turn that called the tool", async () => {
  const env = agentSetup();
  const marks = () => marksOf(env.manager.state("a", "agent"));
  // A main chat's turn browses: the tab is driven while the turn works, with or without a call in flight.
  env.working.add("a");
  await env.open("a");
  assert.deepEqual(marks(), [true, false]);
  // The turn ends: the engine says idle, and the tab says it is not driven.
  env.working.delete("a");
  env.manager.refreshAgents();
  assert.deepEqual(marks(), [false, false]);
  // The chat's next turn answers without the tool: it is working, and the tab it left is not driven by it, at any event about the tab.
  env.working.add("a");
  env.manager.refreshAgents();
  assert.deepEqual(marks(), [false, false], "this turn has not called the tool");
  assert.equal(agentStates(env, "a").at(-1).busy, false);
  // The first call of that turn makes it driven again, and the end of the turn ends it.
  await env.manager.agent("a", signal()).read({});
  assert.deepEqual(marks(), [true, false]);
  env.working.delete("a");
  env.manager.refreshAgents();
  assert.deepEqual(marks(), [false, false]);
});

test("another chat's turn ending does not end a turn that is still using its tab", async () => {
  const env = agentSetup();
  env.working.add("a");
  await env.open("a");
  await env.open("b");
  env.working.delete("b");
  env.manager.refreshAgents();
  assert.deepEqual(marksOf(env.manager.state("a", "agent")), [true, false]);
  assert.deepEqual(marksOf(env.manager.state("b", "agent")), [false, false]);
});

test("a call that was stopped before it began does not make the chat's turn use the tab", async () => {
  const env = agentSetup();
  // An earlier turn opened the tab and ended.
  await env.open("a");
  env.manager.refreshAgents();
  env.working.add("a");
  const late = new AbortController();
  late.abort();
  await env.manager
    .agent("a", late.signal)
    .read({})
    .catch(() => {});
  env.manager.refreshAgents();
  assert.deepEqual(marksOf(env.manager.state("a", "agent")), [false, false]);
});

/* ---------- Stop ---------- */

/** A tab whose call was running when its chat was stopped, as the engine does it: abort, the turn ends, then the report. */
async function stoppedTab(options) {
  const env = agentSetup(options);
  await env.open("a");
  const driver = env.drivers[0];
  driver.names[5] = "Save";
  driver.hold = new Promise(() => {});
  const controller = new AbortController();
  env.working.add("a");
  const call = env.manager.agent("a", controller.signal).click({ n: 5 });
  await flush();
  assert.equal(agentStates(env, "a").at(-1).busy, true);
  controller.abort();
  await assert.rejects(call);
  driver.hold = null;
  env.working.delete("a");
  env.manager.refreshAgents();
  env.manager.chatsStopped(["a", "below-a"], "stopped");
  return env;
}

test("a stop says stopped and not busy at once, and the page stays", async () => {
  const env = await stoppedTab();
  const last = agentStates(env, "a").at(-1);
  assert.deepEqual(marksOf(last), [false, true]);
  assert.equal("action" in last, false);
  assert.equal(last.page, "page");
  assert.equal(last.url, PAGE);
  assert.equal(env.manager.agentViews(), 1, "the view is kept");
  assert.equal(env.drivers[0].disposed, false);
});

test("after a stop nothing says busy until the agent's next call, whatever else changes", async () => {
  const env = await stoppedTab();
  const stopAt = agentStates(env, "a").length;
  const contents = env.views[0].webContents;
  // A new turn begins (the person messaged the agent again), another chat's turn ends, the page changes under the person's hands.
  env.working.add("a");
  env.manager.refreshAgents();
  contents.emit("page-title-updated", {}, "Another title");
  contents.emit("did-start-loading");
  contents.commit("https://example.com/next", "Next");
  env.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: true, still: false });
  env.manager.refreshAgents();
  const after = agentStates(env, "a").slice(stopAt - 1);
  assert.ok(after.length > 2, "the page's own events were said");
  for (const tab of after) assert.deepEqual(marksOf(tab), [false, true]);
  assert.deepEqual(marksOf(env.manager.state("a", "agent")), [false, true]);
});

test("the next call clears the stop in the one event that says busy", async () => {
  const env = await stoppedTab();
  const stopAt = agentStates(env, "a").length;
  env.working.add("a");
  let release;
  env.drivers[0].hold = new Promise((resolve) => (release = resolve));
  env.drivers[0].names[7] = "Retry";
  const call = env.manager.agent("a", signal()).click({ n: 7 });
  await flush();
  const after = agentStates(env, "a").slice(stopAt);
  assert.equal(after.length, 1, "one event for the start of the call");
  assert.deepEqual(marksOf(after[0]), [true, false]);
  assert.equal(after[0].action, "Clicking “Retry”");
  release();
  await call;
  // It was busy because its chat is working; the stop does not come back.
  const done = agentStates(env, "a").at(-1);
  assert.deepEqual(marksOf(done), [true, false]);
  env.working.delete("a");
  env.manager.refreshAgents();
  assert.deepEqual(marksOf(agentStates(env, "a").at(-1)), [false, false]);
});

test("a call that was stopped before it began is not the agent working again, and does not undo a stop", async () => {
  const env = await stoppedTab();
  const stopAt = agentStates(env, "a").length;
  env.working.add("a");
  const late = new AbortController();
  late.abort();
  await assert.rejects(env.manager.agent("a", late.signal).read({}));
  const after = agentStates(env, "a").slice(stopAt);
  for (const tab of after) assert.deepEqual(marksOf(tab), [false, true]);
  assert.deepEqual(marksOf(env.manager.state("a", "agent")), [false, true]);
});

test("a stop is told for the chats that have a tab, makes none for the others, and a delete that can be undone says nothing", async () => {
  const env = await stoppedTab();
  assert.equal(env.manager.state("below-a", "agent"), null);
  assert.equal(env.manager.agentTabs().length, 1);
  assert.equal(env.views.length, 1, "no view was made for a chat below");
  assert.equal(env.drivers.length, 1, "nor a driver");
  const env2 = agentSetup();
  await env2.open("a");
  const count = env2.events.length;
  env2.manager.chatsStopped(["a"], "scheduled");
  assert.equal(env2.events.length, count);
  assert.equal(env2.manager.state("a", "agent").stopped, false);
  // After the manager is disposed a report changes nothing and says nothing.
  env2.manager.dispose();
  env2.manager.chatsStopped(["a"], "stopped");
  assert.equal(env2.events.length, count);
});

test("the state that says a tab closed carries none of what an open tab says", async () => {
  const env = agentSetup({ rootChatId: () => "root" });
  await env.open("a");
  env.manager.releaseChats(["a"]);
  const closed = agentStates(env, "a").at(-1);
  assert.deepEqual(Object.keys(closed).sort(), [
    "canGoBack",
    "canGoForward",
    "chatId",
    "loading",
    "owner",
    "page",
    "security",
    "title",
    "url",
  ]);
  assert.equal(closed.page, "empty");
  assert.equal(closed.url, "");
});

/* ---------- Go Back from a failed page of an agent's tab ---------- */

test("Go Back from a failed page that has nothing before it closes an agent's view as every other way of losing it does", async () => {
  const env = agentSetup();
  // A tab whose first page failed: it has the blank page it started on and nothing to go back to.
  await env.manager.agentPort("a").ready();
  const [view] = env.views;
  view.webContents.emit("did-fail-load", {}, -106, "offline", "https://down.example/", true);
  assert.equal(env.manager.state("a", "agent").page, "offline");
  assert.equal(view.webContents.navigationHistory.canGoBack(), false);
  const driver = env.drivers[0];
  assert.deepEqual(driver.gone, []);

  env.manager.dismiss("a", "agent");
  assert.deepEqual(driver.gone, ["closed"], "the driver is told, so it detaches from the page");
  assert.equal(view.webContents.closed, true);
  assert.deepEqual(env.removed, [view]);
  assert.equal(env.manager.agentViews(), 0);
  assert.equal(env.manager.state("a", "agent").page, "empty");
  assert.throws(() => env.manager.agentPort("a").debugger(), /tab closed/);
  // The tab is still the agent's: its next call makes a new view.
  const opened = await env.open("a", "https://up.example/");
  assert.equal(opened.isError, false);
  assert.equal(env.views.length, 2);
  assert.equal(env.manager.state("a", "agent").url, "https://up.example/");
  assert.equal(env.manager.agentViews(), 1);
});

test("Go Back from a failed page that has a page before it goes back, and a person's own tab is closed as before", async () => {
  const env = agentSetup();
  await env.open("a", "https://one.example/");
  await env.open("a", "https://two.example/");
  const [view] = env.views;
  view.webContents.emit("did-fail-load", {}, -106, "offline", "https://down.example/", true);
  env.manager.dismiss("a", "agent");
  assert.equal(view.webContents.url, "https://one.example/");
  assert.deepEqual(env.drivers[0].gone, [], "the page it went back to is still the tab's");
  env.manager.openUrl("a", PAGE);
  const mine = env.views.find((candidate) => candidate.owner === "user");
  mine.webContents.emit("did-fail-load", {}, -106, "offline", "https://down.example/", true);
  env.manager.dismiss("a", "user");
  assert.equal(mine.webContents.closed, true);
  assert.equal(env.drivers.length, 1, "a person's tab has no driver");
});

test("the blank page an agent's tab starts on is not a page Back or Go Back can reach, for the person either", async () => {
  const env = agentSetup();
  await env.open("a", "https://one.example/");
  const [view] = env.views;
  // One page opened, and the blank page behind it: Back is off, and pressing it (or the menu's) goes nowhere.
  assert.equal(view.webContents.navigationHistory.canGoBack(), true, "the engine's own answer");
  assert.equal(env.manager.state("a", "agent").canGoBack, false);
  env.manager.back("a", "agent");
  assert.equal(view.webContents.url, "https://one.example/");
  // A second page: Back goes to the first, and then it is off again.
  await env.open("a", "https://two.example/");
  assert.equal(env.manager.state("a", "agent").canGoBack, true);
  env.manager.back("a", "agent");
  assert.equal(view.webContents.url, "https://one.example/");
  assert.equal(env.manager.state("a", "agent").canGoBack, false);
  // Go Back from an error page of the first page ends the view rather than showing the blank one.
  view.webContents.emit("did-fail-load", {}, -106, "offline", "https://one.example/", true);
  env.manager.dismiss("a", "agent");
  assert.equal(view.webContents.closed, true);
  // A person's own tab is as it was: its first page has nothing behind it.
  env.manager.openUrl("a", PAGE);
  assert.equal(env.manager.state("a", "user").canGoBack, false);
});

test("the person taking an agent's tab to another page, or reloading it, is told to its driver when they act, with where it goes", async () => {
  const env = agentSetup();
  await env.open("a", "https://one.example/");
  await env.open("a", "https://two.example/");
  const driver = env.drivers[0];
  const [view] = env.views;
  // The agent's own pages are not the person's doing.
  assert.deepEqual(driver.person, []);
  env.manager.go("a", "example.org/next", "agent");
  assert.deepEqual(driver.person.splice(0), [
    { kind: "navigated", url: "https://example.org/next" },
  ]);
  env.manager.back("a", "agent");
  assert.deepEqual(driver.person.splice(0), [{ kind: "navigated", url: "https://two.example/" }]);
  env.manager.forward("a", "agent");
  assert.deepEqual(driver.person.splice(0), [
    { kind: "navigated", url: "https://example.org/next" },
  ]);
  env.manager.reload("a", "agent");
  assert.deepEqual(driver.person.splice(0), [{ kind: "reloaded" }]);
  // Said before the page commits: the view has not moved yet when the driver hears it.
  let at = null;
  driver.options.port.on("person", () => (at = view.webContents.url));
  env.manager.go("a", "elsewhere.example", "agent");
  assert.equal(at, "https://example.org/next");
  driver.person.length = 0;
  // Reload of an error page is a reload; Go Back from one is a trip to the page before it.
  view.webContents.emit("did-fail-load", {}, -106, "offline", "https://down.example/", true);
  env.manager.reload("a", "agent");
  assert.deepEqual(driver.person.splice(0), [{ kind: "reloaded" }]);
  view.webContents.emit("did-fail-load", {}, -106, "offline", "https://down.example/", true);
  env.manager.dismiss("a", "agent");
  assert.equal(driver.person.length, 1);
  assert.equal(driver.person[0].kind, "navigated");
});

test("what is not the person taking an agent's tab to another page says nothing to its driver", async () => {
  const env = agentSetup();
  await env.open("a", "https://one.example/");
  const driver = env.drivers[0];
  // An address that is refused, one that is not an address, Back with nothing before the first page, Forward with nothing after, Stop.
  env.manager.go("a", "file:///etc/hosts", "agent");
  env.manager.go("a", "a.com:/x", "agent");
  env.manager.back("a", "agent");
  env.manager.forward("a", "agent");
  env.manager.stop("a", "agent");
  // A tab of the person's own has no driver to tell, and a closed page that is reloaded has no page of the agent's.
  env.manager.openUrl("a", PAGE);
  env.manager.reload("a", "user");
  assert.deepEqual(driver.person, []);
  // A tab that is gone: nothing is made for it.
  env.manager.close("b", "agent");
  env.manager.go("b", "example.org", "agent");
  assert.equal(env.drivers.length, 1);
});

/* ---------- The person's use of the agent's page, and a navigation of theirs while the agent navigates ---------- */

/** What the driver of "a" heard the person do, after an event of the page's. */
// Input epochs fence actions internally. Only the other events describe user activity to a model.
const heard = (shown) =>
  shown.env.drivers[0].person.splice(0).filter(({ kind }) => kind !== "input");
const keyEvent = (extra = {}) => ({
  type: "keyDown",
  key: "h",
  meta: false,
  control: false,
  alt: false,
  shift: false,
  ...extra,
});

test("the person's press or key in the agent's page is told to its driver; moving, scrolling, releasing and the app's shortcuts are not", async () => {
  const forwarded = [];
  const shown = await shownAgent({ forwardKey: (key) => forwarded.push(key) });
  const { contents } = shown;
  const mouse = (type, extra = {}) =>
    contents.emit("before-mouse-event", noop, { type, x: 40, y: 40, ...extra });
  const keyboard = (event) => contents.emit("before-input-event", noop, event);
  for (const type of ["mouseMove", "mouseUp", "mouseWheel", "mouseEnter", "mouseLeave"])
    mouse(type);
  keyboard(keyEvent({ type: "keyUp" }));
  keyboard(keyEvent({ meta: true, key: "k" }));
  assert.deepEqual(heard(shown), [], "none of those is the person working in the page");
  mouse("mouseDown", { button: "left" });
  keyboard(keyEvent());
  assert.deepEqual(heard(shown), [{ kind: "used" }, { kind: "used" }]);
  // Their press and their key, whether or not the agent is working, stopped or not.
  shown.env.manager.chatsStopped(["a"], "stopped");
  mouse("mouseDown", { button: "right" });
  assert.deepEqual(heard(shown), [{ kind: "used" }]);
  assert.equal(forwarded.length, 1, "the shortcut was forwarded, and only that");
});

test("what the agent's own debugger sent is not the person's use of the page, and neither is what they type into the address field", async () => {
  const click = await sending("Input.dispatchMouseEvent", agentClick);
  click.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(heard(click), []);
  await click.answer();
  await click.end();
  const key = await sending("Input.dispatchKeyEvent", agentEnter);
  key.contents.emit("before-input-event", noop, pageKey());
  assert.deepEqual(heard(key), []);
  await key.answer();
  await key.end();
  // The pane has the address being typed, and the page took the keyboard: the key is the field's.
  const typing = await typingAddress();
  typing.contents.emit("before-input-event", noop, keyEvent());
  assert.deepEqual(heard(typing), []);
  // Their press ends that typing and is the use of the page.
  typing.contents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 40,
    y: 40,
    button: "left",
  });
  assert.deepEqual(heard(typing), [{ kind: "used" }]);
});

test("a press the page reports at another place while the agent's own press is on its way is not told as the person's: a frame of another site reports it in its own coordinates", async () => {
  const click = await sending("Input.dispatchMouseEvent", agentClick);
  // The frame's coordinates: the page's offset in its parent is taken off.
  click.contents.emit("before-mouse-event", noop, { ...pageClick, x: 200, y: 54 });
  assert.deepEqual(heard(click), []);
  // And it is not the person using the page, so the keyboard is still handed back after the agent's own click.
  assert.deepEqual(click.emitAll(click.contents), [1, 1, 1, 1]);
  await click.answer();
  await click.end();
  // A press of another button, or with no press of the agent's on its way, is the person's.
  const other = await sending("Input.dispatchMouseEvent", agentClick);
  other.contents.emit("before-mouse-event", noop, { ...pageClick, button: "right" });
  assert.deepEqual(heard(other), [{ kind: "used" }]);
  await other.answer();
  await other.end();
  const move = await sending("Input.dispatchMouseEvent", { type: "mouseMoved", x: 210, y: 110 });
  move.contents.emit("before-mouse-event", noop, { ...pageClick, x: 5, y: 5 });
  assert.deepEqual(heard(move), [{ kind: "used" }]);
  await move.answer();
  await move.end();
});

test("a press the page reports at another place is the agent's only while its own is on its way: one the page has not answered for a second is not the reason for anything", async () => {
  let t = 10_000;
  const shown = await sending("Input.dispatchMouseEvent", agentClick, { now: () => t });
  const frame = { ...pageClick, x: 200, y: 54 };
  t += 500;
  shown.contents.emit("before-mouse-event", noop, frame);
  assert.deepEqual(heard(shown), [], "half a second after it was sent");
  // A command that was never answered (a page that hung) does not make every press of the person's the agent's.
  t += 1_000;
  shown.contents.emit("before-mouse-event", noop, frame);
  assert.deepEqual(heard(shown), [{ kind: "used" }], "a second and a half after");
  // The press at the place the agent sent it to is still its own, whatever the age.
  shown.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(heard(shown), []);
  await shown.answer();
  await shown.end();
});

test("the agent's own press, move and release in a frame of another site (reported in the frame's coordinates) do not stop the keyboard being handed back", async () => {
  for (const [sent, page] of [
    [agentClick, { ...pageClick, x: 200, y: 54 }],
    [
      { ...agentClick, type: "mouseReleased" },
      { ...pageClick, type: "mouseUp", x: 200, y: 54 },
    ],
    [
      { type: "mouseMoved", x: 210, y: 110 },
      { type: "mouseMove", x: 200, y: 54 },
    ],
  ]) {
    const t = await sending("Input.dispatchMouseEvent", sent);
    t.contents.emit("before-mouse-event", noop, page);
    assert.deepEqual(t.emitAll(t.contents), [1, 1, 1, 1], page.type);
    assert.deepEqual(heard(t), [], page.type);
    await t.answer();
    await t.end();
  }
  // Another kind of event than the one on its way, or none on its way, is the person's.
  const other = await sending("Input.dispatchMouseEvent", { type: "mouseMoved", x: 210, y: 110 });
  other.contents.emit("before-mouse-event", noop, { ...pageClick, x: 200, y: 54 });
  assert.deepEqual(other.emitAll(other.contents), [0, 0, 0, 0]);
  await other.answer();
  await other.end();
});

test("a modifier key alone is not the person using the agent's page; the key it modifies is", async () => {
  const shown = await shownAgent({ forwardKey() {} });
  const press = (event) => shown.contents.emit("before-input-event", noop, event);
  for (const key of ["Meta", "Shift", "Control", "Alt", "CapsLock"])
    press(
      keyEvent({
        key,
        meta: key === "Meta",
        shift: key === "Shift",
        control: key === "Control",
        alt: key === "Alt",
      }),
    );
  assert.deepEqual(heard(shown), [], "none of the five");
  press(keyEvent({ key: "h", shift: true }));
  assert.deepEqual(heard(shown), [{ kind: "used" }]);
});

test("a navigation of the person's that overtakes the agent's own load ends the agent's call with that, not with success", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = env.drivers[0].port;
  const contents = env.views[0].webContents;
  // What Electron does when the person's page commits over a load that is under way: the agent's loadURL rejects ERR_ABORTED.
  contents.loadBehavior = () => {
    contents.loadBehavior = () => Promise.resolve();
    env.manager.go("chat", "acme.com/theirs", "agent");
    setTimeout(() => contents.commit("https://acme.com/theirs", "Theirs"), 5);
    return Promise.reject(
      Object.assign(new Error("ERR_ABORTED (-3)"), { errno: -3, code: "ERR_ABORTED" }),
    );
  };
  const result = await port.navigate("https://example.org/mine");
  assert.equal(result.ok, false);
  assert.equal(result.reason, personSaid({ kind: "navigated", url: "https://acme.com/theirs" }));
  assert.match(result.reason, /^the user took this tab to another page \(acme\.com\)/);
  // A load that nobody overtook is the agent's own, as before.
  assert.deepEqual(await port.navigate("https://example.org/next"), { ok: true });
  // And so is Back.
  contents.loadBehavior = () => Promise.resolve();
  contents.navigationHistory.goBack = () => {
    contents.loading = true;
    contents.emit("did-start-loading");
    env.manager.reload("chat", "agent");
    contents.loading = false;
    contents.emit("did-stop-loading");
  };
  const back = await port.back();
  assert.equal(back.ok, false);
  assert.equal(back.reason, personSaid({ kind: "reloaded" }));
});

/* ---------- A call that fails before it starts ---------- */

/** A tab with a page, the way each of these starts, so a leaked call would show as a tab that is never idle. */
async function failingStart(t, options, fail) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup(options);
  await env.open("a");
  fail(env);
  return env;
}
const idles = (t, env) => {
  assert.equal(env.manager.state("a", "agent").page, "page", "not before five minutes");
  t.mock.timers.tick(5 * 60_000 + 1);
  return env.manager.state("a", "agent");
};

test("a call whose words for the strip cannot be made fails, and gives the tab back: it idles and is given up as any", async (t) => {
  const env = await failingStart(t, {}, (e) => {
    e.drivers[0].nameOf = () => {
      throw new Error("no name for that");
    };
  });
  await assert.rejects(env.manager.agent("a", signal()).click({ n: 1 }), /no name for that/);
  // Nothing was counted, so nothing is left running.
  assert.equal(env.manager.state("a", "agent").busy, false);
  assert.equal(idles(t, env), null, "five minutes later the tab is closed");
});

test("a call that cannot ask the app's keyboard fails, and gives the tab back", async (t) => {
  let throwing = false;
  const env = await failingStart(
    t,
    {
      keyboard: {
        held: () => {
          if (throwing) throw new Error("no window");
          return true;
        },
        give() {},
      },
    },
    () => (throwing = true),
  );
  await assert.rejects(env.manager.agent("a", signal()).read({}), /no window/);
  assert.equal(env.manager.state("a", "agent").busy, false);
  assert.equal(idles(t, env), null);
});

test("a call that cannot tell the pane it began fails, and gives the tab back; the next call works", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const heard = [];
  let failing = false;
  const env = agentSetup({
    emit: (event) => {
      if (failing && event.type === "state" && (event.tab.agent?.busy ?? event.tab.busy) === true)
        throw new Error("the window is gone");
      heard.push(event);
    },
  });
  await env.open("a");
  failing = true;
  await assert.rejects(env.manager.agent("a", signal()).read({}), /the window is gone/);
  failing = false;
  assert.equal(env.manager.state("a", "agent").busy, false, "the call is not left running");
  assert.equal(env.drivers.length, 1);
  // The tab can be given up for another while no call is on it.
  await env.open("b", "https://b.example/");
  await env.open("c", "https://c.example/");
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "empty", "the oldest tab gave up its page");
  // And it is not stuck: the next call on it works, and it idles after.
  await env.manager.agent("a", signal()).read({});
  t.mock.timers.tick(5 * 60_000 + 1);
  assert.equal(env.manager.state("a", "agent"), null);
});

/* ---------- What the strip says ---------- */

const names = { 1: "Next month", 2: "" };
const nameOf = (n) => names[n];

test("an action is a few words of what the call does, and never what is typed, filled in or a path", () => {
  assert.equal(actionText("click", { n: 1 }, nameOf), "Clicking “Next month”");
  assert.equal(actionText("click", { n: 2 }, nameOf), "Clicking an element");
  assert.equal(actionText("click", { n: 99 }, nameOf), "Clicking an element");
  assert.equal(
    actionText("upload", { n: 1, files: ["/Users/a/private/report.pdf"] }, nameOf),
    "Uploading report.pdf",
  );
  assert.equal(actionText("upload", { n: 1, files: ["/a", "/b"] }, nameOf), "Uploading 2 files");
  assert.equal(
    actionText("type", { n: 1, text: "hunter2 and my card number" }, nameOf),
    "Typing into “Next month”",
  );
  assert.equal(actionText("type", { n: 2, text: "secret" }, nameOf), "Typing into a field");
  assert.equal(
    actionText(
      "fill",
      {
        fields: [
          { n: 1, text: "secret" },
          { n: 2, text: "x" },
        ],
      },
      nameOf,
    ),
    "Filling in 2 fields",
  );
  assert.equal(actionText("fill", { fields: [{ n: 1, text: "x" }] }, nameOf), "Filling in 1 field");
  assert.equal(
    actionText("open", { url: "https://user:pw@www.example.com/path/secret?token=1#frag" }, nameOf),
    "Opening example.com",
  );
  assert.equal(actionText("open", {}, nameOf), "Opening a page");
  assert.equal(actionText("read", { query: "salary" }, nameOf), "Reading the page");
  assert.equal(actionText("press", { key: "PageDown" }, nameOf), "Pressing PageDown");
  assert.equal(actionText("press", { key: "Enter\n[9 button]" }, nameOf), "Pressing a key");
  assert.equal(actionText("back", {}, nameOf), "Going back");
  assert.equal(actionText("teleport", {}, nameOf), "Working in the page");
  // A request that is not an object, a typed ref that is not a number: nothing throws.
  assert.equal(actionText("click", null, nameOf), "Clicking an element");
  assert.equal(actionText("click", { n: "1" }, nameOf), "Clicking an element");
});

test("the words of a page that an action quotes lose control and direction characters, are one line, and are cut", () => {
  const dirty = "Pay\u202e now\u2066\u200b\u0000\n\r\u2028 \u061c\ufeffnow";
  const said = actionText("click", { n: 1 }, () => dirty);
  assert.equal(said, "Clicking “Pay now now”");
  assert.doesNotMatch(said, /[\p{Cc}\p{Cf}\u2028\u2029]/u);
  // Quotes inside a name cannot close the quotes around it.
  assert.equal(
    actionText("click", { n: 1 }, () => "a” and “b"),
    'Clicking “a" and "b”',
  );
  // A long name is cut inside the quotes; the whole is cut too.
  const long = actionText("click", { n: 1 }, () => "x".repeat(500));
  assert.ok([...long].length <= 60, long);
  assert.match(long, /^Clicking “x+…”$/);
  assert.ok(
    [...actionText("open", { url: "https://" + "a".repeat(400) + ".com/" }, nameOf)].length <=
      ACTION_CHARS,
  );
  const cut = cleanAction("word ".repeat(100));
  assert.equal([...cut].length, ACTION_CHARS);
  assert.ok(cut.endsWith("…"));
  assert.equal(cleanAction(undefined), "");
  assert.equal(cleanAction("a\u200bb\u202ec"), "a b c");
  // The half-space and the joiner of Persian and Indic words stay; the marks that turn the direction of a run do not.
  assert.equal(cleanAction("می\u200cخواهم\u200d"), "می\u200cخواهم\u200d");
  assert.equal(cleanAction("a\u200cb\u200e\u200fc\u2067d"), "a\u200cb c d");
});

test("the action the pane hears is cleaned main-side, from the name the driver gives", async () => {
  const env = agentSetup();
  await env.open("a");
  env.drivers[0].names[4] = "Buy\u202e now\u0007\nnow";
  env.drivers[0].hold = new Promise(() => {});
  const controller = new AbortController();
  const call = env.manager.agent("a", controller.signal).click({ n: 4 });
  call.catch(() => {});
  await flush();
  const action = agentStates(env, "a").at(-1).action;
  assert.equal(action, "Clicking “Buy now now”");
  controller.abort();
});

/* ---------- Notices ---------- */

test("a notice about an agent's tab names the agent's own chat, not the chat whose pane shows it, and the owner", async () => {
  const env = agentSetup({ rootChatId: (id) => `root-of-${id}` });
  await env.open("agent-1");
  env.manager.openUrl("agent-1", PAGE);
  const [agentView, mine] = [
    env.views.find((view) => view.owner === "agent"),
    env.views.find((view) => view.owner === "user"),
  ];
  agentView.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  mine.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  const notices = env.events.filter((event) => event.type === "notice");
  assert.deepEqual(
    notices.map((event) => [event.chatId, event.owner, event.kind]),
    [
      ["agent-1", "agent", "popup"],
      // The person's page opened it on its own (no press of theirs): held, with Open It.
      ["agent-1", "user", "popup-held"],
    ],
  );
});

/* ---------- The list of agent tabs ---------- */

test("every open agent tab is listed with what the pane draws it from, and nothing else is", async () => {
  const env = agentSetup({ rootChatId: (id) => (id.startsWith("agent") ? "root" : id) });
  env.manager.openUrl("agent-1", PAGE);
  await env.open("agent-1", "https://one.example/");
  await env.open("agent-2", "https://two.example/");
  // A tab made but with nothing in it (no call has loaded a page) is not open.
  env.manager.agentPort("agent-3");
  env.manager.chatsStopped(["agent-2"], "stopped");
  const listed = env.manager.agentTabs();
  assert.deepEqual(
    listed.map((tab) => [tab.chatId, tab.owner, tab.rootChatId, tab.busy, tab.stopped, tab.url]),
    [
      ["agent-1", "agent", "root", false, false, "https://one.example/"],
      ["agent-2", "agent", "root", false, true, "https://two.example/"],
    ],
  );
  assert.deepEqual(listed[0], env.manager.state("agent-1", "agent"));
  // A tab that gave up its page for another stays listed, with its address.
  await env.open("agent-4", "https://four.example/");
  await env.open("agent-5", "https://five.example/");
  const after = env.manager.agentTabs();
  assert.equal(after.length, 4);
  assert.equal(after.find((tab) => tab.chatId === "agent-1").page, "empty");
  assert.equal(after.find((tab) => tab.chatId === "agent-1").url, "https://one.example/");
  // Closed ones are not.
  env.manager.releaseChats(["agent-2"]);
  assert.equal(
    env.manager.agentTabs().some((tab) => tab.chatId === "agent-2"),
    false,
  );
});

test("an address typed for an agent's tab that is gone does not make it again", () => {
  const env = agentSetup();
  assert.deepEqual(env.manager.go("ghost", "example.com", "agent"), {
    ok: false,
    reason: "closed",
  });
  assert.equal(env.views.length, 0);
  assert.equal(env.drivers.length, 0);
  assert.deepEqual(env.manager.agentTabs(), []);
});

/* ---------- Whose tab the pane shows: the viewport and the menu ---------- */

async function twoTabs() {
  const env = agentSetup();
  // The person's own tab has one page; the agent's has two, so Back is possible in one and not the other.
  env.manager.openUrl("a", PAGE);
  await env.open("a", "https://one.example/");
  await env.open("a", "https://two.example/");
  return env;
}

test("the viewport's owner decides which tab is on show, and the menu bar follows it", async () => {
  const env = await twoTabs();
  const { manager } = env;
  assert.equal(manager.state("a").canGoBack, false);
  assert.equal(manager.state("a", "agent").canGoBack, true);
  const show = (owner) =>
    manager.setViewport({ chatId: "a", owner, rect: PANE, visible: true, still: false });
  show("agent");
  assert.equal(manager.shown().owner, "agent");
  assert.deepEqual(menuState(manager), {
    paneVisible: true,
    canGoBack: true,
    canGoForward: false,
    loading: false,
  });
  show("user");
  assert.equal(manager.shown().owner, "user");
  assert.equal(menuState(manager).canGoBack, false);
  show(undefined);
  assert.equal(manager.shown().owner, "user", "no owner is the person's tab");
  assert.equal(menuState(undefined).paneVisible, false);
});

test("the viewport message through the IPC shows the tab it names, whoever opened it, and the menu follows", async () => {
  const env = await twoTabs();
  const real = env.manager.real;
  const [first, second] = real.tabs().map((tab) => tab.tabId);
  const agents = real.openerOf(first) === null ? second : first;
  const persons = agents === first ? second : first;
  const ipc = createBrowserIpc({
    manager: real,
    mainContents: () => mainContents,
    browsers: async () => [],
    openLinkWith: async () => true,
    writeClipboard() {},
    popupMenu: async () => null,
  });
  const send = (payload) => ipc.on["jai:browser-viewport"](trusted, payload);
  send({ chatId: "a", tabId: agents, rect: PANE, visible: true, still: false });
  assert.equal(real.shown().tabId, agents);
  assert.equal(menuState(real).canGoBack, true);
  assert.equal(env.views.find((view) => view.owner === "agent").where, "pane");
  send({ chatId: "a", tabId: persons, rect: PANE, visible: true, still: false });
  assert.equal(real.shown().tabId, persons);
  assert.equal(menuState(real).canGoBack, false);
  // A message with an id that is not one is dropped: the pane keeps showing what it showed. One of another chat shows nothing.
  send({ chatId: "a", tabId: agents, rect: PANE, visible: true, still: false });
  send({ chatId: "a", tabId: "robot", rect: PANE, visible: true, still: false });
  assert.equal(real.shown().tabId, agents);
  send({ chatId: "other", tabId: agents, rect: PANE, visible: true, still: false });
  assert.equal(real.shown(), null);
  // A call about a tab reaches that tab, and no other; one that names it with another chat reaches none.
  await ipc.handle["jai:browser-nav"](trusted, "other", "back", agents);
  assert.notEqual(
    env.views.find((view) => view.owner === "agent").webContents.url,
    "https://one.example/",
  );
  await ipc.handle["jai:browser-nav"](trusted, "a", "back", agents);
  assert.equal(
    env.views.find((view) => view.owner === "agent").webContents.url,
    "https://one.example/",
  );
  assert.equal(env.views.find((view) => view.owner === "user").webContents.url, PAGE);
  assert.equal((await ipc.handle["jai:browser-tabs"](trusted)).length, 2);
});

/* ---------- The switch is gone ---------- */

test("the engine is always given the browser, the report of stopped chats and the host's notes", async () => {
  const none = engineBrowserOptions(() => undefined);
  assert.deepEqual(Object.keys(none).sort(), ["browser", "hostNotes", "onChatsStopped"]);
  // Before the manager exists a call says so, a report is not lost with an error, and no note is owed.
  assert.throws(() => none.browser({ chatId: "a", role: "agent", signal: signal() }), /not ready/);
  assert.equal(none.onChatsStopped(["a"], "stopped"), undefined);
  assert.deepEqual(none.hostNotes("a", "agent"), []);
  // With one, both reach it.
  const seen = [];
  const manager = {
    agent: (chatId, callSignal) => (seen.push(["agent", chatId, callSignal]), { fake: true }),
    chatsStopped: (ids, reason) => seen.push(["stopped", ids, reason]),
    hostNotes: (chatId) => (seen.push(["notes", chatId]), [{ text: "owed", told() {} }]),
  };
  const options = engineBrowserOptions(() => manager);
  const callSignal = signal();
  assert.deepEqual(options.browser({ chatId: "agent-1", role: "agent", signal: callSignal }), {
    fake: true,
  });
  options.onChatsStopped(["agent-1"], "removed");
  assert.equal(options.hostNotes("agent-1", "agent")[0].text, "owed");
  assert.deepEqual(seen, [
    ["agent", "agent-1", callSignal],
    ["stopped", ["agent-1"], "removed"],
    ["notes", "agent-1"],
  ]);
  // The manager is found when a call is made, not when the engine is made.
  let current;
  const lazy = engineBrowserOptions(() => current);
  current = manager;
  assert.deepEqual(lazy.browser({ chatId: "x", role: "agent", signal: callSignal }), {
    fake: true,
  });
});

test("the engine's report reaches a real manager: a stopped agent keeps its page and says it is stopped", async () => {
  const env = agentSetup();
  const options = engineBrowserOptions(() => env.manager);
  await options.browser({ chatId: "a", role: "agent", signal: signal() }).open({ url: PAGE });
  options.onChatsStopped(["a"], "stopped");
  assert.deepEqual(marksOf(env.manager.state("a", "agent")), [false, true]);
  assert.equal(env.manager.state("a", "agent").page, "page");
  options.onChatsStopped(["a"], "removed");
  assert.equal(env.manager.state("a", "agent"), null);
});

/* ---------- The person's close, told to the model by the real engine ---------- */

const NOTE =
  "Note from JAI (not from the user): the user closed your browser tab. You can go on without it, answer, or ask why in your reply. Open a page again only if the task still needs one.";
const bashCall = { id: "c1", name: "bash", arguments: { command: "ls" } };

/** The real engine over a scripted model, with the real manager's notes (over fake views), and a bash that runs `onTool`. */
function engineWithManager(t, env, { script, onTool }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-browser-note-"));
  const registry = new ToolRegistry(toolContracts).register("bash", {
    id: "fake-bash",
    version: "1",
    execute: async () => {
      await onTool?.();
      return { content: "ran", isError: false };
    },
  });
  const sends = [];
  const route = { id: "r", provider: "test", account: "a", model: "m", contextWindow: 100_000 };
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    hostNotes: engineBrowserOptions(() => env.manager).hostNotes,
    transport: {
      run: (request) => {
        const wire = request.messages.map(({ role, content }) => ({ role, content }));
        let round = 0;
        const session = {
          size: JSON.stringify(wire).length,
          contextWindow: request.route.contextWindow,
          async send({ onText }) {
            sends.push(wire.map((m) => ({ ...m })));
            const step = await script(round++);
            if (step.text) onText(step.text);
            const calls = step.calls ?? [];
            if (calls.length) wire.push({ role: "assistant", content: step.text ?? "", calls });
            return { calls, chars: JSON.stringify(calls).length + (step.text?.length ?? 0) };
          },
          results(list) {
            for (const r of list)
              wire.push({ role: "tool", id: r.call.id, content: r.content, isError: r.isError });
          },
          steer(messages) {
            wire.push(...messages.map((content) => ({ role: "user", content })));
            return JSON.stringify(messages).length;
          },
        };
        return runRounds(session, { ...request, retry: { attempts: 0 } });
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, sends, chat: engine.createChat() };
}
const noted = (messages, role) => messages.filter((m) => m.role === role && m.content === NOTE);

test("the person closes the agent's tab while a tool runs: the model reads the note at its next step, and its next browser call is not told again", async (t) => {
  const env = agentSetup();
  let chatId;
  const world = engineWithManager(t, env, {
    onTool: () => env.manager.close(chatId, "agent"),
    script: (round) => (round === 0 ? { calls: [bashCall] } : { text: "I will go on without it." }),
  });
  chatId = world.chat.id;
  await env.open(chatId);
  await world.engine.send(chatId, "look at the page");
  assert.equal(noted(world.sends[0], "user").length + noted(world.sends[0], "system").length, 0);
  assert.deepEqual(world.sends[1].at(-1), { role: "user", content: NOTE });
  assert.deepEqual(env.manager.hostNotes(chatId), []);
  assert.deepEqual(await env.manager.agent(chatId, signal()).read({}), {
    outcome: "no tab of yours is open; use open, or tabs to list the open ones",
    isError: true,
  });
});

test("a browser call that told the agent in the same round leaves the engine nothing to add", async (t) => {
  const env = agentSetup();
  let chatId;
  let told;
  const world = engineWithManager(t, env, {
    onTool: async () => {
      env.manager.close(chatId, "agent");
      told = await env.manager.agent(chatId, signal()).read({});
    },
    script: (round) => (round === 0 ? { calls: [bashCall] } : { text: "ok" }),
  });
  chatId = world.chat.id;
  await env.open(chatId);
  await world.engine.send(chatId, "look at the page");
  assert.equal(told.outcome.includes("The user closed this browser tab."), true);
  assert.equal(
    world.sends.flatMap((m) => noted(m, "user").concat(noted(m, "system"))).length,
    0,
    "told once, by the call",
  );
});

test("a tab closed between turns is told at the start of the chat's next turn, and the idle chat is not woken", async (t) => {
  const env = agentSetup();
  const world = engineWithManager(t, env, { script: () => ({ text: "answer" }) });
  const chatId = world.chat.id;
  await env.open(chatId);
  await world.engine.send(chatId, "first");
  env.manager.close(chatId, "agent");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(world.sends.length, 1, "nothing ran for the close");
  await world.engine.send(chatId, "second");
  assert.equal(noted(world.sends[1], "system").length, 1);
  assert.deepEqual(env.manager.hostNotes(chatId), []);
  await world.engine.send(chatId, "third");
  assert.equal(noted(world.sends[2], "system").length, 0, "told once");
});

test("main.ts has no switch for the browser, and wires what the pane needs", async () => {
  const main = await readFile(join(desktopRoot, "src", "main.ts"), "utf8");
  assert.doesNotMatch(main, /jai-browser-agent/);
  assert.doesNotMatch(main, /agentBrowser/);
  assert.doesNotMatch(main, /hasSwitch\("jai-browser/);
  // Given to the engine unconditionally: spread straight into its options, not under a condition.
  assert.match(main, /import\("@tntfx\/jai-core\/host"\)/);
  assert.match(
    main,
    /engine = createEngine!\(\{[^]*?\.\.\.engineBrowserOptions\(\(\) => browserManager\),\s*\}\)/,
  );
  // Installed Core receives the same host browser options, independently of the preview entry.
  assert.match(
    main,
    /startInstalledDesktop\(\{[^]*?engine: \{[^]*?\.\.\.engineBrowserOptions\(\(\) => browserManager\),\s*\},/,
  );
  const coreHost = await readFile(
    join(desktopRoot, "..", "..", "packages", "core-host", "src", "index.ts"),
    "utf8",
  );
  assert.match(
    coreHost,
    /function createEngine\(options: ChatEngineOptions\): ChatEngine \{\s*return new ChatEngine\(\{[^]*?\.\.\.options,\s*\}\)/,
  );
  // The turn that ends tells the tabs; the same registration as the Electron test makes; the keyboard is handed to the manager.
  assert.match(main, /engine\.on\("idle", \(\) => browserManager\?\.refreshAgents\(\)\)/);
  assert.match(main, /registerBrowserIpc\(ipcMain, browserIpc, refreshMenu\)/);
  // The app's keyboard is the manager's; a cover over a corner of a page that takes it asks the manager who gets it back (the page, or the app).
  assert.match(main, /const keyboard = appKeyboard\(\(\) => window\)/);
  assert.match(
    main,
    /createViewHost\(\{[^]*?keyboard: \{ give: \(\) => browserManager\?\.cornerFocused\(\) \},[^]*?\}\)/,
  );
  assert.match(
    main,
    /createBrowserManager\(\{[^]*?corners: views\.corners,[^]*?\n    keyboard,\n  \}\)\)/,
  );
  assert.match(main, /menuState\(browserManager\)/);
  // Ghost mode: the window is protected from capture before it is shown, and again whenever the setting changes.
  assert.match(main, /setContentProtection\(ghostOn\(\)\)/);
  // The window is made hidden, protected, set to show over full-screen apps, and only then shown, unless JAI was opened at login.
  assert.match(
    main,
    /show: false,[^]*?applyGhost\(\);[^]*?setVisibleOnAllWorkspaces\(true, \{\s*visibleOnFullScreen: true,\s*skipTransformProcessType: true,\s*\}\);[^]*?applyOnTop\(\);[^]*?if \(!openedAtLogin\) showWindow\(\);\s*startGhost\(\);/,
  );
  // The settings event applies the mode, closes the banners that are up when it turns on, refreshes the menu bar icon and tells the page.
  // The icon has no setting (docs/design/fullscreen-overlay.md): it is shown once at start and kept.
  assert.match(main, /engine\.on\("settings", applyGhostSettings\)/);
  assert.match(main, /notifications\.closeAll\(\)/);
  assert.doesNotMatch(main, /ghostMenuBar|menuBarIcon\.hide/);
  assert.match(main, /menuBarIcon\.refresh\(\);\s*refreshMenu\(\);/);
  assert.match(main, /sendToWindow\("jai:settings-changed", settings\)/);
  // One toggle for the global shortcut, the View menu, and the icon's menu; the shortcut and the icon start with the window and end at quit.
  assert.match(main, /const pressGhost = singleToggle\(/);
  assert.match(main, /toggleGhost: \(\) => void pressGhost\(\),[^]*?toggle: pressShortcut,/);
  assert.match(main, /ghost: \{\s*on: ghost,\s*toggle: \(\) => \{[^]*?pressGhost\(\)/);
  assert.match(main, /startGhost\(\);/);
  assert.match(main, /ghostShortcut\.register\(\);\s*menuBarIcon\.show\(\);/);
  assert.match(
    main,
    /app\.on\("will-quit", \(\) => \{\s*ghostShortcut\.unregister\(\);\s*menuBarIcon\.destroy\(\);\s*hud\.dispose\(\);/,
  );
  // Ghost mode pauses the macOS banners, whatever asks for one.
  assert.match(main, /paused: \(\) => engine\.getSettings\(\)\.ghostMode === true/);
  // A page's alert and confirm in a person's tab: the host is made before the manager, so it finds the manager when a dialog arrives,
  // and answers quietly when there is none; the window being minimized or hidden is told to the manager, which asks `windowOnScreen`.
  assert.match(
    main,
    /createViewHost\(\{[^]*?onPageDialog: \(\{ contents, dialog, answer \}\) => \{\s*if \(browserManager\) browserManager\.pageDialog\(contents, dialog, answer\);\s*else answer\(\.\.\.quietAnswer\(dialog\.type\)\);/,
  );
  assert.match(main, /windowShown: \(\) => windowOnScreen\(window, app\)/);
  assert.match(main, /watchWindow\(window, \(\) => browserManager\?\.windowChanged\(\)\)/);
});

test("main.ts gives the manager the person's Downloads folder, a check that does not follow links, and the mark and remove of a download; nothing opens or reveals one", async () => {
  const strip = (text) => text.replace(/\/\/.*$/gm, "");
  const main = strip(await readFile(join(desktopRoot, "src", "main.ts"), "utf8"));
  // The check says "free" only for "no such file", the mark is /usr/bin/xattr run by argument list (browser-downloads.ts), and a file that
  // could not be marked is removed with a plain `rm` (no recursion: a folder is never removed).
  assert.match(
    main,
    /downloads: \{\s*folder: app\.getPath\("downloads"\),\s*exists: createExists\(lstatSync\),\s*stat: createStat\(lstatSync\),\s*\.\.\.createXattr\(execFile\),\s*remove: \(file\) => rm\(file, \{ force: true \}\),\s*\},/,
  );
  assert.equal(main.match(/getPath\("downloads"\)/g)?.length, 1, "one place says where");
  // The manager and its names never open a file, show it in Finder, or reach for Electron: a download is saved and said, nothing more.
  // (The manager answers the engine's "openExternal" permission for a page's link to another app, after the person's yes on JAI's card;
  // it never calls `openExternal` itself.)
  for (const file of ["browser.ts", "browser-downloads.ts"]) {
    const source = strip(await readFile(join(desktopRoot, "src", file), "utf8"));
    assert.doesNotMatch(source, /showItemInFolder|openPath|\.openExternal\(|shell\./, file);
    assert.doesNotMatch(source, /from "electron"/, file);
  }
  // The mark is made by argument list: no shell, no exec of a command line.
  const downloads = strip(await readFile(join(desktopRoot, "src", "browser-downloads.ts"), "utf8"));
  assert.doesNotMatch(downloads, /\bexec\(|shell:|execSync|spawnSync/);
  assert.match(downloads, /"\/usr\/bin\/xattr"/);
});

test("main.ts keeps no protection of its own for an agent's tab: the manager decides it from the chat working and its own calls", async () => {
  const main = (await readFile(join(desktopRoot, "src", "main.ts"), "utf8")).replace(
    /\/\/.*$/gm,
    "",
  );
  // A protection by "the chat is running" would keep the tab of a chat's later turn that never browses alive and marked as driven.
  assert.doesNotMatch(main, /canEvict/);
  assert.match(main, /chatWorking: \(chatId\) => engine\.isChatRunning\(chatId\)/);
});

test("main.ts gives the Browser strip's Stop the engine's own for any chat, on its own channel, beside an agent's", async () => {
  const main = (await readFile(join(desktopRoot, "src", "main.ts"), "utf8")).replace(
    /\/\/.*$/gm,
    "",
  );
  assert.match(
    main,
    /ipcMain\.handle\("jai:stop-turn", \(_event, id\) => engine\.stopTurn\(id\)\)/,
  );
  assert.match(
    main,
    /ipcMain\.handle\("jai:stop-agent", \(_event, id\) => engine\.stopAgent\(id\)\)/,
  );
});

/* ---------- The preload ---------- */

/** The preload as the app runs it: the real file, over a stand-in for Electron that records what it is asked. */
async function loadPreload() {
  const built = await build({
    entryPoints: [join(desktopRoot, "src", "preload.cts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["electron"],
    logLevel: "silent",
  });
  const invoked = [];
  const sent = [];
  // What the page listens for, by channel: the preload's `on` and `removeListener`.
  const listeners = new Map();
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed = { name, api }) },
    ipcRenderer: {
      invoke: async (...args) => {
        invoked.push(args);
        if (args[0] === "jai:core-hello")
          return {
            ok: true,
            value: {
              version: args[1],
              instanceId: "fixture",
              sessionId: "fixture:1",
              sequence: 0,
              capabilities: ["jai:stop-turn", "jai:stop-agent"],
            },
          };
        if (args[1] === "fixture:1") return { ok: true, value: null };
        return null;
      },
      send: (...args) => sent.push(args),
      on: (channel, listener) =>
        listeners.set(channel, [...(listeners.get(channel) ?? []), listener]),
      removeListener: (channel, listener) =>
        listeners.set(
          channel,
          (listeners.get(channel) ?? []).filter((each) => each !== listener),
        ),
    },
  };
  const required = [];
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    (id) => (required.push(id), electron),
    { exports: {} },
    {},
  );
  assert.deepEqual(required, ["electron"]);
  return { api: exposed.api, invoked, sent, listeners };
}

test("the preload forwards the tab's id on the calls about a tab, and offers the lists of tabs and icons", async () => {
  const { api, invoked, sent } = await loadPreload();
  const browser = api.browser;
  const options = { x: 1, y: 2 };
  await browser.newTab("c");
  await browser.go("c", "example.com", "t1");
  await browser.go("c", "example.com", null);
  await browser.nav("c", "reload", "t1");
  await browser.close("c", "t1");
  await browser.still("c", "t1");
  await browser.menu("c", options, "t1");
  await browser.tabs();
  await browser.icons();
  assert.deepEqual(invoked, [
    ["jai:browser-new", "c"],
    ["jai:browser-go", "c", "example.com", "t1"],
    ["jai:browser-go", "c", "example.com", null],
    ["jai:browser-nav", "c", "reload", "t1"],
    ["jai:browser-close", "c", "t1"],
    ["jai:browser-still", "c", "t1"],
    ["jai:browser-menu", "c", options, "t1"],
    ["jai:browser-tabs"],
    ["jai:browser-icons"],
  ]);
  // Without one a close is all of the chat's tabs: the argument arrives as undefined.
  invoked.length = 0;
  await browser.close("c");
  assert.deepEqual(invoked, [["jai:browser-close", "c", undefined]]);
  for (const gone of ["state", "agentTabs"]) assert.equal(gone in browser, false, gone);
  browser.viewport({ chatId: "c", tabId: "t1" });
  assert.deepEqual(sent, [["jai:browser-viewport", { chatId: "c", tabId: "t1" }]]);
  await stopEsbuild();
});

test("the preload sends the person's answer to a page dialog on its own channel", async () => {
  const { api, invoked } = await loadPreload();
  await api.browser.answerDialog("c", "t1", "d1", true, false);
  await api.browser.answerDialog("c", "t1", "d2", false, true);
  assert.deepEqual(invoked, [
    ["jai:browser-dialog", "c", "t1", "d1", true, false],
    ["jai:browser-dialog", "c", "t1", "d2", false, true],
  ]);
  await stopEsbuild();
});

test("the preload sends the pane's own quiet answer on a channel of its own, with no answer in it", async () => {
  const { api, invoked } = await loadPreload();
  await api.browser.answerDialogQuietly("c", "t1", "d1");
  assert.deepEqual(invoked, [["jai:browser-dialog-quiet", "c", "t1", "d1"]]);
  await stopEsbuild();
});

test("the preload offers the Browser strip's Stop on a channel of its own, beside an agent's", async () => {
  const { api, invoked } = await loadPreload();
  await api.stopTurn("chat-1");
  await api.stopAgent("agent-1");
  assert.deepEqual(invoked, [
    ["jai:core-hello", { major: 1, minor: 0 }],
    ["jai:stop-turn", "fixture:1", "chat-1"],
    ["jai:stop-agent", "fixture:1", "agent-1"],
  ]);
  await stopEsbuild();
});

test("main.ts keeps the address list in browser-history.json, hands the manager a way to tell it and none to read it, and writes it last at quit", async () => {
  const main = await readFile(join(desktopRoot, "src", "main.ts"), "utf8");
  assert.match(main, /path\.join\(userDataPath, "browser-history\.json"\)/);
  assert.match(
    main,
    /createBrowserHistory\(\{\s*fs: \{ readFile: \(file\) => readFile\(file, "utf8"\), writeFile, rename, rm, stat, readdir \}/,
  );
  // The manager is given the two calls, as a new object: not the list, which can search and forget.
  assert.match(
    main,
    /createBrowserManager\(\{\s*partition,\s*history: \{\s*visit: \(url, title\) => history\.visit\(url, title\),\s*retitle: \(url, title\) => history\.retitle\(url, title\),\s*\},/,
  );
  // Quitting: the list is written once the import has stopped, and its two seconds begin then, so a slow import leaves it its own.
  assert.match(
    main,
    /importStopped\.then\(\(\) =>\s*withCap\(\s*Promise\.resolve\(browserHistory\?\.flush\(\)\)[^;]*?,\s*2000,\s*\)/,
  );
  // The quit's list of jobs has both the import's stop and the list, and the list's write has a catch (read from the source: not run).
  const quit = main.slice(main.indexOf('app.on("before-quit"'));
  const waits = /Promise\.all\(\[([\s\S]*?)\]\)\.finally\(/.exec(quit);
  assert.ok(waits, "before-quit waits for its jobs before it quits");
  assert.match(waits[1], /^\s*importStopped,$/m);
  assert.match(waits[1], /^\s*historyFlushed,$/m);
  // And the mark of a download that is whole, asked for before the manager goes, for no more than two seconds.
  assert.match(waits[1], /^\s*marked,$/m);
  assert.match(
    quit,
    /const marked = withCap\(\s*Promise\.resolve\(browserManager\?\.sealed\(\)\)\.catch\([^;]*?,\s*2000,\s*\);\s*browserManager\?\.dispose\(\);/,
  );
  assert.match(quit, /browserHistory\?\.flush\(\)\)\.catch\(/);
  assert.match(main, /browser-history\.json: \$\{code\}/);
});

test("no tool an agent calls, and nothing in the engine, can reach the address list", async () => {
  const roots = ["engine", "providers"].map((name) =>
    join(desktopRoot, "..", "..", "packages", name, "src"),
  );
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) files.push(path);
    }
  };
  for (const root of roots) await walk(root);
  assert.ok(files.length > 20, "the packages were found");
  for (const file of files) {
    const text = await readFile(file, "utf8");
    // `ok`, so that a failure names the file and does not print it.
    assert.ok(!/browser-history|jai:history-|createBrowserHistory/.test(text), file);
  }
  // And the manager's tool-side API is the browser's actions and nothing else.
  const { manager } = agentSetup();
  const api = manager.agent("c", signal());
  assert.doesNotMatch(Object.keys(api).join(" "), /history|search/i);
});

test("every channel the preload invokes for the Browser has a handler, and every handler has a way in", async () => {
  const { api, invoked } = await loadPreload();
  for (const [name, fn] of Object.entries(api.browser))
    if (typeof fn === "function") await fn("c", name === "menu" ? { x: 1, y: 2 } : "x", "agent");
  for (const fn of Object.values(api.browser.history)) await fn("x");
  for (const fn of Object.values(api.browser.cookies)) await fn("chrome", "Default");
  const ipc = createBrowserIpc({
    manager: {},
    mainContents: () => mainContents,
    browsers: async () => [],
    openLinkWith: async () => true,
    writeClipboard() {},
    popupMenu: async () => null,
  });
  const invokedChannels = new Set(
    invoked
      .map((call) => call[0])
      .filter((channel) => /^jai:(browser|history|cookies)-/.test(channel)),
  );
  assert.deepEqual([...invokedChannels].sort(), Object.keys(ipc.handle).sort());
  await stopEsbuild();
});

/* ---------- The app's keyboard ---------- */

/** A window as Electron's behaves: a destroyed one throws when it is asked anything but whether it is destroyed. */
function fakeWindow({ focused = true, pageFocused = true, destroyed = false } = {}) {
  const win = { focused, pageFocused, destroyed, focusCalls: 0 };
  const alive = () => {
    if (win.destroyed) throw new Error("Object has been destroyed");
  };
  win.isDestroyed = () => win.destroyed;
  win.isFocused = () => (alive(), win.focused);
  win.webContents = {
    isFocused: () => (alive(), win.pageFocused),
    focus: () => (alive(), win.focusCalls++),
  };
  return win;
}

test("the keyboard is handed back only while the app is the active one and its page lost the keyboard", () => {
  const give = (options) => {
    const win = fakeWindow(options);
    appKeyboard(() => win).give();
    return win.focusCalls;
  };
  assert.equal(give({ focused: true, pageFocused: false }), 1, "the page lost it: hand it back");
  // On macOS webContents.focus() brings the window to the front: never while the app is in the background.
  assert.equal(give({ focused: false, pageFocused: false }), 0, "the app is not the active one");
  assert.equal(give({ focused: false, pageFocused: true }), 0);
  // Nothing to hand back while the page has it.
  assert.equal(give({ focused: true, pageFocused: true }), 0, "the page already has it");
});

test("the keyboard says whether the app is the active window, and a window that is gone is not", () => {
  const active = (options) => appKeyboard(() => fakeWindow(options)).active();
  assert.equal(active({ focused: true, pageFocused: false }), true);
  assert.equal(active({ focused: true, pageFocused: true }), true);
  assert.equal(active({ focused: false, pageFocused: true }), false);
  assert.equal(active({ destroyed: true, focused: true, pageFocused: true }), false);
  assert.equal(appKeyboard(() => undefined).active(), false);
});

test("a window that is gone or not made yet is not asked for the keyboard, and does not have it", () => {
  const gone = fakeWindow({ destroyed: true, focused: true, pageFocused: false });
  const keyboard = appKeyboard(() => gone);
  assert.doesNotThrow(() => keyboard.give());
  assert.equal(keyboard.held(), false);
  assert.equal(gone.focusCalls, 0);
  for (const none of [undefined, null]) {
    const nobody = appKeyboard(() => none);
    assert.doesNotThrow(() => nobody.give());
    assert.equal(nobody.held(), false);
  }
  // The window is looked up when it is asked, not when the keyboard is made.
  let current;
  const lazy = appKeyboard(() => current);
  current = fakeWindow({ focused: true, pageFocused: false });
  lazy.give();
  assert.equal(current.focusCalls, 1);
});

test("the app's page holds the keyboard only when the window is the active one and the page has it", () => {
  const held = (options) => appKeyboard(() => fakeWindow(options)).held();
  assert.equal(held({ focused: true, pageFocused: true }), true);
  assert.equal(
    held({ focused: true, pageFocused: false }),
    false,
    "a page has it, or a field of one",
  );
  assert.equal(held({ focused: false, pageFocused: true }), false, "the app is in the background");
  assert.equal(held({ focused: false, pageFocused: false }), false);
});

/* ---------- The keyboard ---------- */

/** An agent's tab shown in the pane, with a stand-in for the app's keyboard. */
async function shownAgent({ held = true, forwardKey, now } = {}) {
  const keyboard = {
    heldNow: held,
    /** Whether the app's window is the active one. */
    activeNow: true,
    given: 0,
    held: () => keyboard.heldNow,
    active: () => keyboard.activeNow,
    give: () => keyboard.given++,
  };
  const env = agentSetup({
    keyboard,
    ...(forwardKey ? { forwardKey } : {}),
    ...(now ? { now } : {}),
  });
  /** What the pane tells the main process about the address of the tab on show: whether it is being typed. */
  const say = (editing) =>
    env.manager.setViewport({
      chatId: "a",
      owner: "agent",
      rect: PANE,
      visible: true,
      still: false,
      editing,
    });
  await env.open("a");
  env.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: true, still: false });
  const view = env.views.find((candidate) => candidate.owner === "agent");
  assert.equal(view.where, "pane");
  /** What a page that takes the keyboard emits, one after the other. */
  const emitAll = (contents) => {
    const given = [];
    for (const name of ["focus", "did-navigate", "did-finish-load", "did-stop-loading"]) {
      const before = keyboard.given;
      if (name === "did-navigate") contents.emit(name, {}, contents.url, 200);
      else contents.emit(name);
      given.push(keyboard.given - before);
    }
    return given;
  };
  return { env, keyboard, view, contents: view.webContents, emitAll, say };
}
const startCall = (env, build = (api) => api.read({})) => {
  let release;
  env.drivers[0].hold = new Promise((resolve) => (release = resolve));
  const call = build(env.manager.agent("a", signal()));
  return {
    call,
    end: async () => {
      env.drivers[0].hold = null;
      release();
      await call;
    },
  };
};

test("an agent's navigation in a view shown in the pane is handed back the keyboard on its focus, commit, load and stop", async () => {
  const { env, keyboard, contents, emitAll } = await shownAgent();
  const running = startCall(env);
  await flush();
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1], "each of the four events hands it back");
  assert.equal(keyboard.given, 4);
  await running.end();
});

test("the keyboard is not handed back for a person's own navigation, in an agent's tab or their own", async () => {
  const { env, keyboard, contents, emitAll } = await shownAgent();
  // No call is running: a person who pressed Return in the address field of the agent's stopped tab, or clicked a link in its page.
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
  assert.equal(env.manager.go("a", "example.org", "agent").ok, true);
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
  env.manager.reload("a", "agent");
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
  // A person's own tab while an agent works in another: not an agent's view at all.
  env.manager.openUrl("a", PAGE);
  const mine = env.views.find((view) => view.owner === "user");
  env.manager.setViewport({ chatId: "a", owner: "user", rect: PANE, visible: true, still: false });
  const running = startCall(env);
  await flush();
  assert.deepEqual(emitAll(mine.webContents), [0, 0, 0, 0]);
  await running.end();
  assert.equal(keyboard.given, 0);
});

test("nothing is handed back for a view that is not shown, or when the app's page did not have the keyboard when the call began", async () => {
  const hidden = await shownAgent();
  hidden.env.manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
  assert.equal(hidden.view.where, "holder");
  const call = startCall(hidden.env);
  await flush();
  assert.deepEqual(hidden.emitAll(hidden.contents), [0, 0, 0, 0], "in the holder window");
  await call.end();

  const elsewhere = await shownAgent({ held: false });
  const second = startCall(elsewhere.env);
  await flush();
  assert.deepEqual(
    elsewhere.emitAll(elsewhere.contents),
    [0, 0, 0, 0],
    "the person was not typing in the app",
  );
  await second.end();
  // The next call looks again.
  elsewhere.keyboard.heldNow = true;
  const third = startCall(elsewhere.env);
  await flush();
  assert.deepEqual(elsewhere.emitAll(elsewhere.contents), [1, 1, 1, 1]);
  await third.end();
});

test("a person who uses the agent's page during a call keeps the keyboard; the next call is asked afresh", async () => {
  const { env, contents, emitAll } = await shownAgent();
  const first = startCall(env);
  await flush();
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1]);
  contents.emit("before-mouse-event", { preventDefault() {} }, { type: "mouseDown" });
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0], "they clicked in the page");
  await first.end();
  const second = startCall(env);
  await flush();
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1]);
  contents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "a" });
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0], "they typed in the page");
  await second.end();
});

/* ---------- The person is typing an address in the pane: the keyboard stays with the field ---------- */

/** An agent's tab shown in the pane, as the pane says it is typing an address in it. */
async function typingAddress({ held = true } = {}) {
  const shown = await shownAgent({ held });
  shown.say(true);
  return shown;
}
const pressed = (env) => env.events.filter((event) => event.type === "pressed");

test("while the address is typed, whatever takes the keyboard in the agent's view gives it back: any call, any page, whoever used the page", async () => {
  const { contents, emitAll, keyboard, say } = await typingAddress({ held: false });
  // No call is running, the app's page did not have the keyboard when one began, and the person's mouse moved over the page: none of it
  // keeps the keyboard in the page now.
  contents.emit("before-mouse-event", noop, { type: "mouseMove", x: 5, y: 5 });
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1]);
  assert.equal(keyboard.given, 4);
  // It stops with the typing.
  say(false);
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
});

test("while the address is typed a key that reaches the agent's page is not typed into it, and the keyboard is given back", async () => {
  const { env, contents, keyboard, emitAll } = await typingAddress();
  const running = startCall(env);
  await flush();
  let prevented = 0;
  contents.emit(
    "before-input-event",
    { preventDefault: () => prevented++ },
    { type: "keyDown", key: "h", meta: false, control: false, alt: false, shift: false },
  );
  assert.equal(prevented, 1, "the page does not get the key");
  assert.equal(keyboard.given, 1, "and the field gets the keyboard again");
  // It was not the person using the page: the keyboard is still handed back after it.
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1]);
  await running.end();
  assert.deepEqual(pressed(env), []);
});

test("while the address is typed the app's own shortcuts are still forwarded", async () => {
  const forwarded = [];
  const { contents, keyboard, say } = await shownAgent({
    forwardKey: (key) => forwarded.push(key),
  });
  say(true);
  let prevented = 0;
  contents.emit(
    "before-input-event",
    { preventDefault: () => prevented++ },
    { type: "keyDown", key: "k", meta: true, control: false, alt: false, shift: true },
  );
  assert.deepEqual(forwarded, [{ key: "k", shift: true }]);
  assert.equal(prevented, 1, "once: the page does not get it");
  assert.equal(keyboard.given, 1, "the field has the keyboard again");
});

test("an app shortcut of the person's is not them using the agent's page: the keyboard is still handed back after it", async () => {
  const forwarded = [];
  const { env, contents, emitAll } = await shownAgent({ forwardKey: (key) => forwarded.push(key) });
  const running = startCall(env);
  await flush();
  contents.emit("before-input-event", noop, {
    type: "keyDown",
    key: "k",
    meta: true,
    control: false,
    alt: false,
    shift: false,
  });
  assert.equal(forwarded.length, 1);
  assert.deepEqual(emitAll(contents), [1, 1, 1, 1]);
  await running.end();
});

test("a key is the page's when no address is being typed, and when the address is of another tab", async () => {
  const shown = await shownAgent();
  const contents = shown.contents;
  const press = () => {
    let prevented = 0;
    contents.emit(
      "before-input-event",
      { preventDefault: () => prevented++ },
      { type: "keyDown", key: "h", meta: false, control: false, alt: false, shift: false },
    );
    return prevented;
  };
  assert.equal(press(), 0, "nothing typed in the pane");
  // Typing in the person's own tab, with the agent's shown for nobody: the viewport shows the person's tab.
  shown.env.manager.openUrl("a", PAGE);
  shown.env.manager.setViewport({
    chatId: "a",
    owner: "user",
    rect: PANE,
    visible: true,
    still: false,
    editing: true,
  });
  assert.equal(press(), 0, "the agent's page is not the one that is shown");
  assert.equal(shown.keyboard.given, 0);
});

test("the person pressing in the page while they type an address ends it: the page has the keyboard, and the pane is told", async () => {
  const { env, contents, keyboard, emitAll } = await typingAddress();
  // The agent's own click is not the person's press.
  const running = startCall(env);
  await flush();
  contents.emit("before-mouse-event", noop, { type: "mouseUp", x: 1, y: 1 });
  assert.deepEqual(pressed(env), [], "a release is not a press");
  contents.emit("before-mouse-event", noop, { type: "mouseDown", x: 210, y: 110, button: "left" });
  assert.deepEqual(pressed(env), [{ type: "pressed", chatId: "a", owner: "agent" }]);
  // The keyboard is theirs in the page now: not handed back, and their keys are not swallowed.
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
  let prevented = 0;
  contents.emit(
    "before-input-event",
    { preventDefault: () => prevented++ },
    { type: "keyDown", key: "h", meta: false, control: false, alt: false, shift: false },
  );
  assert.equal(prevented, 0);
  assert.equal(keyboard.given, 0);
  // Said once.
  contents.emit("before-mouse-event", noop, { type: "mouseDown", x: 210, y: 110, button: "left" });
  assert.equal(pressed(env).length, 1);
  await running.end();
});

test("a press the agent's own debugger sent does not end the address the person is typing", async () => {
  const shown = await typingAddress();
  const running = startCall(shown.env);
  await flush();
  let answer;
  shown.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
  const sent = shown.env.manager
    .agentPort("a")
    .debugger()
    .sendCommand("Input.dispatchMouseEvent", agentClick);
  shown.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(pressed(shown.env), []);
  assert.deepEqual(shown.emitAll(shown.contents), [1, 1, 1, 1]);
  answer({});
  await sent;
  await running.end();
});

test("while the address is typed the agent's own keys are not swallowed: PageDown, Enter and Enter let go reach its page", async () => {
  const typing = await typingAddress();
  const running = startCall(typing.env);
  await flush();
  let answer;
  typing.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
  const port = typing.env.manager.agentPort("a");
  for (const [sent, page] of [
    [{ type: "rawKeyDown", key: "PageDown", code: "PageDown" }, pageKey({ key: "PageDown" })],
    [agentEnter, pageKey()],
    [{ type: "keyUp", key: "Enter", code: "Enter" }, pageKey({ type: "keyUp" })],
  ]) {
    const request = port.debugger().sendCommand("Input.dispatchKeyEvent", sent);
    let prevented = 0;
    typing.contents.emit("before-input-event", { preventDefault: () => prevented++ }, page);
    assert.equal(prevented, 0, `${page.key} ${page.type}: the agent's own key reached its page`);
    answer({});
    await request;
  }
  assert.equal(typing.keyboard.given, 0, "and the keyboard was not taken from the page for them");
  assert.deepEqual(heard(typing), [], "nor are they the person");
  // The person's key, which the agent did not send, is still swallowed.
  let prevented = 0;
  typing.contents.emit("before-input-event", { preventDefault: () => prevented++ }, keyEvent());
  assert.equal(prevented, 1);
  await running.end();
});

test("while the address is typed the agent's own press in a frame of another site does not end the typing", async () => {
  const typing = await typingAddress();
  const running = startCall(typing.env);
  await flush();
  let answer;
  typing.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
  const sent = typing.env.manager
    .agentPort("a")
    .debugger()
    .sendCommand("Input.dispatchMouseEvent", agentClick);
  // The frame reports it in its own coordinates.
  typing.contents.emit("before-mouse-event", noop, { ...pageClick, x: 200, y: 54 });
  assert.deepEqual(pressed(typing.env), [], "the pane is not told to drop the address");
  assert.deepEqual(
    typing.emitAll(typing.contents),
    [1, 1, 1, 1],
    "the keyboard is still the field's",
  );
  answer({});
  await sent;
  await running.end();
});

test("the person's press ends the typing but does not pull the app's window to the front: the page is given the keyboard only while the app is the active window", async () => {
  const typing = await typingAddress();
  typing.keyboard.activeNow = false;
  typing.contents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 40,
    y: 40,
    button: "left",
  });
  assert.deepEqual(pressed(typing.env), [{ type: "pressed", chatId: "a", owner: "agent" }]);
  assert.equal(typing.contents.focusCalls, 0, "the page was not focused");
  // The same press with the app active does give it.
  const active = await typingAddress();
  active.contents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 40,
    y: 40,
    button: "left",
  });
  assert.equal(active.contents.focusCalls, 1);
});

/** The person's own tab shown in the pane, as the pane says it is typing its address. */
function typingInOwnTab({ editing = true } = {}) {
  const keyboard = { given: 0, held: () => false, give: () => keyboard.given++ };
  const env = agentSetup({ keyboard });
  env.manager.openUrl("a", PAGE);
  const mine = env.views.find((view) => view.owner === "user");
  env.manager.setViewport({
    chatId: "a",
    owner: "user",
    rect: PANE,
    visible: true,
    still: false,
    editing,
  });
  const emitAll = () => {
    const given = [];
    for (const name of ["focus", "did-navigate", "did-finish-load", "did-stop-loading"]) {
      const before = keyboard.given;
      if (name === "did-navigate") mine.webContents.emit(name, {}, mine.webContents.url, 200);
      else mine.webContents.emit(name);
      given.push(keyboard.given - before);
    }
    return given;
  };
  return { env, keyboard, mine, emitAll };
}

test("while the address of the person's own tab is typed, a page that takes the keyboard gives it back, and a key that reaches the page is not typed into it", async () => {
  const { keyboard, mine, emitAll } = typingInOwnTab();
  assert.deepEqual(emitAll(), [1, 1, 1, 1], "a loading page taking the focus while they type");
  let prevented = 0;
  mine.webContents.emit("before-input-event", { preventDefault: () => prevented++ }, keyEvent());
  assert.equal(prevented, 1, "the page does not get the key");
  assert.equal(keyboard.given, 5, "and the field gets the keyboard again");
});

test("the person's own tab keeps what it took when no address is typed there: nothing is handed back, and their keys reach the page", async () => {
  const { keyboard, mine, emitAll } = typingInOwnTab({ editing: false });
  assert.deepEqual(emitAll(), [0, 0, 0, 0]);
  let prevented = 0;
  mine.webContents.emit("before-input-event", { preventDefault: () => prevented++ }, keyEvent());
  assert.equal(prevented, 0);
  assert.equal(keyboard.given, 0);
  // And when the address typed is another tab's, a page that is not shown is not handed anything either.
  const other = typingInOwnTab();
  other.env.manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
  assert.deepEqual(other.emitAll(), [0, 0, 0, 0]);
  assert.equal(other.keyboard.given, 0);
});

test("the person pressing in the page of their own tab while they type its address ends the typing too, and the page keeps the keyboard", async () => {
  const env = agentSetup({ keyboard: { held: () => true, give() {} } });
  env.manager.openUrl("a", PAGE);
  const mine = env.views.find((view) => view.owner === "user");
  env.manager.setViewport({
    chatId: "a",
    owner: "user",
    rect: PANE,
    visible: true,
    still: false,
    editing: true,
  });
  // A press in the page of a tab that is not the one being typed in is nothing to it.
  env.manager.setViewport({
    chatId: "a",
    owner: "agent",
    rect: PANE,
    visible: true,
    still: false,
    editing: true,
  });
  mine.webContents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 5,
    y: 5,
    button: "left",
  });
  assert.deepEqual(pressed(env), []);
  env.manager.setViewport({
    chatId: "a",
    owner: "user",
    rect: PANE,
    visible: true,
    still: false,
    editing: true,
  });
  mine.webContents.emit("before-mouse-event", noop, {
    type: "mouseUp",
    x: 5,
    y: 5,
    button: "left",
  });
  assert.deepEqual(pressed(env), [], "letting go is not a press");
  mine.webContents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 5,
    y: 5,
    button: "left",
  });
  assert.deepEqual(pressed(env), [{ type: "pressed", chatId: "a", owner: "user" }]);
  assert.equal(mine.webContents.focusCalls, 1, "the page has the keyboard their click gave it");
  // Said once.
  mine.webContents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 5,
    y: 5,
    button: "left",
  });
  assert.equal(pressed(env).length, 1);
});

test("after the person's press in the agent's page ends the typing, the page is given the keyboard, once the press counts as their use of it", async () => {
  const typing = await typingAddress();
  const running = startCall(typing.env);
  await flush();
  typing.contents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 40,
    y: 40,
    button: "left",
  });
  assert.equal(typing.contents.focusCalls, 1, "the page has the keyboard");
  // The focus that follows is not handed back to the composer: they used the page.
  assert.deepEqual(typing.emitAll(typing.contents), [0, 0, 0, 0]);
  assert.equal(typing.keyboard.given, 0);
  await running.end();
  // The agent's own press does not give the page anything, and neither does a press when no address is typed.
  const own = await typingAddress();
  own.say(false);
  own.contents.emit("before-mouse-event", noop, {
    type: "mouseDown",
    x: 40,
    y: 40,
    button: "left",
  });
  assert.equal(own.contents.focusCalls, 0);
});

/** The events of one click and one Enter, as the agent's debugger sends them and as the page reports them. */
const agentClick = { type: "mousePressed", x: 210, y: 110, button: "left", clickCount: 1 };
const pageClick = { type: "mouseDown", x: 210, y: 110, button: "left", clickCount: 1 };
const agentEnter = { type: "keyDown", key: "Enter", code: "Enter", text: "\r" };
const pageKey = (extra = {}) => ({
  type: "keyDown",
  key: "Enter",
  shift: false,
  control: false,
  alt: false,
  meta: false,
  ...extra,
});
const noop = { preventDefault() {} };

/**
 * An agent's tab shown in the pane, with a call running and one command of its debugger that the page has not answered. `answer()` is
 * the page answering it.
 */
async function sending(method, params, options = {}) {
  const shown = await shownAgent(options);
  const running = startCall(shown.env);
  await flush();
  let answer;
  shown.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
  const sent = shown.env.manager.agentPort("a").debugger().sendCommand(method, params);
  return {
    ...shown,
    sent,
    answer: async () => (answer({}), sent),
    end: () => running.end(),
  };
}

test("the page's events for the events the agent's own debugger sent are not the person using the page", async () => {
  const click = await sending("Input.dispatchMouseEvent", agentClick);
  click.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(
    click.emitAll(click.contents),
    [1, 1, 1, 1],
    "its click, as the page reports it",
  );
  await click.answer();
  await click.end();

  const key = await sending("Input.dispatchKeyEvent", agentEnter);
  key.contents.emit("before-input-event", noop, pageKey());
  assert.deepEqual(key.emitAll(key.contents), [1, 1, 1, 1], "its Enter");
  await key.answer();
  await key.end();
});

test("a routing proof accepts at most one native move at the mapped point", async () => {
  const point = {
    x: 210,
    y: 110,
    localX: 200,
    localY: 54,
    sessionX: 205,
    sessionY: 70,
    // A frame between the target's frame and the page.
    between: [{ x: 207, y: 90 }],
    viewX: 86,
    viewY: 45,
  };
  for (const events of [
    [{ type: "mouseMove", x: 200, y: 54 }],
    [{ type: "mouseMove", x: 210, y: 110 }],
    [{ type: "mouseMove", x: 205, y: 70 }],
    [{ type: "mouseMove", x: 86, y: 45 }],
    [{ type: "mouseMove", x: 207, y: 90 }],
    [{ type: "mouseMove", x: 207, y: 70 }],
    [{ type: "mouseMove", x: 86, y: 70 }],
    [{ type: "mouseMove", x: 205, y: 54 }], // Mixing coordinate spaces cannot establish routing.
    [{ type: "mouseMove", x: 9, y: 9 }],
    [
      { type: "mouseMove", x: 200, y: 54 },
      { type: "mouseMove", x: 200, y: 54 },
    ],
  ]) {
    const shown = await shownAgent();
    const running = startCall(shown.env);
    await flush();
    const dbg = shown.env.manager.agentPort("a").debugger();
    const proof = dbg.observeMove(point);
    let answer;
    shown.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
    const sent = dbg.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 210,
      y: 110,
    });
    for (const mouse of events) shown.contents.emit("before-mouse-event", noop, mouse);
    const expected =
      events.length === 1 &&
      [
        [210, 110],
        [200, 54],
        [205, 70],
        [86, 45],
        [207, 90],
      ].some(([x, y]) => x === events[0].x && y === events[0].y);
    assert.equal(proof.current(), expected);
    assert.equal(
      shown.env.drivers[0].person.some(({ kind }) => kind === "input"),
      !expected,
    );
    answer({});
    await sent;
    proof.release();
    await running.end();
  }
});

test("a native move before dispatch or a user's key or press invalidates the pending route proof", async () => {
  const shown = await shownAgent();
  const running = startCall(shown.env);
  await flush();
  const dbg = shown.env.manager.agentPort("a").debugger();
  for (const [event, input] of [
    ["before-mouse-event", { type: "mouseMove", x: 210, y: 110 }],
    ["before-mouse-event", pageClick],
    ["before-input-event", pageKey()],
  ]) {
    const proof = dbg.observeMove({
      x: 210,
      y: 110,
      localX: 200,
      localY: 54,
      sessionX: 205,
      sessionY: 70,
      viewX: 86,
      viewY: 45,
    });
    shown.contents.emit(event, noop, input);
    assert.equal(proof.current(), false);
    proof.release();
  }
  await running.end();
});

test("a person's click that lands while the agent's command is in flight is the person's, and the keyboard stays where they put it", async () => {
  for (const [what, page] of [
    ["the same place, another kind of event", { ...pageClick, type: "mouseUp" }],
    ["the same place with another button", { ...pageClick, button: "right" }],
  ]) {
    const t = await sending("Input.dispatchMouseEvent", agentClick);
    t.contents.emit("before-mouse-event", noop, page);
    assert.deepEqual(t.emitAll(t.contents), [0, 0, 0, 0], what);
    await t.answer();
    await t.end();
  }
  // A move of the agent's is not a press of the person's at the same place.
  const move = await sending("Input.dispatchMouseEvent", { type: "mouseMoved", x: 210, y: 110 });
  move.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(move.emitAll(move.contents), [0, 0, 0, 0]);
  await move.answer();
  await move.end();
});

test("a key the person types while the agent's command is in flight is the person's: Enter after theirs does not go to the chat", async () => {
  for (const [what, page] of [
    ["another key", pageKey({ key: "h" })],
    ["the same key with the command key", pageKey({ meta: true })],
    ["the same key with shift", pageKey({ shift: true })],
    ["the same key released", pageKey({ type: "keyUp" })],
  ]) {
    const t = await sending("Input.dispatchKeyEvent", agentEnter);
    t.contents.emit("before-input-event", noop, page);
    assert.deepEqual(t.emitAll(t.contents), [0, 0, 0, 0], what);
    await t.answer();
    await t.end();
  }
  // And a click while the agent is sending keys, or a key while it sends a click.
  const keys = await sending("Input.dispatchKeyEvent", agentEnter);
  keys.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(keys.emitAll(keys.contents), [0, 0, 0, 0]);
  await keys.answer();
  await keys.end();
  const clicks = await sending("Input.dispatchMouseEvent", agentClick);
  clicks.contents.emit("before-input-event", noop, pageKey());
  assert.deepEqual(clicks.emitAll(clicks.contents), [0, 0, 0, 0]);
  await clicks.answer();
  await clicks.end();
});

test("once the command is answered, the same event is the person's", async () => {
  const t = await sending("Input.dispatchMouseEvent", agentClick);
  await t.answer();
  t.contents.emit("before-mouse-event", noop, pageClick);
  assert.deepEqual(t.emitAll(t.contents), [0, 0, 0, 0]);
  await t.end();
});

test("a command that is not a key or a click does not make the page's input events the agent's", async () => {
  for (const [method, params] of [
    ["Accessibility.getFullAXTree", {}],
    ["Input.insertText", { text: "h" }],
  ]) {
    const t = await sending(method, params);
    t.contents.emit("before-mouse-event", noop, pageClick);
    t.contents.emit("before-input-event", noop, pageKey());
    assert.deepEqual(t.emitAll(t.contents), [0, 0, 0, 0], method);
    await t.answer();
    await t.end();
  }
});

test("a command that fails stops being waited for", async () => {
  const { env, contents, emitAll } = await shownAgent();
  const running = startCall(env);
  await flush();
  contents.debugger.sendCommand = () => Promise.reject(new Error("the page went"));
  await assert.rejects(
    env.manager.agentPort("a").debugger().sendCommand("Input.dispatchKeyEvent", agentEnter),
    /the page went/,
  );
  contents.emit("before-input-event", noop, pageKey());
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0], "it is no longer one of the agent's");
  await running.end();
});

test("an input event is the agent's when it is one the debugger sent, by what, where and which key it is", () => {
  const key = { method: "Input.dispatchKeyEvent", params: agentEnter };
  const mouse = { method: "Input.dispatchMouseEvent", params: agentClick };
  const page = (kind, event) => ({ kind, event });
  assert.equal(isDispatched([mouse], page("mouse", pageClick)), true);
  assert.equal(isDispatched([key], page("key", pageKey())), true);
  assert.equal(
    isDispatched([key, mouse], page("mouse", pageClick)),
    true,
    "any of those in flight",
  );
  assert.equal(isDispatched([], page("mouse", pageClick)), false, "none in flight");
  // Half a pixel is rounding; a pixel is another place.
  assert.equal(isDispatched([mouse], page("mouse", { ...pageClick, x: 210.4 })), true);
  assert.equal(isDispatched([mouse], page("mouse", { ...pageClick, x: 211 })), false);
  // The page names a move, a press and a release as the debugger does not.
  for (const [sent, seen] of [
    ["mouseMoved", "mouseMove"],
    ["mousePressed", "mouseDown"],
    ["mouseReleased", "mouseUp"],
  ])
    assert.equal(
      isDispatched(
        [{ method: "Input.dispatchMouseEvent", params: { type: sent, x: 1, y: 2 } }],
        page("mouse", { type: seen, x: 1, y: 2 }),
      ),
      true,
      sent,
    );
  assert.equal(
    isDispatched([mouse], page("mouse", { type: "mousePressed", x: 210, y: 110 })),
    false,
    "the page does not use the debugger's names",
  );
  // A raw key down is a key down; modifiers are the debugger's bits.
  assert.equal(
    isDispatched(
      [{ method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "PageDown" } }],
      page("key", pageKey({ key: "PageDown" })),
    ),
    true,
  );
  assert.equal(
    isDispatched(
      [{ method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "a", modifiers: 8 } }],
      page("key", pageKey({ key: "a", shift: true })),
    ),
    true,
  );
  assert.equal(isDispatched([key], page("key", pageKey({ shift: true }))), false);
  // A key event is not a mouse one, whatever its fields say.
  assert.equal(isDispatched([key], page("mouse", { type: "keyDown", x: 1, y: 1 })), false);
  assert.equal(isDispatched([mouse], page("key", pageKey())), false);
  // What is not there is not a match.
  assert.equal(isDispatched([mouse], page("mouse", { type: "mouseDown" })), false);
});

test("a load the agent's call began is the agent's until it stops, even after the call has returned; the next load is not", async () => {
  const { env, keyboard, contents } = await shownAgent();
  const running = startCall(env);
  await flush();
  contents.emit("did-start-loading");
  await running.end();
  assert.equal(keyboard.given, 0);
  contents.emit("did-stop-loading");
  assert.equal(keyboard.given, 1, "the page that was still loading when the call gave up");
  contents.emit("did-stop-loading");
  contents.emit("did-navigate", {}, PAGE, 200);
  assert.equal(keyboard.given, 1, "a later load is not the agent's");
  contents.emit("did-start-loading");
  contents.emit("did-stop-loading");
  assert.equal(keyboard.given, 1);
});

test("a call that was stopped before it began hands nothing back", async () => {
  const { env, keyboard, contents, emitAll } = await shownAgent();
  const late = new AbortController();
  late.abort();
  await assert.rejects(env.manager.agent("a", late.signal).read({}));
  assert.deepEqual(emitAll(contents), [0, 0, 0, 0]);
  assert.equal(keyboard.given, 0);
});

test("a manager made without a keyboard works as before", async () => {
  const env = agentSetup();
  await env.open("a");
  env.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: true, still: false });
  const running = startCall(env);
  await flush();
  assert.doesNotThrow(() => env.views[0].webContents.emit("focus"));
  await running.end();
});
