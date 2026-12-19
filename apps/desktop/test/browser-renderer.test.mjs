import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";
import { createLinkRoute } from "../renderer/src/mac/linkRoute.ts";
import {
  cleanDialogMessage,
  cleanText,
  closeChatTabs,
  createBrowserTabs,
  driveOf,
  emptyTabs,
  isDriving,
  nextAfterClose,
  paneTabs,
  reduceTabs,
  selectTab,
  stopAgentTab,
  tabsToClose,
  workingIn,
} from "../renderer/src/mac/browserTabs.ts";

const { BrowserPane, DriveStrip, TabStrip } = await load("BrowserPane");
const { ToolActivity, toolInfo } = await load("ToolActivity");
const lucide = createRequire(join(desktopRoot, "package.json"))("lucide-react");
await stopEsbuild();
const h = React.createElement;

/* ---------- Link routing ---------- */

function route(overrides = {}) {
  const calls = [];
  const opened = [];
  const browser =
    overrides.browser === null
      ? undefined
      : {
          open: async (chat, url) => {
            calls.push(["open", chat, url]);
            return overrides.result ?? { ok: true, tabId: "t5" };
          },
          go: async (chat, text, tab) => {
            calls.push(["go", chat, text, tab]);
            return overrides.went ?? { ok: true, tabId: "t7" };
          },
        };
  const r = createLinkRoute({
    browser,
    activeChat: () => overrides.chat ?? "chat-1",
    opened: (...args) => calls.push(["opened", ...args]),
    show: () => calls.push(["show"]),
    system: (href) => opened.push(href),
  });
  return { r, calls, opened };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a web link opens in the pane and shows it", async () => {
  const { r, calls, opened } = route();
  r.open("https://example.com/a");
  await settle();
  // The tab it opened in is known before the pane is shown (it may be mounted by this very link), whatever the page does.
  assert.deepEqual(calls, [
    ["open", "chat-1", "https://example.com/a"],
    ["opened", "chat-1", "t5", false],
    ["show"],
  ]);
  assert.deepEqual(opened, []);
  // The set was full: the tab on show took it, and that is passed on.
  const full = route({ result: { ok: true, tabId: "t2", full: true } });
  full.r.open("https://example.com/a");
  await settle();
  assert.deepEqual(full.calls[1], ["opened", "chat-1", "t2", true]);
  assert.equal(typeof r.openInBrowser, "function");
  r.openInBrowser("http://localhost:3000/");
  await settle();
  assert.deepEqual(calls.at(-3), ["open", "chat-1", "http://localhost:3000/"]);
});

test("an HTML file opens in the pane as the address field would open it, and shows the tab", async () => {
  const { r, calls } = route();
  r.openFile("/Users/me/site/index.html");
  await settle();
  assert.deepEqual(calls, [
    ["go", "chat-1", "/Users/me/site/index.html", null],
    ["opened", "chat-1", "t7", false],
    ["show"],
  ]);
  // A page it refuses is the pane's Blocked page, in a tab that is shown all the same.
  const refused = route({ went: { ok: false, tabId: "t8" } });
  refused.r.openFile("/Users/me/site/a.html");
  await settle();
  assert.deepEqual(refused.calls.at(-2), ["opened", "chat-1", "t8", false]);
  // No tab made (the set is full): nothing is shown. No pane, or no chat: no entry, or nothing done.
  const full = route({ went: { ok: false } });
  full.r.openFile("/a.html");
  await settle();
  assert.deepEqual(full.calls, [["go", "chat-1", "/a.html", null]]);
  assert.equal(route({ browser: null }).r.openFile, undefined);
  const none = route({ chat: "" });
  none.r.openFile("/a.html");
  await settle();
  assert.deepEqual(none.calls, []);
});

test("mail and other schemes always stay with the system", async () => {
  const { r, calls, opened } = route();
  for (const href of ["mailto:a@b.co", "file:///etc/hosts", "tel:1", "javascript:1", "zoommtg://x"])
    r.open(href);
  await settle();
  assert.deepEqual(opened, [
    "mailto:a@b.co",
    "file:///etc/hosts",
    "tel:1",
    "javascript:1",
    "zoommtg://x",
  ]);
  assert.deepEqual(calls, []);
  // And the Browser entry of the menu does not send them there either.
  r.openInBrowser("mailto:a@b.co");
  assert.deepEqual(opened.at(-1), "mailto:a@b.co");
  assert.deepEqual(calls, []);
});

test("when the pane cannot open the address, the system browser does, as before", async () => {
  let t = route({ result: { ok: false } });
  t.r.open("https://example.com/");
  await settle();
  assert.deepEqual(t.opened, ["https://example.com/"]);
  assert.equal(
    t.calls.some((call) => call[0] === "show" || call[0] === "opened"),
    false,
  );
  t = route({ browser: null });
  t.r.open("https://example.com/");
  assert.deepEqual(t.opened, ["https://example.com/"]);
  assert.equal(t.r.openInBrowser, undefined, "the menu lists JAI Browser only when there is one");
  t = route({ chat: "" });
  t.r.open("https://example.com/");
  await settle();
  assert.deepEqual(t.opened, ["https://example.com/"]);
  // The call itself failing is the same as the pane not taking it.
  const opened = [];
  const failing = createLinkRoute({
    browser: {
      open: async () => {
        throw new Error("no");
      },
    },
    activeChat: () => "c",
    show() {},
    system: (href) => opened.push(href),
  });
  failing.open("https://example.com/");
  await settle();
  assert.deepEqual(opened, ["https://example.com/"]);
});

/* ---------- The pane: what stage A leaves out ---------- */

const tabs = [{ id: "you", title: "Ferry timetable" }];
const props = { tabs, active: "you", page: "empty", address: { url: "" } };
const markup = (native) => renderToStaticMarkup(h(BrowserPane, { ...props, native }));

test("stage A draws no pointer, and with no import offered no Import Cookies; the boards still do", () => {
  const stageA = markup({ slotRef: () => {}, stageA: true });
  for (const word of ["Point at an Element", "Import Cookies", "Signed-in pages need cookies"])
    assert.equal(stageA.includes(word), false, word);
  assert.match(stageA, /No page open/);
  assert.match(stageA, /Open a link from the chat, or type a web address above\./);
  const board = renderToStaticMarkup(h(BrowserPane, props));
  for (const word of ["Point at an Element", "Import Cookies", "Signed-in pages need cookies"])
    assert.equal(board.includes(word), true, word);
});

test("native.cookies puts Import Cookies… and its hint on the empty page, and stage A still has no pointer", () => {
  const withImport = markup({ slotRef: () => {}, stageA: true, cookies: true });
  assert.match(withImport, /Import Cookies…/);
  assert.match(withImport, /Signed-in pages need cookies from Chrome\./);
  assert.equal(withImport.includes("Safari"), false);
  assert.equal(
    withImport.includes("Point at an Element"),
    false,
    "the pointer stays behind stage A",
  );
  // Off, or left out (a main process with no import): neither is drawn.
  for (const native of [
    { slotRef: () => {}, stageA: true, cookies: false },
    { slotRef: () => {}, stageA: true },
  ]) {
    const without = markup(native);
    assert.equal(without.includes("Import Cookies"), false);
    assert.equal(without.includes("Signed-in pages need cookies"), false);
  }
});

test("the page area is the native view's slot, and a still sits in it", () => {
  const live = renderToStaticMarkup(
    h(BrowserPane, {
      ...props,
      page: "page",
      address: { url: "https://example.com/" },
      native: { slotRef: () => {}, stageA: true },
    }),
  );
  assert.match(live, /class="br-slot"/);
  assert.equal(/br-sketch/.test(live), false, "no placeholder page in the app");
  const still = renderToStaticMarkup(
    h(BrowserPane, {
      ...props,
      page: "page",
      address: { url: "https://example.com/" },
      native: { slotRef: () => {}, stageA: true, still: "data:image/jpeg;base64,AA" },
    }),
  );
  assert.match(still, /<img class="br-still-img" src="data:image\/jpeg;base64,AA"/);
});

test("the error pages offer their buttons, and the address field becomes a real input while editing", () => {
  const page = (kind) =>
    renderToStaticMarkup(
      h(BrowserPane, {
        ...props,
        page: kind,
        address: { url: "https://example.com/" },
        native: { slotRef: () => {}, stageA: true },
      }),
    );
  assert.match(page("failed"), /Try Again[\s\S]*Open With Safari/);
  assert.match(page("certificate"), /Go Back[\s\S]*Open With Safari/);
  assert.match(page("offline"), /Try Again/);
  assert.match(page("blocked"), /Go Back/);
  const editing = renderToStaticMarkup(
    h(BrowserPane, {
      ...props,
      page: "page",
      address: {
        url: "https://example.com/",
        input: { value: "example.com", onChange() {}, onSubmit() {}, onCancel() {} },
      },
      native: { slotRef: () => {}, stageA: true },
    }),
  );
  assert.match(editing, /<input class="br-url br-input" aria-label="Address"/);
  assert.match(editing, /value="example.com"/);
});

test("a chat's browser tab closes with its removal, not with the scheduled delete Undo can reverse", () => {
  assert.deepEqual(tabsToClose({ chatId: "a", pending: true }), []);
  assert.deepEqual(tabsToClose({ chatId: "a", removed: ["a", "hidden"] }), ["a", "hidden"]);
  assert.deepEqual(tabsToClose({ chatId: "a" }), ["a"]);
  assert.deepEqual(tabsToClose({ chatId: "a", removed: ["hidden"] }), ["a", "hidden"]);
});

/* ---------- Tool rows: every tool keeps its label, icon and category; the browser has its own ---------- */

const callEntry = (name, id = name, status = "complete") => ({
  id,
  messageId: "m",
  name,
  status,
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.200Z",
});
/** What a person sees of a tool row: the trigger's spoken label, its first icon, and whether it shows a duration. */
function row(entries) {
  const html = renderToStaticMarkup(h(ToolActivity, { entries }));
  return {
    label: /data-slot="trace-collapsible-trigger"[^>]*aria-label="([^"]*)"/.exec(html)?.[1],
    icon: /class="lucide lucide-([a-z-]+)"/.exec(html)?.[1],
    timed: html.includes("1.2 s"),
  };
}

test("a failed call keeps the line grey: the group counts it in words, and the call says Failed where its time was", () => {
  const group = renderToStaticMarkup(
    h(ToolActivity, {
      entries: [
        callEntry("bash", "a"),
        callEntry("bash", "b", "error"),
        callEntry("web_fetch", "c"),
      ],
      preview: "open",
    }),
  );
  assert.doesNotMatch(group, /data-status="error"/);
  assert.match(group, /aria-label="2 Bash, 1 Web, 1 failed"/);
  assert.match(group, /class="ws-tool-failed">1 failed</);
  assert.match(group, /class="ws-tool-failed">Failed</);
  assert.equal(group.match(/1\.2 s/g).length, 2, "the calls that worked keep their time");
  const single = renderToStaticMarkup(
    h(ToolActivity, { entries: [callEntry("bash", "a", "error")] }),
  );
  assert.doesNotMatch(single, /data-status="error"|1\.2 s/);
  assert.match(single, /aria-label="bash, Failed"/);
  assert.match(single, /class="ws-tool-failed">Failed</);
  assert.doesNotMatch(
    renderToStaticMarkup(
      h(ToolActivity, { entries: [callEntry("bash", "a"), callEntry("bash", "b")] }),
    ),
    /ws-tool-failed/,
  );
});

test("every existing tool keeps its label, icon and duration", () => {
  const cases = [
    ["bash", "bash, Completed", "terminal", true],
    ["web_search", "web_search, Completed", "globe", true],
    ["web_fetch", "web_fetch, Completed", "globe", true],
    ["attachment_read", "Read attachment, Completed", "file-text", true],
    ["view_image", "View image, Completed", "image", true],
    ["browser_screenshot", "Browser screenshot, Completed", "image", true],
    ["agent_start", "Start agent, Started", "workflow", false],
    ["agent_message", "Message agent, Sent", "workflow", false],
    ["memory_search", "memory_search, Completed", "wrench", false],
  ];
  for (const [name, label, icon, timed] of cases)
    assert.deepEqual(row([callEntry(name)]), { label, icon, timed }, name);
});

test("calls of one kind group under their category, as before", () => {
  const pair = (a, b) => row([callEntry(a, "1"), callEntry(b, "2")]).label;
  assert.equal(pair("bash", "bash"), "2 Bash, Completed");
  assert.equal(pair("web_search", "web_fetch"), "2 Web, Completed");
  assert.equal(pair("attachment_read", "attachment_read"), "2 Attachment, Completed");
  assert.equal(pair("agent_start", "agent_message"), "2 Delegation actions, Completed");
  assert.equal(pair("memory_search", "memory_search"), "2 memory_search, Completed");
  assert.equal(pair("bash", "web_fetch"), "1 Bash, 1 Web, Completed");
  const failed = row([callEntry("bash", "1", "error"), callEntry("bash", "2")]);
  assert.equal(failed.label, "2 Bash, 1 failed");
});

test("the browser has its own row: Browser, a globe, a duration, and the record as its detail", () => {
  assert.deepEqual(row([callEntry("browser")]), {
    label: "Browser, Completed",
    icon: "globe",
    timed: true,
  });
  const info = toolInfo("browser");
  assert.equal(info.category, "Browser");
  assert.equal(info.Icon, lucide.Globe);
  assert.match(info.resultTitle, /^Record: .*not the page/);
  // The rest keep the plain "Result".
  assert.equal(toolInfo("bash").resultTitle, undefined);
  // In a group it counts as actions, like delegation, and does not run into the other tools.
  const pair = (a, b) => row([callEntry(a, "1"), callEntry(b, "2")]).label;
  assert.equal(pair("browser", "browser"), "2 Browser actions, Completed");
  assert.equal(pair("browser", "bash"), "1 Browser action, 1 Bash, Completed");
  const running = row([callEntry("browser", "1", "running"), callEntry("browser", "2")]);
  assert.equal(running.label, "2 Browser actions, 1 running");
});

test("a tool named like an object property is an unknown tool, not that property", () => {
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"])
    assert.deepEqual(
      row([callEntry(name)]),
      { label: `${name}, Completed`, icon: "wrench", timed: false },
      name,
    );
});

/* ---------- Tabs: the store the main process's events fill ---------- */

const pageOf = (url) => ({
  url,
  title: url ? new URL(url).host : "",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  security: "secure",
  page: url ? "page" : "empty",
});
/** The n-th tab, of a chat, with an agent in it if one is named. */
const tabState = (n, chatId, url, agent, extra = {}) => ({
  chatId,
  tabId: `t${n}`,
  opened: n,
  ...pageOf(url),
  ...(agent ? { agent: { chatId: agent, busy: false, stopped: false, ...extra } } : extra),
});
const tabEvent = (tab) => ({ type: "event", event: { type: "state", tab } });
const closedTab = (n, chatId = "root") => ({
  type: "event",
  event: { type: "closed", chatId, tabId: `t${n}` },
});
const feed = (events, from = emptyTabs) => events.reduce(reduceTabs, from);
const idsOf = (state, chat = "root") => paneTabs(state, chat).map((tab) => tab.tabId);
const fixture = () =>
  feed([
    tabEvent(tabState(1, "root", "https://example.com/")),
    tabEvent(tabState(2, "root", "https://acme.com/calendar", "agent-a", { busy: true })),
    tabEvent(tabState(3, "root", "https://acme.com/pricing", "agent-b")),
    tabEvent(tabState(4, "other", "https://example.org/", "elsewhere")),
  ]);

test("a pane lists its chat's set of tabs, whoever is in them, in the order they opened and not the order they were said in", () => {
  assert.deepEqual(idsOf(fixture()), ["t1", "t2", "t3"]);
  assert.deepEqual(idsOf(fixture(), "other"), ["t4"]);
  assert.deepEqual(idsOf(fixture(), "agent-a"), [], "an agent's chat has no set of its own here");
  // The pane is loaded again and they come in any order; a new page in a tab moves nothing; none is left out.
  let state = feed(
    [7, 2, 5, 1, 9, 3].map((n) => tabEvent(tabState(n, "root", `https://s${n}.example/`))),
  );
  assert.deepEqual(idsOf(state), ["t1", "t2", "t3", "t5", "t7", "t9"]);
  state = reduceTabs(
    state,
    tabEvent(tabState(2, "root", "https://new.example/", "a", { busy: true })),
  );
  assert.deepEqual(idsOf(state), ["t1", "t2", "t3", "t5", "t7", "t9"]);
  // An empty tab is a tab.
  state = reduceTabs(state, tabEvent(tabState(10, "root", "")));
  assert.equal(idsOf(state).at(-1), "t10");
});

test("a state that is not a tab's, or that changes nothing, changes nothing", () => {
  const state = fixture();
  for (const tab of [
    null,
    undefined,
    {},
    { ...tabState(8, "root", ""), chatId: "" },
    { ...tabState(8, "root", ""), tabId: "" },
    { ...tabState(8, "root", ""), tabId: 8 },
    { ...tabState(8, "root", ""), opened: undefined },
  ])
    assert.equal(reduceTabs(state, tabEvent(tab)), state);
  assert.equal(
    reduceTabs(
      state,
      tabEvent(tabState(2, "root", "https://acme.com/calendar", "agent-a", { busy: true })),
    ),
    state,
    "the same, said again",
  );
  assert.notEqual(
    reduceTabs(state, tabEvent(tabState(2, "root", "https://acme.com/calendar", "agent-a"))),
    state,
  );
  // A notice and a press are not tabs, and an event with no tab or chat is nothing.
  for (const event of [
    { type: "notice", chatId: "x", tabId: "t1", kind: "popup", text: "t" },
    { type: "pressed", chatId: "root", tabId: "t1" },
    { type: "closed", chatId: "root", tabId: "" },
    { type: "closed", chatId: "", tabId: "t1" },
    { type: "icon", chatId: "root", pixels: new Uint8Array(4096) },
  ])
    assert.equal(reduceTabs(state, { type: "event", event }), state, event.type);
});

test("a tab that closed is gone with all that was kept of it, and what is still said of it is not heard: ids are never used again", () => {
  let state = feed(
    [
      tabEvent(tabState(5, "root", "https://x.example/", "a", { busy: true })),
      { type: "stopped", tabId: "t5", agent: "a" },
      { type: "dismiss", tabId: "t5" },
      { type: "stopping", tabId: "t5", on: true },
      { type: "pick", chatId: "root", tabId: "t5" },
      { type: "full", tabId: "t5" },
      {
        type: "event",
        event: { type: "icon", chatId: "root", tabId: "t5", pixels: new Uint8Array(4096) },
      },
      dialogEvent("d1", {}, 5),
    ],
    fixture(),
  );
  assert.ok(state.icons.t5 && state.dialogs.t5 && state.dismissed.t5 && state.stopping.t5);
  state = reduceTabs(state, closedTab(5));
  for (const field of ["tabs", "icons", "dialogs", "dismissed", "stopped", "stopping", "picked"])
    assert.equal(JSON.stringify(state[field]).includes("t5"), false, field);
  assert.equal(state.full, null);
  for (const late of [
    tabEvent(tabState(5, "root", "https://x.example/late", "a", { busy: true })),
    { type: "list", tabs: [tabState(5, "root", "https://x.example/late")] },
    { type: "pick", chatId: "root", tabId: "t5" },
    { type: "stopped", tabId: "t5", agent: "a" },
    { type: "stopping", tabId: "t5", on: true },
    { type: "dismiss", tabId: "t5" },
    {
      type: "event",
      event: { type: "icon", chatId: "root", tabId: "t5", pixels: new Uint8Array(4096) },
    },
    dialogEvent("d2", {}, 5),
    closedTab(5),
  ])
    assert.equal(reduceTabs(state, late), state, JSON.stringify(late).slice(0, 60));
  assert.deepEqual(idsOf(state), ["t1", "t2", "t3"], "the others are as they were");
});

test("an agent works in a tab of the chat's pane while a call runs, and from Stop until the agent has stopped; not in another chat's", () => {
  const at = (extra) => tabEvent(tabState(2, "root", "https://a.example/", "a", extra));
  let state = feed([at({ busy: true })]);
  assert.equal(workingIn(state, "root"), true);
  assert.equal(workingIn(state, "other"), false, "another chat's pane");
  // Stop was pressed and the run ended before the stop landed: it is still stopping, as the mark says.
  state = reduceTabs(state, { type: "stopping", tabId: "t2", on: true });
  state = reduceTabs(state, at({ busy: false }));
  assert.equal(workingIn(state, "root"), true, "stopping");
  assert.equal(isDriving(paneTabs(state, "root")[0], state), false, "not driving");
  // The main process says it stopped, or the stop returned, or the seat was given up: not working.
  assert.equal(workingIn(reduceTabs(state, at({ busy: false, stopped: true })), "root"), false);
  assert.equal(
    workingIn(reduceTabs(state, { type: "stopping", tabId: "t2", on: false }), "root"),
    false,
  );
  assert.equal(
    workingIn(reduceTabs(state, { type: "stopped", tabId: "t2", agent: "a" }), "root"),
    false,
  );
  assert.equal(
    workingIn(reduceTabs(state, tabEvent(tabState(2, "root", "https://a.example/"))), "root"),
    false,
  );
  assert.equal(
    reduceTabs(state, { type: "stopping", tabId: "t2", on: true }),
    state,
    "no change, no news",
  );
  assert.equal(
    reduceTabs(state, { type: "stopping", tabId: "t99", on: true }),
    state,
    "no such tab",
  );
});

test("the agent strip says what the agent is doing, and 'stopped' once it was stopped, until dismissed", () => {
  const at = (extra) => tabEvent(tabState(2, "root", "https://acme.com/", "t", extra));
  const open = (extra) => feed([at(extra)]);
  const drive = (state) => driveOf(paneTabs(state, "root")[0], state);
  const stopped = { type: "stopped", tabId: "t2", agent: "t" };
  assert.equal(drive(feed([tabEvent(tabState(2, "root", "https://acme.com/"))])), null, "no agent");
  assert.equal(drive(open({})), null, "an idle agent has no strip");
  assert.deepEqual(drive(open({ busy: true })), { mode: "working" });
  assert.deepEqual(drive(open({ busy: true, action: "Clicking “Next month”" })), {
    mode: "working",
    action: "Clicking “Next month”",
  });
  // The main process says the agent was stopped.
  assert.deepEqual(drive(open({ busy: true, stopped: true })), { mode: "stopped" });
  // Stopped from this pane: the strip says so before the main process does, and Dismiss hides it.
  let state = reduceTabs(open({ busy: true }), stopped);
  assert.deepEqual(drive(state), { mode: "stopped" });
  assert.equal(isDriving(paneTabs(state, "root")[0], state), false);
  state = reduceTabs(state, { type: "dismiss", tabId: "t2" });
  assert.equal(drive(state), null);
  // Other news about the tab does not bring a dismissed strip back.
  state = reduceTabs(state, at({ busy: false }));
  assert.equal(drive(state), null);
  // The agent works again: the stop is over, and the next stop shows its strip again.
  state = reduceTabs(state, at({ busy: true }));
  assert.deepEqual(drive(state), { mode: "working" });
  assert.equal(isDriving(paneTabs(state, "root")[0], state), true);
  state = reduceTabs(state, stopped);
  assert.deepEqual(drive(state), { mode: "stopped" });
  // A stop the main process reports, dismissed, comes back with the next one it reports.
  let reported = open({ busy: true, stopped: true });
  reported = reduceTabs(reported, { type: "dismiss", tabId: "t2" });
  assert.equal(drive(reported), null);
  reported = reduceTabs(reported, at({ busy: true }));
  assert.deepEqual(drive(reported), { mode: "working" });
  reported = reduceTabs(reported, at({ stopped: true }));
  assert.deepEqual(drive(reported), { mode: "stopped" });
});

test("another agent in the tab starts clean: the stop, its dismissal and a Stop on its way were the one before's, and so when the seat is given up", () => {
  const at = (agent, extra) => tabEvent(tabState(2, "root", "https://acme.com/", agent, extra));
  const marked = feed([
    at("a", { busy: true }),
    { type: "stopped", tabId: "t2", agent: "a" },
    { type: "dismiss", tabId: "t2" },
    { type: "stopping", tabId: "t2", on: true },
  ]);
  for (const next of [
    at("b", {}),
    at("b", { busy: true }),
    tabEvent(tabState(2, "root", "https://acme.com/")),
  ]) {
    const state = reduceTabs(marked, next);
    assert.deepEqual([state.stopped, state.dismissed, state.stopping], [{}, {}, {}]);
  }
  // A stop that lands after another agent took the seat marks nothing.
  const taken = reduceTabs(marked, at("b", { busy: true }));
  assert.equal(reduceTabs(taken, { type: "stopped", tabId: "t2", agent: "a" }), taken);
  assert.deepEqual(driveOf(paneTabs(taken, "root")[0], taken), { mode: "working" });
});

test("which tab is on show: the one the chat's pane was put on, else the first; a pick of a tab that closed, or of another chat's, falls back", () => {
  const state = fixture();
  assert.equal(selectTab(state, "root"), "t1");
  assert.equal(selectTab(state, "nobody"), "", "no tab: the empty page");
  const on = (id, chatId = "root") => reduceTabs(state, { type: "pick", chatId, tabId: id });
  assert.equal(selectTab(on("t3"), "root"), "t3");
  assert.equal(selectTab(on("t3"), "other"), "t4", "each chat has its own");
  assert.equal(selectTab(on("t4"), "root"), "t1", "another chat's tab");
  const picked = on("t3");
  assert.equal(reduceTabs(picked, { type: "pick", chatId: "root", tabId: "t3" }), picked);
  assert.equal(selectTab(reduceTabs(on("t3"), closedTab(3)), "root"), "t1");
  // The person's close puts them on its neighbour; without one the first is shown.
  assert.equal(
    selectTab(
      reduceTabs(on("t2"), { type: "close", chatId: "root", tabId: "t2", next: "t3" }),
      "root",
    ),
    "t3",
  );
  assert.equal(
    selectTab(
      reduceTabs(state, { type: "close", chatId: "root", tabId: "t2", next: null }),
      "root",
    ),
    "t1",
  );
});

test("a pick of a tab that has not been described holds until it is, or is said not to be there", () => {
  const state = reduceTabs(fixture(), { type: "pick", chatId: "root", tabId: "t9" });
  assert.equal(selectTab(state, "root"), "t9");
  assert.deepEqual(state.awaited, { t9: true });
  const other = reduceTabs(
    state,
    tabEvent(tabState(8, "root", "https://late.example/", "a", { busy: true })),
  );
  assert.equal(selectTab(other, "root"), "t9", "another tab that turns up does not take the view");
  const described = reduceTabs(other, tabEvent(tabState(9, "root", "")));
  assert.equal(selectTab(described, "root"), "t9");
  assert.deepEqual(described.awaited, {});
  assert.equal(
    selectTab(reduceTabs(described, { type: "unpick", chatId: "root", tabId: "t9" }), "root"),
    "t9",
    "described: it is there",
  );
  const not = reduceTabs(other, { type: "unpick", chatId: "root", tabId: "t9" });
  assert.equal(selectTab(not, "root"), "t1");
  assert.equal(selectTab(reduceTabs(other, closedTab(9)), "root"), "t1");
  // Said not to be there (the ask failed), and described after all: it is listed, not shown.
  const late = reduceTabs(not, tabEvent(tabState(9, "root", "")));
  assert.deepEqual([selectTab(late, "root"), idsOf(late).at(-1)], ["t1", "t9"]);
});

test("closing the tab on show shows its right neighbour, else its left; nothing moves when another tab is closed", () => {
  const strip = ["t1", "t2", "t3"];
  assert.equal(nextAfterClose(strip, "t1", "t1"), "t2");
  assert.equal(nextAfterClose(strip, "t2", "t2"), "t3");
  assert.equal(nextAfterClose(strip, "t3", "t3"), "t2");
  assert.equal(nextAfterClose(strip, "t2", "t1"), null, "another tab is on show");
  assert.equal(nextAfterClose(strip, "t9", "t9"), null, "a tab that is not there");
  assert.equal(nextAfterClose(["t1"], "t1", "t1"), null, "nothing left to show");
});

test("removing a chat takes its tabs with it, here and in the main process; a delete Undo can reverse takes nothing", () => {
  const closed = [];
  const browser = { close: async (...args) => void closed.push(args) };
  const store = createBrowserTabs();
  for (const [n, chat] of [
    [1, "a"],
    [2, "b"],
    [3, "kept"],
    [4, "a"],
  ])
    store.dispatch(tabEvent(tabState(n, chat, "https://x.example/")));
  store.dispatch({ type: "pick", chatId: "a", tabId: "t4" });
  closeChatTabs(store, browser, { chatId: "a", pending: true, removed: ["b"] });
  assert.deepEqual(closed, []);
  assert.deepEqual(idsOf(store.getState(), "a"), ["t1", "t4"]);
  closeChatTabs(store, browser, { chatId: "a", removed: ["b"] });
  assert.deepEqual(closed, [["a"], ["b"]], "every tab of the chat, in one call");
  assert.deepEqual(Object.keys(store.getState().tabs), ["t3"]);
  assert.deepEqual(store.getState().picked, {});
  // An app with no Browser has nothing to close and still forgets.
  closeChatTabs(store, undefined, { chatId: "kept" });
  assert.deepEqual(store.getState().tabs, {});
});

test("stopping an agent calls the engine's stop with the agent's chat id, keeps the tab, and hands back why it failed", async () => {
  const open = (agent = "agent-chat", chat = "root-chat") => {
    const store = createBrowserTabs();
    store.dispatch(tabEvent(tabState(1, chat, "https://acme.com/", agent, { busy: true })));
    const tab = () => paneTabs(store.getState(), chat)[0];
    return { store, tab, drive: () => driveOf(tab(), store.getState()) };
  };
  const one = open();
  const calls = [];
  const stopped = await stopAgentTab(one.store, async (id) => void calls.push(id), one.tab());
  assert.deepEqual(calls, ["agent-chat"], "the agent's chat, not the pane's");
  assert.deepEqual(stopped, { ok: true });
  assert.deepEqual(one.drive(), { mode: "stopped" }, "the page stays, and the strip says so");
  // The chat's own agent: that chat's id.
  const own = open("main", "main");
  await stopAgentTab(own.store, async (id) => void calls.push(id), own.tab());
  assert.deepEqual(calls.at(-1), "main");
  // Already under way is stopped, as far as the person is concerned.
  const under = open();
  assert.deepEqual(
    await stopAgentTab(
      under.store,
      async () => {
        throw new Error("This chat is already stopping.");
      },
      under.tab(),
    ),
    { ok: true },
  );
  assert.deepEqual(under.drive(), { mode: "stopped" });
  const refused = open();
  const why = new Error("This agent has already finished.");
  assert.deepEqual(
    await stopAgentTab(
      refused.store,
      async () => {
        throw why;
      },
      refused.tab(),
    ),
    { ok: false, error: why },
  );
  assert.deepEqual(refused.drive(), { mode: "working" });
});

test("a Stop that finds nothing running leaves the strip to the main process: no mark of a stop and no warning", async () => {
  const store = createBrowserTabs();
  const at = (extra) => tabEvent(tabState(1, "main", "https://acme.com/", "main", extra));
  store.dispatch(at({ busy: true }));
  const tab = () => paneTabs(store.getState(), "main")[0];
  assert.deepEqual(await stopAgentTab(store, async () => false, tab()), { ok: true });
  assert.deepEqual(store.getState().stopped, {}, "nothing was stopped, so nothing says it was");
  assert.deepEqual(driveOf(tab(), store.getState()), { mode: "working" });
  // The main process then says the reply ended, and the strip goes.
  store.dispatch(at({ busy: false }));
  assert.equal(driveOf(tab(), store.getState()), null);
  // Any other answer is a stop, as before (the engine answers with what it stopped).
  store.dispatch(at({ busy: true }));
  await stopAgentTab(store, async () => ({ id: "t" }), tab());
  assert.deepEqual(driveOf(tab(), store.getState()), { mode: "stopped" });
});

test("the window's store hears the main process's events, and the tabs and icons already there; what an event said is not undone by a list that came later", async () => {
  const listeners = new Set();
  const pixels = new Uint8Array(4096);
  const source = {
    onEvent: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    tabs: async () => [
      tabState(1, "root", "https://acme.com/early"),
      tabState(2, "root", "https://acme.com/stale"),
      tabState(3, "root", "https://acme.com/closed-since"),
    ],
    icons: async () => [
      { chatId: "root", tabId: "t1", pixels },
      { chatId: "root", tabId: "t2", pixels: "not pixels" },
    ],
  };
  const store = createBrowserTabs();
  let heard = 0;
  store.subscribe(() => heard++);
  const off = store.connect(source);
  const say = (event) => listeners.forEach((callback) => callback(event));
  say({ type: "state", tab: tabState(2, "root", "https://acme.com/now") });
  say({ type: "closed", chatId: "root", tabId: "t3" });
  await settle();
  assert.deepEqual(
    paneTabs(store.getState(), "root").map((tab) => tab.url),
    ["https://acme.com/early", "https://acme.com/now"],
  );
  assert.deepEqual(Object.keys(store.getState().icons), ["t1"]);
  say({ type: "state", tab: tabState(4, "root", "https://acme.com/late") });
  assert.equal(idsOf(store.getState()).length, 3);
  const count = heard;
  say({ type: "state", tab: tabState(4, "root", "https://acme.com/late") });
  assert.equal(heard, count, "no change, no news");
  off();
  assert.equal(listeners.size, 0);
  // A main process with no tabs to list, or one that fails to list them, is no trouble.
  const plain = createBrowserTabs();
  plain.connect({ onEvent: () => () => {} });
  const failing = createBrowserTabs();
  const no = async () => {
    throw new Error("no");
  };
  failing.connect({ onEvent: () => () => {}, tabs: no, icons: no });
  await settle();
  assert.deepEqual(failing.getState(), emptyTabs);
});

/* ---------- Agent tabs: what the pane draws ---------- */

const everyTab = [
  { id: "you", title: "Ferry timetable" },
  { id: "agent:a", title: "Release calendar", working: { own: true } },
  { id: "agent:b", title: "Pricing" },
  { id: "agent:c", title: "Changelog", working: { name: "Find the release dates" } },
  { id: "agent:d", title: "Fares", working: {} },
];

test("the tab strip draws one kind of tab: a globe, the title, a mark while an agent works in it, and a close button; no owner anywhere", () => {
  const html = renderToStaticMarkup(
    h(TabStrip, { tabs: everyTab, active: "agent:b", onSelect() {}, onClose() {} }),
  );
  assert.equal((html.match(/role="tab"/g) ?? []).length, 5);
  assert.equal((html.match(/lucide-globe/g) ?? []).length, 5, "every tab has the globe");
  assert.equal(html.includes("lucide-bot"), false, "no bot");
  for (const word of ["data-agent", "Agent tab", "Agent Tab", "agent’s tab", "br-tab-badge"])
    assert.equal(html.includes(word), false, word);
  // The mark: its tooltip and its spoken name say who, in the words of the table.
  const marks = [
    ...html.matchAll(/<span class="br-busy" role="img" aria-label="([^"]*)" title="([^"]*)"/g),
  ];
  assert.deepEqual(
    marks.map((mark) => [mark[1], mark[2]]),
    [
      ["Working here", "Working here"],
      ["Find the release dates · working here", "Find the release dates · working here"],
      ["An agent is working here", "An agent is working here"],
    ],
  );
  // The tab's tooltip is its title, then the mark's text on a second line; its spoken name has both.
  assert.match(html, /title="Release calendar\nWorking here"/);
  assert.match(html, /aria-label="Release calendar, Working here"/);
  assert.match(html, /aria-label="Changelog, Find the release dates · working here"/);
  assert.match(html, /aria-label="Fares, An agent is working here"/);
  // A tab with no agent has its title only, as a tooltip and as a name.
  assert.match(html, /aria-selected="true" tabindex="0" class="br-tab" title="Pricing"/);
  assert.equal((html.match(/aria-label="Pricing/g) ?? []).length, 0);
  // Every tab has a close button, named for its title; none says whose tab it is.
  assert.equal((html.match(/class="br-tab-close"/g) ?? []).length, 5);
  for (const tab of everyTab)
    assert.ok(html.includes(`aria-label="Close ${tab.title}" title="Close Tab"`), tab.title);
  assert.equal(
    (html.match(/tabindex="0" class="br-tab"/g) ?? []).length,
    1,
    "one tab in the tab order",
  );
  // The app can say that a tab has no close button.
  const closing = renderToStaticMarkup(
    h(TabStrip, {
      tabs: everyTab.map((tab, i) => ({ ...tab, closable: i !== 0 })),
      active: "agent:b",
      onSelect() {},
      onClose() {},
    }),
  );
  assert.equal([...closing.matchAll(/class="br-tab-close"/g)].length, 4);
  // On the design boards nothing is wired.
  assert.equal(
    /data-selectable/.test(renderToStaticMarkup(h(TabStrip, { tabs: everyTab, active: "you" }))),
    false,
  );
});

test("the agent strip: the chat's own agent says 'Working here', another agent is named, and it says 'the tab stays open' once stopped; Stop says the tab stays", () => {
  const strip = (props) => renderToStaticMarkup(h(DriveStrip, props));
  const text = (html) =>
    html
      .replace(/<span class="sr-only"[\s\S]*?<\/span>/, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&[a-z]+;/g, "");
  // The chat's own agent.
  const own = strip({ mode: "working", own: true, action: "Clicking “March 2027”" });
  assert.equal(text(own), "Working here · Clicking “March 2027”Stop");
  assert.match(
    own,
    /<strong>Working here<\/strong><span class="br-drive-action"> · Clicking “March 2027”<\/span>/,
  );
  assert.match(
    own,
    /title="Working here · Clicking “March 2027”"/,
    "the whole of a long action is the tooltip",
  );
  assert.match(own, /title="Stop\. The tab stays open\."/);
  assert.equal(
    text(strip({ mode: "working", own: true })),
    "Working hereStop",
    "no action named yet",
  );
  assert.equal(strip({ mode: "working", own: true }).includes("br-drive-action"), false);
  // Another agent: its name, never "<Name> is working here".
  const named = strip({
    mode: "working",
    name: "Find the release dates",
    action: "Reading the fares",
  });
  assert.equal(text(named), "Find the release dates · Reading the faresStop");
  assert.match(named, /<strong><bdi>Find the release dates<\/bdi><\/strong>/);
  assert.match(named, /title="Stop Find the release dates\. The tab stays open\."/);
  assert.equal(
    text(strip({ mode: "working", name: "Find the release dates" })),
    "Find the release dates · working hereStop",
  );
  assert.equal(text(strip({ mode: "working", action: "Reading" })), "An agent · ReadingStop");
  assert.equal(text(strip({ mode: "working" })), "An agent · working hereStop");
  // Stopped: the tab stays open, with Dismiss and no Stop.
  assert.equal(text(strip({ mode: "stopped", own: true })), "Stopped · the tab stays openDismiss");
  assert.equal(
    text(strip({ mode: "stopped", name: "Find the release dates" })),
    "Find the release dates stopped · the tab stays openDismiss",
  );
  assert.equal(text(strip({ mode: "stopped" })), "An agent stopped · the tab stays openDismiss");
  assert.match(strip({ mode: "stopped", own: true }), />Dismiss<\/button>/);
  assert.equal(/>Stop<\//.test(strip({ mode: "stopped", own: true })), false);
  assert.match(
    strip({ mode: "working", own: true, stopping: true }),
    /disabled=""[^>]*>Stopping…<\/button>/,
  );
  // The mark leads, as on the tab, and there is no bot.
  assert.match(own, /class="br-drive-mark" data-mode="working"/);
  assert.match(strip({ mode: "stopped", own: true }), /class="br-drive-mark" data-mode="stopped"/);
  for (const html of [own, named, strip({ mode: "stopped", own: true })])
    for (const word of [
      "lucide-bot",
      "driving",
      "5 minutes",
      "the page stays here",
      "Agent stopped",
    ])
      assert.equal(html.includes(word), false, word);
  // Gone with draft 3: the grant, the lock, the clean browser, waiting for the person, and Take Over.
  const everything = [own, named, markup({ slotRef: () => {}, stageA: true })].join("\n");
  for (const word of [
    "Take Over",
    "Take over",
    "sign-in",
    "locked to",
    "Locked to",
    "clean browser",
    "waiting for you",
    "br-lock",
    "Grant",
  ])
    assert.equal(everything.includes(word), false, word);
});

test("the strip's live region is mounted empty, one per strip, and the words are put in it afterwards", () => {
  for (const props of [
    { mode: "working", own: true, action: "Clicking “Next”" },
    { mode: "working", name: "Find the release dates" },
    { mode: "stopped", own: true },
    { mode: "stopped" },
  ]) {
    const html = renderToStaticMarkup(h(DriveStrip, props));
    // Nothing else in the strip is a live region, and this one is empty when the strip is first drawn: its words come a moment later
    // (see the pane's test), so that a screen reader that listens for changes hears the start.
    assert.equal((html.match(/role="status"|aria-live/g) ?? []).length, 1);
    assert.match(html, /<span class="sr-only" role="status"><\/span>/);
  }
});

test("the pointer stays on while an agent works in the tab: only a loading page and no page turn it off; the offline page names no owner", () => {
  const pane = (extra, page = "page") =>
    renderToStaticMarkup(
      h(BrowserPane, {
        ...props,
        page,
        tabs: [{ id: "you", title: "Ferry", working: { own: true } }],
        address: { url: "https://acme.com/", showPointer: true },
        ...extra,
      }),
    );
  const pointer = (html) =>
    /<button[^>]*aria-label="Point at an Element"[^>]*>/.exec(html)?.[0] ?? "";
  const working = pane({ drive: { mode: "working", own: true, action: "Clicking" } });
  assert.ok(pointer(working), "the pointer is drawn");
  assert.equal(pointer(working).includes('disabled=""'), false, "and on");
  assert.equal(working.includes("Stop it to point"), false);
  assert.match(pointer(working), /title="Point at an Element ⇧⌘C"/);
  assert.match(
    pointer(pane({}, "loading")),
    /disabled=""[^>]*title="Wait for the page to load\."|title="Wait for the page to load\."[^>]*disabled=""/,
  );
  assert.match(pointer(pane({}, "empty")), /There is no page to point at\./);
  const offline = renderToStaticMarkup(h(BrowserPane, { ...props, page: "offline" }));
  assert.match(offline, /Pages can’t load until your Mac is back online\./);
  assert.equal(offline.includes("agent’s tab"), false);
});

test("the address is an input when it is being edited and a button that edits when not, in every tab: nothing in the pane reads only", () => {
  const strip = (extra) =>
    renderToStaticMarkup(
      h(BrowserPane, {
        ...props,
        page: "page",
        native: { slotRef: () => {}, stageA: true },
        address: { url: "https://acme.com/", ...extra },
      }),
    );
  const input = { value: "typed", onChange() {}, onSubmit() {}, onCancel() {} };
  assert.match(strip({ input }), /<input class="br-url br-input"/);
  const shown = strip({ onEdit() {} });
  assert.match(shown, /class="br-url"[^>]*title="https:\/\/acme.com\/"/);
  assert.equal(/class="br-url"[^>]*disabled=""/.test(shown), false, "the address button is on");
  assert.equal(shown.includes("data-readonly"), false);
  // The empty field is the button that starts typing.
  const empty = strip({ url: "", onEdit() {} });
  assert.match(empty, /<button type="button" class="br-url br-ph"/);
  // Reload is on whatever else is: there is no way to take it away.
  assert.equal(/aria-label="Reload"[^>]*disabled=""/.test(shown), false);
});

test("text a page chose is drawn as one line without control or direction-changing characters", () => {
  assert.equal(cleanText("Click “Next”\u202e\u0000 now\n\t please"), "Click “Next” now please");
  assert.equal(cleanText("a\u200fb\u2066c\u2069d"), "a b c d");
  assert.equal(cleanText(undefined), "");
  assert.equal(cleanText("x".repeat(500), 20), "x".repeat(19) + "…");
  // The half-space and the joiner of Persian and Indic names are kept; the marks that turn the direction of a run are not.
  assert.equal(cleanText("می\u200cخواهم\u200d"), "می\u200cخواهم\u200d");
  assert.equal(
    cleanText("a\u200cb\u200c\u200fc\u200ed\u202ae\u2067f\u200b"),
    "a\u200cb\u200c c d e f",
  );
  // The action on the strip is cleaned on its way in.
  const actionOf = (action) =>
    paneTabs(
      feed([tabEvent(tabState(1, "root", "https://acme.com/", "t", { busy: true, action }))]),
      "root",
    )[0].agent;
  assert.equal(actionOf("Open\u202e evil\n").action, "Open evil");
  assert.equal("action" in actionOf("\u202e"), false);
});

test("an error page's buttons are on for every tab: none is switched off, and none has a tooltip about who drives", () => {
  const page = renderToStaticMarkup(
    h(BrowserPane, {
      ...props,
      page: "certificate",
      native: { slotRef: () => {}, stageA: true, onPageAction() {} },
      address: { url: "https://acme.com/" },
    }),
  );
  assert.equal(/disabled=""[^>]*>Go Back/.test(page), false);
  assert.equal(/disabled=""[^>]*>Open With Safari/.test(page), false);
});

/* ---------- A page's dialogs ---------- */

const dialogOf = (id, extra = {}) => ({
  id,
  type: "confirm",
  source: { host: "ferries.example" },
  message: "Remove the sailing?",
  repeat: false,
  ...extra,
});
function dialogEvent(id, extra = {}, n = 1, chatId = "root") {
  return {
    type: "event",
    event: { type: "dialog", chatId, tabId: `t${n}`, dialog: dialogOf(id, extra) },
  };
}
const closedEvent = (id, n = 1) => ({
  type: "event",
  event: { type: "dialog-closed", chatId: "root", tabId: `t${n}`, id },
});

test("a page's dialogs wait in the order they came, per tab, and are taken out by the main process's word or the person's answer", () => {
  let state = feed([
    dialogEvent("d1"),
    dialogEvent("d2", { type: "alert" }),
    dialogEvent("e1", {}, 2),
  ]);
  assert.deepEqual(
    state.dialogs.t1.map((dialog) => dialog.id),
    ["d1", "d2"],
  );
  assert.deepEqual(
    state.dialogs.t2.map((dialog) => dialog.id),
    ["e1"],
  );
  state = reduceTabs(state, closedEvent("d1"));
  assert.deepEqual(
    state.dialogs.t1.map((dialog) => dialog.id),
    ["d2"],
  );
  state = reduceTabs(state, { type: "answered", tabId: "t1", id: "d2" });
  assert.equal("t1" in state.dialogs, false, "a tab with none left has no entry");
  const same = reduceTabs(state, closedEvent("d2"));
  assert.ok(same === state, "an id that is not held changes nothing");
  assert.ok(reduceTabs(state, { type: "answered", tabId: "t77", id: "x" }) === state);
});

const repeatEvent = (id, repeat, n = 1, chatId = "root") => ({
  type: "event",
  event: { type: "dialog-repeat", chatId, tabId: `t${n}`, id, repeat },
});

test("the main process's word that a held dialog is, or is no longer, not the page's first changes that dialog's checkbox and nothing else", () => {
  const key = "t1";
  const state = feed([
    dialogEvent("d1"),
    dialogEvent("d2", { repeat: true }),
    dialogEvent("d3", { repeat: true }),
    dialogEvent("e1", { repeat: true }, 2),
  ]);
  const marks = (from, chat = key) =>
    from.dialogs[chat].map((dialog) => [dialog.id, dialog.repeat]);
  const next = reduceTabs(state, repeatEvent("d2", false));
  assert.deepEqual(marks(next), [
    ["d1", false],
    ["d2", false],
    ["d3", true],
  ]);
  assert.deepEqual(marks(next, "t2"), [["e1", true]], "another tab's is its own");
  assert.equal(
    next.dialogs[key][0],
    state.dialogs[key][0],
    "the other dialogs are the same objects",
  );
  // It can mark one again, too.
  assert.deepEqual(marks(reduceTabs(next, repeatEvent("d2", true)))[1], ["d2", true]);
  // A dialog that is not held, one that already says so, and another tab or a chat that is not one change nothing.
  assert.ok(reduceTabs(state, repeatEvent("zz", false)) === state);
  assert.ok(reduceTabs(state, repeatEvent("d2", true)) === state);
  assert.ok(reduceTabs(state, repeatEvent("d2", false, 2)) === state);
  assert.ok(reduceTabs(state, repeatEvent("d2", false, 77)) === state);
  assert.ok(reduceTabs(state, repeatEvent("d2", false, 1, "")) === state);
  // A dialog that was answered or closed has no checkbox left to change.
  assert.ok(
    reduceTabs(reduceTabs(state, closedEvent("d2")), repeatEvent("d2", false)).dialogs[key]
      .length === 2,
  );
});

test("a dialog is kept once, three at most, whichever tab it is in, and only when it is one the card can draw", () => {
  const state = feed([
    dialogEvent("d1"),
    dialogEvent("d1"),
    dialogEvent("d2"),
    dialogEvent("d3"),
    dialogEvent("d4"),
  ]);
  assert.deepEqual(
    state.dialogs.t1.map((dialog) => dialog.id),
    ["d1", "d2", "d3"],
  );
  // A tab of another chat that names this one's is not heard.
  const known = feed([tabEvent(tabState(1, "root", "https://example.com/"))]);
  assert.equal(reduceTabs(known, dialogEvent("a1", {}, 1, "other")), known);
  const bad = [
    { id: "" },
    { id: 5 },
    { id: "x".repeat(65) },
    { id: "d", type: "prompt" },
    { id: "d", type: "beforeunload" },
    null,
    "d1",
  ];
  for (const dialog of bad)
    assert.deepEqual(
      feed([{ type: "event", event: { type: "dialog", chatId: "root", tabId: "t1", dialog } }]),
      emptyTabs,
      JSON.stringify(dialog),
    );
  for (const chatId of ["", 5, null])
    assert.deepEqual(feed([dialogEvent("d1", {}, 1, chatId)]), emptyTabs);
});

test("what the card is drawn from is the origin and nothing else the page could have sent", () => {
  const [kept] = feed([
    {
      type: "event",
      event: {
        type: "dialog",
        chatId: "root",
        tabId: "t1",
        dialog: {
          id: "d1",
          type: "alert",
          source: {
            host: "ferries.example",
            insecure: true,
            embedded: true,
            title: "JAI says",
            url: "x",
          },
          message: "Hi",
          repeat: true,
          title: "JAI Browser needs you to sign in",
        },
      },
    },
  ]).dialogs.t1;
  assert.deepEqual(kept, {
    id: "d1",
    type: "alert",
    source: { host: "ferries.example", insecure: true, embedded: true },
    message: "Hi",
    repeat: true,
  });
  // Without a host there is no "insecure": an opaque origin has no scheme to be Not Secure.
  const [opaque] = feed([dialogEvent("d2", { source: { insecure: true, embedded: true } })]).dialogs
    .t1;
  assert.deepEqual(opaque.source, { embedded: true });
});

test("the card's message keeps its line breaks, loses control and direction characters, and is cut at 1,000", () => {
  assert.equal(cleanDialogMessage("a\r\nb c\u0007d\te"), "a\nb\nc d e");
  assert.equal(cleanDialogMessage("pay‮fdp.exe​"), "payfdp.exe");
  assert.equal(cleanDialogMessage("<b>bold</b> & <script>"), "<b>bold</b> & <script>");
  assert.equal(cleanDialogMessage("  \n\t"), "");
  assert.equal(cleanDialogMessage(undefined), "");
  const long = cleanDialogMessage("x".repeat(1200));
  assert.equal([...long].length, 1000);
  assert.ok(long.endsWith("x…"));
  // The store applies it to what the main process sent.
  const [kept] = feed([dialogEvent("d1", { message: "Stay‮?" })]).dialogs.t1;
  assert.equal(kept.message, "Stay?");
});

test("closing a tab, whoever closes it, takes its dialogs with it", () => {
  const open = feed([tabEvent(tabState(1, "root", "https://example.com/")), dialogEvent("d1")]);
  assert.equal(open.dialogs.t1.length, 1);
  assert.deepEqual(reduceTabs(open, { type: "close", chatId: "root", tabId: "t1" }).dialogs, {});
  assert.deepEqual(reduceTabs(open, closedTab(1)).dialogs, {});
  assert.deepEqual(reduceTabs(open, { type: "chat-gone", chatId: "root" }).dialogs, {});
});

test("while a page's dialog is up the pointer is off, with the reason; without one it is as it was", () => {
  const board = (extra) =>
    renderToStaticMarkup(
      h(BrowserPane, {
        tabs,
        active: "you",
        page: "page",
        address: { url: "https://example.com/" },
        ...extra,
      }),
    );
  const point = (html) => /<button[^>]*br-point[^>]*>/.exec(html)?.[0] ?? "";
  const asking = point(board({ page: "still", pageDialog: h("div", { "data-page-dialog": "" }) }));
  assert.match(asking, /\sdisabled=""/);
  assert.match(asking, /The page is waiting for an answer\. Answer it to point at the page\./);
  const free = point(board({}));
  assert.doesNotMatch(free, /\sdisabled=""/);
  assert.match(free, /Point at an Element/);
});
