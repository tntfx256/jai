import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_QUIET_MS, CHOOSER_PERSON_MS } from "../src/browser-chooser.ts";
import { agentSetup, signal } from "./fixtures/fake-drivers.mjs";
import { desktopRoot } from "./fixtures/renderer-load.mjs";

// The manager's wiring of the person's file chooser in an agent's tab: what it counts as the person's press, what the agent's own
// debugger does to the rule, and that the session hears only the choosers that are not the person's. Over fake views and a fake driver;
// the rule itself is in browser-chooser.test.mjs, and the same through real Electron in browser-chooser-electron.test.mjs. Nothing here
// opens a panel: the sheet is a stand-in.

const FILE = "/Users/me/Documents/cv.pdf";
const PANE = { x: 100, y: 50, width: 420, height: 262.5 };
const noop = { preventDefault() {} };
const flush = () => new Promise((resolve) => setImmediate(resolve));
const BUSY = "An agent is using this page. Try again in a moment.";
/** What the pane was told about an agent at work, which is not told to the agent. */
const busyNotices = (t) =>
  t.events.filter((e) => e.type === "notice" && e.kind === "busy" && e.text === BUSY);
const chooser = (extra = {}) => ({
  frameId: "F1",
  mode: "selectSingle",
  backendNodeId: 7,
  ...extra,
});

/** A manager over fake views with the sheet stood in, an agent's tab on show, and the session's side of its debugger listening. */
async function shown({ sheet = true, active = true } = {}) {
  const clock = { now: 5_000_000 };
  const sheets = [];
  const state = { active };
  const env = agentSetup({
    now: () => clock.now,
    keyboard: { held: () => false, give() {}, active: () => state.active },
    ...(sheet
      ? {
          chooseFiles: async (request) => {
            sheets.push(request);
            return [FILE];
          },
        }
      : {}),
  });
  await env.open("a");
  // The call that opened the page was the agent's last: its quiet is over before anything here begins.
  clock.now += AGENT_QUIET_MS;
  env.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: true, still: false });
  const contents = env.views[0].webContents;
  const sent = [];
  const answers = {
    "DOM.resolveNode": ({ backendNodeId }) => ({ object: { objectId: `obj-${backendNodeId}` } }),
    "DOM.describeNode": () => ({ node: { attributes: ["type", "file"] } }),
  };
  const answering = async (...args) => {
    sent.push(args);
    return answers[args[0]]?.(args[1]) ?? {};
  };
  contents.debugger.sendCommand = answering;
  const port = env.manager.agentPort("a");
  const debuggerLike = port.debugger();
  const heard = [];
  const listener = (_event, method, params, sessionId) => heard.push([method, params, sessionId]);
  debuggerLike.on("message", listener);
  /** What the page says to the debugger, as Electron delivers it ("" is the page's own session). */
  const page = (method, params, sessionId = "") =>
    contents.debugger.emit("message", {}, method, params, sessionId);
  const press = (type = "mouseDown") =>
    contents.emit("before-mouse-event", noop, { type, x: 210, y: 110, button: "left" });
  const key = (type = "keyDown", name = "Enter") =>
    contents.emit("before-input-event", noop, {
      type,
      key: name,
      meta: false,
      control: false,
      alt: false,
      shift: false,
    });
  /** The agent's own click, through the debugger the driver holds. */
  const agentClick = () =>
    debuggerLike.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: 40,
      y: 40,
      button: "left",
    });
  return {
    ...env,
    clock,
    sheets,
    sent,
    answers,
    answering,
    heard,
    listener,
    debuggerLike,
    contents,
    page,
    press,
    key,
    agentClick,
    state,
    settings: () => sent.filter((c) => c[0] === "DOM.setFileInputFiles"),
  };
}

test("the person's press in an agent's tab, then a chooser from the page: their sheet opens, the files go to the input, and the agent's session hears nothing", async () => {
  const t = await shown();
  t.press();
  t.clock.now += 30;
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.deepEqual(t.sheets, [{ multiple: false, accept: "" }]);
  assert.deepEqual(
    t.settings().map((c) => c.slice(0, 2)),
    [["DOM.setFileInputFiles", { files: [FILE], objectId: "obj-7" }]],
  );
  assert.deepEqual(t.heard, [], "no note for the agent: it did not ask for it");
});

test("the debugger of a frame of another site answers on its own session, and so does the person's chooser", async () => {
  const t = await shown();
  t.press();
  t.page("Page.fileChooserOpened", chooser({ frameId: "OOPIF" }), "frame-session");
  await flush();
  assert.deepEqual(
    t.sent.map((c) => [c[0], c[2]]),
    [
      ["DOM.resolveNode", "frame-session"],
      ["DOM.describeNode", "frame-session"],
      ["DOM.describeNode", "frame-session"],
      ["DOM.setFileInputFiles", "frame-session"],
    ],
  );
  assert.deepEqual(t.heard, []);
});

test("a key of theirs, and a release, count as theirs as well; a modifier alone and moving the mouse do not", async () => {
  for (const [how, act, opens] of [
    ["a key", (t) => t.key("keyDown", "Enter"), true],
    ["a key let go", (t) => t.key("keyUp", " "), true],
    ["a release", (t) => t.press("mouseUp"), true],
    ["a modifier", (t) => t.key("keyDown", "Shift"), false],
    ["moving", (t) => t.press("mouseMove"), false],
    ["the wheel", (t) => t.press("mouseWheel"), false],
  ]) {
    const t = await shown();
    act(t);
    t.page("Page.fileChooserOpened", chooser());
    await flush();
    assert.equal(t.sheets.length, opens ? 1 : 0, how);
    assert.equal(t.heard.length, opens ? 0 : 1, how);
  }
});

test("a chooser the page asks for on its own, or more than a second after the press, is passed on to the session as before", async () => {
  const t = await shown();
  t.page("Page.fileChooserOpened", chooser());
  t.press();
  t.clock.now += CHOOSER_PERSON_MS + 1;
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 0);
  assert.equal(t.heard.length, 2);
  assert.equal(t.heard[0][0], "Page.fileChooserOpened");
  assert.deepEqual(t.heard[1][1], chooser(), "the event as the page sent it");
});

test("the agent's own click keeps the person's press from counting until the page can no longer be activated by it", async () => {
  const t = await shown();
  await t.agentClick();
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  assert.equal(t.sheets.length, 0, "refused while the click's activation may still be live");
  assert.equal(busyNotices(t).length, 1, "the pane says an agent is at work");
  assert.deepEqual(t.heard, [], "and the agent is given no note for it");
  t.clock.now += AGENT_QUIET_MS;
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 1, "and theirs after it");
  assert.equal(busyNotices(t).length, 1, "nothing more was said");
});

test("every input command of the agent counts, not only a click, and an unanswered one is on its way", async () => {
  for (const method of [
    "Input.dispatchKeyEvent",
    "Input.dispatchMouseEvent",
    "Input.insertText",
    "Input.dispatchTouchEvent",
  ]) {
    const t = await shown();
    await t.debuggerLike.sendCommand(method, { type: "keyDown" });
    t.clock.now += 2_000;
    t.press();
    t.page("Page.fileChooserOpened", chooser());
    assert.equal(busyNotices(t).length, 1, method);
    assert.equal(t.sheets.length, 0, method);
  }
  const t = await shown();
  let answer;
  t.contents.debugger.sendCommand = () => new Promise((resolve) => (answer = resolve));
  const waiting = t.debuggerLike.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved" });
  t.clock.now += AGENT_QUIET_MS + 1_000;
  // The page has not answered yet: the input is still on its way, so this press is not told from the agent's.
  t.press("mouseDown");
  t.page("Page.fileChooserOpened", chooser());
  // The page has not answered yet: its input may be what this chooser is for, so the agent keeps its note and the pane says nothing.
  assert.equal(t.heard.length, 1, "passed on while the input waits");
  assert.equal(busyNotices(t).length, 0);
  answer({});
  await waiting;
  t.contents.debugger.sendCommand = t.answering;
  t.clock.now += AGENT_QUIET_MS;
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(
    t.sheets.length,
    1,
    "the answer is the agent's last input: later than that is theirs",
  );
});

test("while a call runs the chooser is the agent's, whoever pressed", async () => {
  const t = await shown();
  let end;
  t.drivers[0].hold = new Promise((resolve) => (end = resolve));
  const call = t.manager.agent("a", signal()).read({});
  await flush();
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  assert.equal(t.sheets.length, 0);
  assert.equal(busyNotices(t).length, 0, "the pane says nothing while a call runs");
  assert.equal(t.heard.length, 1, "the agent keeps its note: the chooser may be its own");
  end();
  await call;
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 1, "and theirs again when it is over");
});

test("a tab that is not on show, or an app that is not the active window, never gets a sheet", async () => {
  const hidden = await shown();
  hidden.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: false });
  hidden.press();
  hidden.page("Page.fileChooserOpened", chooser());
  assert.equal(hidden.sheets.length, 0);
  assert.equal(hidden.heard.length, 1);

  const behind = await shown({ active: false });
  behind.press();
  behind.page("Page.fileChooserOpened", chooser());
  assert.equal(behind.sheets.length, 0);
  assert.equal(behind.heard.length, 1);
});

test("a dialog of the app's over the page: no sheet opens over it, not even for a press from before it that the page answers late; once it is gone the next press gets one", async () => {
  const view = (still) => ({ chatId: "a", owner: "agent", rect: PANE, visible: true, still });
  const t = await shown();
  t.press();
  t.manager.setViewport(view(true));
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 0, "the dialog was there when the page asked");

  // Asked before the dialog, described after it opened: the rule is looked at again.
  t.manager.setViewport(view(false));
  let answer;
  t.contents.debugger.sendCommand = (...args) =>
    args[0] === "DOM.resolveNode"
      ? new Promise((resolve) => (answer = () => resolve(t.answers[args[0]](args[1]))))
      : t.answering(...args);
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  t.manager.setViewport(view(true));
  answer();
  await flush();
  assert.equal(t.sheets.length, 0, "the dialog came while the page was slow");
  assert.deepEqual(t.settings(), []);
  assert.equal(t.heard.length, 2, "both reach the session, as for a tab that is not on show");
  assert.deepEqual(busyNotices(t), []);

  t.manager.setViewport(view(false));
  t.contents.debugger.sendCommand = t.answering;
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 1);
  assert.equal(t.settings().length, 1);
});

test("without a sheet to open nothing is taken, and other events reach the session untouched; the session can stop listening", async () => {
  const t = await shown({ sheet: false });
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  assert.equal(t.heard.length, 1);
  const navigated = { frame: { id: "MAIN" } };
  t.page("Page.frameNavigated", navigated);
  assert.deepEqual(t.heard.at(-1), ["Page.frameNavigated", navigated, ""]);

  const stop = await shown();
  stop.debuggerLike.removeListener("message", stop.listener);
  assert.equal(
    stop.contents.debugger.listenerCount("message"),
    0,
    "the wrapper is the one removed",
  );
  stop.press();
  stop.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.deepEqual(stop.heard, []);
});

test("the debugger is never told to stop intercepting choosers, in any of this", async () => {
  const t = await shown();
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  await t.agentClick();
  t.page("Page.fileChooserOpened", chooser());
  assert.ok(
    !t.sent.some((c) => c[0] === "Page.setInterceptFileChooserDialog"),
    "the manager never switches interception on or off: the session sets it, and only ever on",
  );
});

test("main.ts opens the sheet as a sheet of the app's window, and nothing else in the browser opens a panel", async () => {
  const source = async (name) =>
    (await readFile(join(desktopRoot, "src", name), "utf8")).replace(/\/\/.*$/gm, "");
  assert.match(
    await source("main.ts"),
    /chooseFiles: \(request\) => openFilesSheet\(dialog, window, request\)/,
  );
  const files = ["browser.ts", "browser-chooser.ts", "browser-cdp.ts", "browser-driver.ts"];
  for (const file of files) {
    const text = await source(file);
    // None of them imports Electron: the sheet is handed in, by main.
    assert.doesNotMatch(text, /from "electron"/, file);
    // Interception is only ever switched on, never off, while an agent's session has the page. The one exception is `AGENT_UNDO` in
    // browser.ts: what a session set is undone after it has let go and the person's pointer keeps the debugger, as a detach would.
    const off = text.match(/setInterceptFileChooserDialog",\s*\{\s*enabled:\s*false/g) ?? [];
    if (file !== "browser.ts") assert.equal(off.length, 0, file);
    else {
      assert.equal(off.length, 1, file);
      assert.match(
        text,
        /const AGENT_UNDO[\s\S]{0,300}?\["Page\.setInterceptFileChooserDialog", \{ enabled: false \}\]/,
      );
      assert.match(
        text,
        /share\.detach\(\);[\s\S]{0,400}if \(real\.isAttached\(\)\) \{\s*undoSession\(\);/,
      );
      // Which is what sends it, and is called from nowhere else.
      assert.match(
        text,
        /const undoSession = \(\) => \{[\s\S]{0,300}?for \(const \[method, params\] of AGENT_UNDO\)/,
      );
      assert.equal(text.match(/undoSession\(\)/g)?.length, 1);
    }
  }
  // Only the sheet's own function calls the dialog it is given.
  for (const file of files.filter((name) => name !== "browser-chooser.ts"))
    assert.doesNotMatch(await source(file), /showOpenDialog\(/, file);
});

test("a call that acts starts the quiet when it ends, whatever it sent; a read does not, and a call stopped before it began is not the agent working", async () => {
  for (const [call, quiet] of [
    ["open", true],
    ["click", true],
    ["type", true],
    ["fill", true],
    ["press", true],
    ["back", true],
    ["read", false],
  ]) {
    const t = await shown();
    await t.manager.agent("a", signal())[call]({ url: "https://example.com/" });
    t.press();
    t.page("Page.fileChooserOpened", chooser());
    await flush();
    assert.equal(t.sheets.length, quiet ? 0 : 1, call);
    assert.equal(busyNotices(t).length, quiet ? 1 : 0, call);
    t.clock.now += AGENT_QUIET_MS;
    t.press();
    t.page("Page.fileChooserOpened", chooser());
    await flush();
    assert.equal(t.sheets.length, quiet ? 1 : 2, `${call}: theirs once the quiet is over`);
  }
  const t = await shown();
  const stopped = new AbortController();
  stopped.abort();
  await t.manager
    .agent("a", stopped.signal)
    .click({ n: 1 })
    .catch(() => {});
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(t.sheets.length, 1, "a call that was stopped before it began leaves no quiet");
});

test("the pane is told once for each chooser refused only because an agent is at work, and never for any other refusal", async () => {
  const t = await shown();
  await t.manager.agent("a", signal()).click({ n: 1 });
  t.press();
  t.page("Page.fileChooserOpened", chooser());
  t.page("Page.fileChooserOpened", chooser({ backendNodeId: 8 }));
  const notice = busyNotices(t);
  assert.equal(notice.length, 2, "once for each");
  assert.deepEqual(notice[0], {
    type: "notice",
    chatId: "a",
    owner: "agent",
    kind: "busy",
    text: BUSY,
  });
  assert.deepEqual(t.drivers[0].notices, [], "the agent hears nothing of it");

  // A chooser with no press of theirs, or no node, or on a tab that is not on show: nothing for the pane.
  const other = await shown();
  await other.manager.agent("a", signal()).click({ n: 1 });
  other.clock.now += AGENT_QUIET_MS;
  other.page("Page.fileChooserOpened", chooser());
  other.press();
  other.page("Page.fileChooserOpened", { frameId: "F1", mode: "selectSingle" });
  other.manager.setViewport({ chatId: "a", owner: "agent", rect: PANE, visible: false });
  other.page("Page.fileChooserOpened", chooser());
  assert.deepEqual(busyNotices(other), []);
  assert.equal(other.heard.length, 3, "all three reach the session, as before");
});

test("a folder input is passed on to the session with a mark that says it is never opened, and a chooser the session stopped listening for is not passed to it late", async () => {
  const folder = await shown();
  folder.answers["DOM.describeNode"] = () => ({
    node: { attributes: ["type", "file", "webkitdirectory", ""] },
  });
  folder.press();
  folder.page("Page.fileChooserOpened", chooser());
  await flush();
  assert.equal(folder.sheets.length, 0);
  assert.deepEqual(
    folder.heard.map((h) => h[1]),
    [{ ...chooser(), unavailable: true }],
  );
  assert.deepEqual(busyNotices(folder), []);

  const late = await shown();
  let answer;
  late.contents.debugger.sendCommand = (...args) => {
    late.sent.push(args);
    return new Promise((resolve) => (answer = resolve));
  };
  late.answers["DOM.describeNode"] = () => ({
    node: { attributes: ["type", "file", "webkitdirectory", ""] },
  });
  late.press();
  late.page("Page.fileChooserOpened", chooser());
  await flush();
  late.debuggerLike.removeListener("message", late.listener);
  answer({ object: { objectId: "obj-7" } });
  await flush();
  assert.deepEqual(late.heard, [], "the session had stopped listening");
});

test("a frame's going away reaches the session as it did, and ends what was asked of that frame", async () => {
  const t = await shown();
  t.contents.debugger.sendCommand = (...args) => {
    t.sent.push(args);
    return new Promise(() => {});
  };
  t.press();
  t.page("Page.fileChooserOpened", chooser({ frameId: "OOPIF" }), "frame-session");
  await flush();
  t.page("Target.detachedFromTarget", { sessionId: "frame-session" });
  await flush();
  await flush();
  assert.deepEqual(
    t.heard.map((h) => h[0]),
    ["Target.detachedFromTarget", "Page.fileChooserOpened"],
    "the going reaches the session, and the chooser that could not be described is passed on after it",
  );
});
