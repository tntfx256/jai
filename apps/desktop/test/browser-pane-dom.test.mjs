// The Browser pane as a person uses it: the real BrowserHost and BrowserPane rendered into a DOM, with a fake of the main process's browser
// API that records every call. Each test names a rule the pane keeps; the calls and the DOM are what it checks.
import test, { after, afterEach } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";
import { createBrowserTabs } from "../renderer/src/mac/browserTabs.ts";

const { BrowserHost } = await load("BrowserHost");
await stopEsbuild();
const h = React.createElement;
const { click, key, type, run, settle } = dom;

/* ---------- Fixtures ---------- */

const page = (url) => ({
  url,
  title: url ? new URL(url).host : "",
  loading: false,
  canGoBack: true,
  canGoForward: false,
  security: "secure",
  page: url ? "page" : "empty",
});
/** A name's tab: the id the main process gave it and when it opened (the order the names were first said in), the same each time it is said. */
const named = new Map([["you", 1]]);
const tabOf = (name) => {
  if (!named.has(name)) named.set(name, named.size + 1);
  return { tabId: `t${named.get(name)}`, opened: named.get(name) };
};
const idOf = (name) => tabOf(name).tabId;
/** A tab no agent is in. The person's first is "you"; the others have a name. */
const userTab = (chatId, url, name = "you") => ({ chatId, ...tabOf(name), ...page(url) });
/** A tab that has an agent: the agent's chat is the tab's name too, unless `tab` is another. */
const agentTab = (
  agent,
  chatId,
  url,
  { busy = false, stopped = false, action, tab = agent, ...extra } = {},
) => ({
  chatId,
  ...tabOf(tab),
  ...page(url),
  ...extra,
  agent: { chatId: agent, busy, stopped, ...(action ? { action } : {}) },
});
const gone = (name, chatId = "root") => ({ type: "closed", chatId, tabId: idOf(name) });

/** The main process's browser API, as the pane sees it: every call recorded, events and menu-bar commands sent by the test. */
function fakeApi({ goResult = { ok: true }, still = null, navResult, newTab } = {}) {
  const calls = [];
  const events = new Set();
  const commands = new Set();
  const record =
    (name, result) =>
    async (...args) => {
      calls.push([name, ...args]);
      return result;
    };
  const api = {
    open: record("open", { ok: true }),
    newTab: record("newTab", newTab ?? { ok: true, tabId: "t900" }),
    go: record("go", goResult),
    nav: record("nav", navResult),
    close: record("close"),
    still: record("still", still),
    menu: record("menu", null),
    answerDialog: record("answerDialog", true),
    answerDialogQuietly: record("answerDialogQuietly", true),
    viewport: (payload) => void calls.push(["viewport", payload]),
    onEvent: (callback) => (events.add(callback), () => events.delete(callback)),
    onCommand: (callback) => (commands.add(callback), () => commands.delete(callback)),
    onKey: () => () => {},
    // What the main process lists: nothing said yet, unless a test says it (a tab that was made is described by its event).
    tabs: () => new Promise(() => {}),
  };
  return {
    api,
    calls,
    called: (name) => calls.filter((call) => call[0] === name),
    emit: (event) => run(() => events.forEach((callback) => callback(event))),
    command: (name) => run(() => commands.forEach((callback) => callback(name))),
  };
}

/** Elements are compared by identity; a failure names them (`<button.x "Stop">`) and does not print them (fixtures/dom-guard.mjs). */
const is = (actual, expected, message) => assert.equal(actual, expected, message);

const mounted = [];
/** A pane for chat "root" over a store holding `tabs` (the main process's state events, in order). */
async function pane({
  tabs = [],
  props = {},
  goResult,
  navResult,
  still,
  newTab,
  // An empty tab of theirs is open before the others (unless a test says it is not), and they are on the first tab an agent works in: most
  // of these rules are about that tab, with another beside it.
  listed = true,
  store: kept,
  // The inspector's own box around the pane (its rounded container), as the app has it.
  container,
} = {}) {
  const main = fakeApi({ goResult, navResult, still, newTab });
  window.jai = { browser: main.api, openLinkWith: async () => {} };
  const store = kept ?? createBrowserTabs();
  store.connect(main.api);
  const own = tabs.some((tab) => tab.tabId === idOf("you"));
  const all = listed && !kept && !own ? [userTab(props.chatId ?? "root", ""), ...tabs] : tabs;
  for (const tab of all) store.dispatch({ type: "event", event: { type: "state", tab } });
  const working = tabs.find((tab) => tab.agent?.busy);
  if (listed && working && !own)
    store.dispatch({ type: "pick", chatId: working.chatId, tabId: working.tabId });
  const stops = [];
  const stopAgent = (id) => new Promise((resolve, reject) => stops.push({ id, resolve, reject }));
  const element = (extra = {}) => {
    const placed = h(BrowserHost, {
      chatId: "root",
      tabs: store,
      stopAgent,
      locationRequest: 0,
      newTabRequest: 0,
      ...props,
      ...extra,
    });
    return container
      ? h("section", { className: "ws-inspector-body", style: container }, placed)
      : placed;
  };
  const view = await dom.mount(element());
  mounted.push(view);
  const root = view.container;
  const q = (selector) => root.querySelector(selector);
  const buttons = () => [...root.querySelectorAll("button")];
  return {
    ...main,
    store,
    stops,
    root,
    q,
    again: (extra) => view.rerender(element(extra)),
    button: (label) =>
      buttons().find(
        (b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label,
      ),
    tabs: () => [...root.querySelectorAll('[role="tab"]')],
    selected: () => q('[role="tab"][aria-selected="true"]'),
    // What the strip shows (the screen reader's live line is another element: `announced`).
    strip: () => q(".br-drive-top")?.textContent.replace(/\s+/g, " ").trim() ?? null,
    announced: () => q(".br-drive [role=status]")?.textContent ?? null,
    notice: () => q(".br-notice")?.textContent.trim() ?? null,
    noticeTone: () => q(".br-notice")?.getAttribute("data-tone") ?? null,
    field: () => q(".br-url"),
    input: () => q("input.br-input"),
    event: (tab) => main.emit({ type: "state", tab }),
  };
}
/** Elements a test put in the document for something else of the app to be there (a modal, a toast): gone after the test, however it ended. */
const appended = [];
afterEach(async () => {
  while (appended.length) appended.pop().remove();
  while (mounted.length) await mounted.pop().unmount();
});
after(() => dom.close());

/** A tab's title: the first line of its tooltip (a tab an agent works in has the mark's words on a second line). */
const titleOf = (tab) => tab.getAttribute("title").split("\n")[0];
const ids = (p) => p.tabs().map(titleOf);

/* ---------- Stop ---------- */

test("Stop stops the agent that drives the tab, once, and the strip says it stopped", async () => {
  const p = await pane({
    tabs: [
      agentTab("agent-chat", "root", "https://acme.com/calendar", {
        busy: true,
        action: "Clicking “Next”",
      }),
    ],
  });
  assert.equal(p.strip(), "An agent · Clicking “Next”Stop");
  assert.equal(titleOf(p.selected()), "acme.com", "shown for the person, who has nothing open");
  // A double click: two presses before anything has been drawn again.
  const stopButton = p.button("Stop");
  await run(() => {
    stopButton.click();
    stopButton.click();
  });
  assert.deepEqual(
    p.stops.map((stop) => stop.id),
    ["agent-chat"],
    "the agent's chat, not the pane's, and once",
  );
  assert.equal(p.button("Stopping…").disabled, true);
  await run(() => p.stops[0].resolve());
  assert.equal(p.strip(), "An agent stopped · the tab stays openDismiss");
  assert.equal(p.tabs().length, 2, "the tab stays");
  is(
    dom.document.activeElement,
    p.button("Dismiss"),
    "the keyboard stays on the strip, on the button that took Stop's place",
  );
  assert.equal(stopButton.isConnected, false, "Stop's button is gone, not turned into Dismiss");
});

test("from Stop until the agent is stopped the strip stays and says it is stopping, though the run has ended", async () => {
  const same = (extra) => agentTab("agent-chat", "root", "https://acme.com/", extra);
  const p = await pane({ tabs: [same({ busy: true })] });
  await click(p.button("Stop"));
  assert.equal(p.button("Stopping…").disabled, true);
  // The run ended: the main process says the agent is not working, a moment before it reports that the agent was stopped.
  await p.event(same({ busy: false, stopped: false }));
  assert.match(p.strip(), /^An agent · /, "the strip did not go");
  assert.equal(p.button("Stopping…").disabled, true, "still stopping");
  assert.equal(p.button("Stop"), undefined);
  // The report arrives before the call that asked for the stop returns: stopped.
  await p.event(same({ busy: false, stopped: true }));
  assert.match(p.strip(), /^An agent stopped/);
  await run(() => p.stops[0].resolve());
  assert.match(p.strip(), /^An agent stopped/);
  assert.equal(p.stops.length, 1);
});

test("the strip that stays for Stop goes when the stop is refused and the agent is not working, and is never there without a Stop", async () => {
  const same = (extra) => agentTab("agent-chat", "root", "https://acme.com/", extra);
  // Nobody pressed Stop: an agent that is not working has no strip.
  const idle = await pane({ tabs: [same({ busy: true })] });
  await idle.event(same({ busy: false, stopped: false }));
  assert.equal(idle.strip(), null);
  // Stop was pressed, the run ended, and the stop was refused: the agent is not driving and was not stopped.
  const p = await pane({ tabs: [same({ busy: true })] });
  await click(p.button("Stop"));
  await p.event(same({ busy: false, stopped: false }));
  assert.match(p.strip(), /Stopping…/);
  await run(() => p.stops[0].reject(new Error("This agent has already finished.")));
  assert.equal(p.strip(), null);
  assert.equal(p.notice(), "The agent could not be stopped: This agent has already finished.");
});

test("a stop that is refused says why, and one that is already under way is not a warning", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  await click(p.button("Stop"));
  await run(() =>
    p.stops[0].reject(
      new Error(
        "Error invoking remote method 'jai:stop-agent': Error: This agent has already finished.",
      ),
    ),
  );
  assert.equal(p.notice(), "The agent could not be stopped: This agent has already finished.");
  assert.match(p.strip(), /An agent · /, "still driving: nothing was stopped");
  assert.equal(p.button("Stop").disabled, false, "and Stop can be pressed again");
  // An agent below it being stopped means this one was refused: it is not stopped.
  await click(p.button("Stop"));
  await run(() => p.stops[1].reject(new Error("An agent below this chat is already stopping.")));
  assert.equal(
    p.notice(),
    "The agent could not be stopped: An agent below this chat is already stopping.",
  );
  assert.match(p.strip(), /An agent · /);
  // This chat being stopped already (by its own Stop, say) is stopped.
  await click(p.button("Stop"));
  await run(() =>
    p.stops[2].reject(
      new Error(
        "Error invoking remote method 'jai:stop-agent': Error: This chat is already stopping.",
      ),
    ),
  );
  assert.match(p.strip(), /An agent stopped/);
  assert.equal(p.notice(), null, "and the refusals before it are not left standing");
});

test("a Stop that finds nothing running is not shown as a stop: the strip follows what the main process says", async () => {
  const p = await pane({
    tabs: [agentTab("main-chat", "main-chat", "https://acme.com/", { busy: true })],
    props: { chatId: "main-chat" },
  });
  await click(p.button("Stop"));
  assert.equal(p.stops[0].id, "main-chat", "the engine gets the chat that drives the tab");
  await run(() => p.stops[0].resolve(false));
  assert.match(p.strip(), /^Working here/, "the chat's own agent has no name");
  assert.equal(p.notice(), null);
  assert.equal(p.button("Stop").disabled, false, "and Stop can be pressed again");
  // The reply that had just ended is told by the main process, and the strip goes.
  await p.event(agentTab("main-chat", "main-chat", "https://acme.com/", { busy: false }));
  assert.equal(p.strip(), null);
});

test("Dismiss hides the stopped strip for this stop only: the agent's next stop shows it again", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  await click(p.button("Stop"));
  await run(() => p.stops[0].resolve());
  await click(p.button("Dismiss"));
  assert.equal(p.strip(), null);
  assert.ok(p.store.getState().dismissed[idOf("agent-chat")], "kept under the agent's tab");
  await settle(20);
  is(dom.document.activeElement, p.selected(), "the keyboard goes to the tab on show");
  // The agent works again, and the main process reports a stop of its own.
  await p.event(agentTab("agent-chat", "root", "https://acme.com/", { busy: true }));
  assert.match(p.strip(), /An agent · /);
  await p.event(agentTab("agent-chat", "root", "https://acme.com/", { stopped: true }));
  assert.match(
    p.strip(),
    /An agent stopped/,
    "a stop the main process reports shows the strip again",
  );
});

test("a stop the main process reports, dismissed, shows the strip again at the next one it reports", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  await p.event(agentTab("agent-chat", "root", "https://acme.com/", { stopped: true }));
  assert.match(p.strip(), /An agent stopped/);
  await click(p.button("Dismiss"));
  assert.equal(p.strip(), null);
  // Nothing else happens to the strip while the stop is the news.
  await p.event(agentTab("agent-chat", "root", "https://acme.com/more", { stopped: true }));
  assert.equal(p.strip(), null);
  // The main process lets go of the stop without the agent being busy yet, then reports another.
  await p.event(agentTab("agent-chat", "root", "https://acme.com/more", {}));
  await p.event(agentTab("agent-chat", "root", "https://acme.com/more", { stopped: true }));
  assert.match(p.strip(), /An agent stopped/);
});

test("what a page chose is drawn without direction-changing characters, and a title cut short can be read whole", async () => {
  const p = await pane({
    tabs: [
      agentTab("a", "root", "https://acme.com/", {
        busy: true,
        title: "Pricing \u202eevil\u2066 page",
        action: "Clicking “Next”\u202e\n",
      }),
    ],
  });
  assert.equal(p.strip(), "An agent · Clicking “Next”Stop");
  assert.equal(p.q(".br-drive-text").getAttribute("title"), "An agent · Clicking “Next”");
  assert.deepEqual(ids(p), ["New tab", "Pricing evil page"]);
});

test("news that says the agent is busy and stopped is a stop: a stale busy does not bring Stop back", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  await click(p.button("Stop"));
  await run(() => p.stops[0].resolve());
  await p.event(
    agentTab("agent-chat", "root", "https://acme.com/next", { busy: true, stopped: true }),
  );
  assert.match(p.strip(), /An agent stopped/);
  is(p.button("Stop"), undefined, "no Stop");
  // Dismissed, it stays dismissed: the same stale news is not a new stop.
  await click(p.button("Dismiss"));
  await p.event(
    agentTab("agent-chat", "root", "https://acme.com/next", { busy: true, stopped: true }),
  );
  assert.equal(p.strip(), null);
  await p.event(
    agentTab("agent-chat", "root", "https://acme.com/next", { busy: true, stopped: true }),
  );
  assert.equal(p.strip(), null);
  // Work that really starts again does.
  await p.event(agentTab("agent-chat", "root", "https://acme.com/next", { busy: true }));
  assert.match(p.strip(), /An agent · /);
});

/* ---------- Which tab is on show ---------- */

test("an agent's tab takes the view only as the first one open: never from a tab they have, working or not", async () => {
  // An empty tab of theirs, then their own page: an agent that works beside it is listed, and the view stays.
  let p = await pane({ tabs: [agentTab("a", "root", "https://acme.com/")] });
  assert.equal(titleOf(p.selected()), "New tab");
  await p.event(agentTab("a", "root", "https://acme.com/", { busy: true }));
  assert.equal(titleOf(p.selected()), "New tab");
  assert.notEqual(markOf(p.tabs()[1]), null, "the mark is what says it works");
  await unmount();
  p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("a", "root", "https://acme.com/", { busy: true }),
    ],
  });
  assert.equal(titleOf(p.selected()), "example.com", "their page is not covered");
  assert.equal(p.strip(), null);
  await unmount();
  // Nothing open: the first tab an agent opens is the one on show, and stays so when the agent stops and when another agent works.
  p = await pane({ listed: false });
  assert.equal(p.selected(), null);
  await p.event(agentTab("a", "root", "https://acme.com/", { busy: true }));
  assert.equal(titleOf(p.selected()), "acme.com");
  await p.event(agentTab("a", "root", "https://acme.com/", { stopped: true }));
  await p.event(agentTab("b", "root", "https://b.example/", { busy: true }));
  assert.equal(titleOf(p.selected()), "acme.com");
});

test("the view never moves under a typed address, and a pick is not undone by another tab in the background", async () => {
  const p = await pane({ tabs: [] });
  await click(p.q(".br-ph"));
  assert.ok(p.input(), "the empty address takes typing");
  await type(p.input(), "exam");
  await p.event(agentTab("a", "root", "https://acme.com/", { busy: true }));
  assert.equal(p.tabs().length, 2, "the agent's tab is there");
  assert.equal(p.input().value, "exam", "and the typing is still there");
  assert.equal(titleOf(p.selected()), "New tab", "on the tab they type in");
  // Typing ends without Enter: the view stays where they typed. (They started typing in their tab, which they have picked by it.)
  await key(p.input(), "Escape");
  assert.equal(titleOf(p.selected()), "New tab");
  await click(p.tabs()[1]);
  assert.equal(titleOf(p.selected()), "acme.com");
  // A tab clicked stays, whatever another does in the background.
  await click(p.tabs()[0]);
  await p.event(userTab("root", "https://example.com/"));
  await p.event(userTab("root", "https://example.com/other"));
  await click(p.tabs()[1]);
  await p.event(userTab("root", "https://example.com/third"));
  assert.equal(titleOf(p.selected()), "acme.com", "the background tab did not take the view");
  // A link shows the tab it opened in.
  await run(() => p.store.show("root", idOf("you")));
  assert.equal(titleOf(p.selected()), "example.com");
});

test("a tab picked and then closed is not picked again: its agent's next tab is another, and the view goes to the first", async () => {
  const p = await pane({
    tabs: [userTab("root", "https://example.com/"), agentTab("a", "root", "https://acme.com/")],
  });
  await click(p.tabs()[1]);
  assert.equal(titleOf(p.selected()), "acme.com");
  await p.emit(gone("a"));
  assert.equal(p.tabs().length, 1);
  assert.equal(titleOf(p.selected()), "example.com");
  // An event of the closed tab that was on its way is nothing.
  await p.event(agentTab("a", "root", "https://acme.com/late"));
  assert.equal(p.tabs().length, 1);
  await p.event(agentTab("a", "root", "https://acme.com/again", { busy: true, tab: "a2" }));
  assert.equal(p.tabs().length, 2);
  assert.equal(titleOf(p.selected()), "example.com", "their page stays on show");
});

test("the arrow keys, Home and End move between tabs and take the keyboard along", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("a", "root", "https://a.example/"),
      agentTab("b", "root", "https://b.example/"),
      agentTab("c", "root", "https://c.example/"),
    ],
  });
  assert.deepEqual(ids(p), ["example.com", "a.example", "b.example", "c.example"]);
  p.tabs()[0].focus();
  const walk = [];
  for (const name of [
    "ArrowRight",
    "ArrowRight",
    "ArrowRight",
    "ArrowRight",
    "ArrowLeft",
    "End",
    "Home",
  ]) {
    await key(dom.document.activeElement, name);
    walk.push(titleOf(p.selected()));
    is(dom.document.activeElement, p.selected(), `${name}: the keyboard is on the tab chosen`);
  }
  assert.deepEqual(walk, [
    "a.example",
    "b.example",
    "c.example",
    "example.com",
    "c.example",
    "c.example",
    "example.com",
  ]);
  assert.equal(p.tabs().filter((tab) => tab.tabIndex === 0).length, 1, "one tab in the tab order");
});

test("a pane lists every tab the chat holds, a working one among them with its strip and Stop", async () => {
  const tabs = [agentTab("old-busy", "root", "https://busy.example/", { busy: true })];
  for (const n of [1, 2, 3, 4])
    tabs.push(agentTab("idle" + n, "root", `https://idle${n}.example/`));
  const p = await pane({ tabs: [userTab("root", "https://example.com/"), ...tabs] });
  assert.deepEqual(ids(p), [
    "example.com",
    "busy.example",
    "idle1.example",
    "idle2.example",
    "idle3.example",
    "idle4.example",
  ]);
  await click(p.tabs()[1]);
  assert.match(p.strip(), /An agent · /, "and its strip and Stop are there");
});

/* ---------- One kind of tab: the mark, the names, the order ---------- */

const markOf = (tab) => tab.querySelector(".br-busy");
const markText = (p) =>
  p.tabs().map((tab) => {
    const mark = markOf(tab);
    return mark ? [mark.getAttribute("aria-label"), mark.getAttribute("title")] : null;
  });

test("an agent's tab is an ordinary tab with a mark while it works: the chat's own says 'Working here', another is named, one with no name is 'An agent'; the tab's tooltip and name say it too", async () => {
  const names = { helper: "Find the release dates", bidi: "Find ‮dates\n" };
  const p = await pane({
    props: { agentName: (id) => names[id] },
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("root", "root", "https://own.example/", { busy: true }),
      agentTab("helper", "root", "https://helper.example/", { busy: true }),
      agentTab("hidden", "root", "https://hidden.example/", { busy: true }),
    ],
  });
  assert.deepEqual(ids(p), ["example.com", "own.example", "helper.example", "hidden.example"]);
  await click(p.tabs()[0]);
  assert.deepEqual(markText(p), [
    null,
    ["Working here", "Working here"],
    ["Find the release dates · working here", "Find the release dates · working here"],
    ["An agent is working here", "An agent is working here"],
  ]);
  // The tooltip is the title, then the mark's text; the spoken name has both. No owner word anywhere in the strip.
  assert.equal(p.tabs()[1].getAttribute("title"), "own.example\nWorking here");
  assert.equal(p.tabs()[1].getAttribute("aria-label"), "own.example, Working here");
  assert.equal(
    p.tabs()[2].getAttribute("aria-label"),
    "helper.example, Find the release dates · working here",
  );
  assert.equal(
    p.tabs()[0].getAttribute("aria-label"),
    null,
    "a tab with no agent is named by its title",
  );
  assert.equal(p.tabs()[0].getAttribute("title"), "example.com");
  const strip = p.q(".br-tabs");
  for (const word of [
    "data-agent",
    "lucide-bot",
    "br-tab-badge",
    "Agent tab",
    "agent’s tab",
    "driving",
  ])
    assert.equal(strip.outerHTML.includes(word), false, word);
  // Every tab has the globe, whoever opened it.
  assert.deepEqual(
    p.tabs().map((tab) => tab.querySelectorAll("svg.lucide-globe").length),
    [1, 1, 1, 1],
  );
  // A name that is not a name (a list the app has no title for) is "An agent", and one a page-like title carries is cleaned.
  await p.again({ agentName: () => undefined });
  assert.equal(markOf(p.tabs()[2]).getAttribute("aria-label"), "An agent is working here");
  await p.again({ agentName: (id) => names[id === "helper" ? "bidi" : id] });
  assert.equal(markOf(p.tabs()[2]).getAttribute("aria-label"), "Find dates · working here");
  // An agent that stops, or is not working, leaves no mark.
  await p.event(agentTab("helper", "root", "https://helper.example/", { stopped: true }));
  assert.equal(markOf(p.tabs()[2]), null);
  assert.equal(p.tabs()[2].getAttribute("title"), "helper.example");
});

test("the mark stays on the tab from Stop until the agent has stopped, as the strip does, and goes when the main process says it stopped", async () => {
  const same = (extra) => agentTab("agent-chat", "root", "https://acme.com/", extra);
  const p = await pane({ tabs: [same({ busy: true })] });
  assert.notEqual(markOf(p.tabs()[1]), null, "working");
  await click(p.button("Stop"));
  assert.notEqual(markOf(p.tabs()[1]), null, "Stop pressed: the agent is still stopping");
  // The run ended before the stop landed: the strip stays and says it is stopping, and so does the mark.
  await p.event(same({ busy: false, stopped: false }));
  assert.equal(p.button("Stopping…").disabled, true);
  assert.notEqual(markOf(p.tabs()[1]), null, "the run ended, the stop has not landed");
  // The main process says it stopped: the strip says so, and the mark goes with it.
  await p.event(same({ busy: false, stopped: true }));
  assert.match(p.strip(), /An agent stopped/);
  assert.equal(markOf(p.tabs()[1]), null, "stopped");
  await run(() => p.stops[0].resolve());
  assert.equal(markOf(p.tabs()[1]), null);
  // A stop that was refused and an agent that is not working: no mark, as before.
  const refused = await pane({ tabs: [same({ busy: true })] });
  await click(refused.button("Stop"));
  await refused.event(same({ busy: false, stopped: false }));
  await run(() => refused.stops[0].reject(new Error("This agent has already finished.")));
  assert.equal(markOf(refused.tabs()[1]), null);
});

test("the strip says who works in the tab on show: the chat's own agent has no name, another agent has, and what is said when it stops", async () => {
  const names = { helper: "Find the release dates" };
  const p = await pane({
    props: { agentName: (id) => names[id] },
    tabs: [
      agentTab("helper", "root", "https://helper.example/", {
        busy: true,
        action: "Reading the fares",
      }),
    ],
  });
  assert.equal(p.strip(), "Find the release dates · Reading the faresStop");
  assert.equal(
    p.q(".br-drive-top .br-drive-text").getAttribute("title"),
    "Find the release dates · Reading the fares",
  );
  assert.equal(
    p.button("Stop").getAttribute("title"),
    "Stop Find the release dates. The tab stays open.",
  );
  await p.event(agentTab("helper", "root", "https://helper.example/", { busy: true }));
  assert.equal(p.strip(), "Find the release dates · working hereStop");
  await p.event(agentTab("helper", "root", "https://helper.example/", { stopped: true }));
  assert.equal(p.strip(), "Find the release dates stopped · the tab stays openDismiss");
  // The chat's own agent.
  const own = await pane({
    tabs: [
      agentTab("root", "root", "https://own.example/", { busy: true, action: "Clicking “Next”" }),
    ],
  });
  assert.equal(own.strip(), "Working here · Clicking “Next”Stop");
  assert.equal(own.button("Stop").getAttribute("title"), "Stop. The tab stays open.");
  await own.event(agentTab("root", "root", "https://own.example/", { stopped: true }));
  assert.equal(own.strip(), "Stopped · the tab stays openDismiss");
  // No name known, and no action named yet.
  const nameless = await pane({
    tabs: [agentTab("hidden", "root", "https://h.example/", { busy: true })],
  });
  assert.equal(nameless.strip(), "An agent · working hereStop");
});

/** What the live region has done: its text, each time it changed. */
const watchLive = (p) => {
  const live = p.q(".br-drive [role=status]");
  const changes = [];
  const watch = new MutationObserver((records) => changes.push(...records));
  watch.observe(live, { childList: true, characterData: true, subtree: true });
  return { live, changes, stop: () => watch.disconnect() };
};

test("a screen reader is told that the agent started and that it stopped, not each action", async () => {
  const same = (extra) => agentTab("root", "root", "https://own.example/", extra);
  const p = await pane({ tabs: [same({ busy: true, action: "Clicking “Next”" })] });
  // The region was mounted empty and filled after: the start is a change.
  assert.equal(p.announced(), "Working here");
  assert.equal(p.root.querySelectorAll(".br-drive [role=status], .br-drive [aria-live]").length, 1);
  // Each action is the same announcement: the live region is not touched, so nothing is said again.
  const watching = watchLive(p);
  await p.event(same({ busy: true, action: "Typing in “Where to”" }));
  await p.event(same({ busy: true, action: "Pressing Enter" }));
  await settle(10);
  assert.equal(p.strip(), "Working here · Pressing EnterStop", "the strip shows the latest action");
  assert.equal(p.announced(), "Working here");
  assert.equal(watching.changes.length, 0, "and the live region was not touched");
  // The stop of this tab is announced (and the observer does see a change, so the silence above means something).
  await p.event(same({ stopped: true }));
  await settle(10);
  assert.equal(p.announced(), "Stopped · the tab stays open");
  assert.ok(watching.changes.length > 0, "the live region changed");
  watching.stop();
});

test("choosing another tab that works, or a name that changes, says nothing; the words are taken out again so they never stand stale", async () => {
  let names = { helper: "Find the release dates" };
  const p = await pane({
    props: { agentName: (id) => names[id] },
    tabs: [
      agentTab("root", "root", "https://own.example/", { busy: true }),
      agentTab("helper", "root", "https://helper.example/", { busy: true }),
    ],
  });
  assert.equal(titleOf(p.selected()), "own.example");
  assert.equal(p.announced(), "Working here");
  const watching = watchLive(p);
  // Another tab that works: the strip is for that tab now, and nothing is said.
  await click(p.tabs()[2]);
  assert.equal(p.strip(), "Find the release dates · working hereStop");
  assert.equal(p.announced(), "Working here");
  // The name changes (the agent is renamed): nothing is said.
  names = { helper: "Release dates, renamed" };
  await p.again({ agentName: (id) => names[id] });
  assert.equal(p.strip(), "Release dates, renamed · working hereStop");
  await settle(10);
  assert.equal(watching.changes.length, 0, "the live region was not touched");
  // The words do not stay: a moment after they were said they are taken out.
  await new Promise((resolve) => setTimeout(resolve, 2300));
  await settle(10);
  assert.equal(p.announced(), "");
  watching.stop();
  // A tab that stops while it is on show is announced, by its own name.
  await p.event(agentTab("helper", "root", "https://helper.example/", { stopped: true }));
  assert.equal(p.announced(), "Release dates, renamed stopped · the tab stays open");
});

test("closing the tab on show shows its right neighbour, else its left, and stays on it: an agent's tab too, working or not", async () => {
  const shownAfter = async (p, close) => {
    await click(closeOf(p.tabs()[close]));
    await settle(40);
    return titleOf(p.selected());
  };
  // [you, A, B]: A closed shows B (its right neighbour, which is an agent's), B closed shows A (its left).
  const tabs = () => [
    userTab("root", "https://example.com/"),
    agentTab("a", "root", "https://a.example/"),
    agentTab("b", "root", "https://b.example/"),
  ];
  const first = await pane({ tabs: tabs() });
  await click(first.tabs()[1]);
  assert.equal(await shownAfter(first, 1), "b.example", "A closed: B");
  assert.deepEqual(ids(first), ["example.com", "b.example"]);
  const second = await pane({ tabs: tabs() });
  await click(second.tabs()[2]);
  assert.equal(await shownAfter(second, 2), "a.example", "B closed: A");
  // The tab the person closed is not the one chosen for them again when they type in the next one, and it stays on show.
  assert.equal(titleOf(second.selected()), "a.example");
  await settle(40);
  assert.equal(titleOf(second.selected()), "a.example", "and it stays");
  // [A, B, C] all working, none of the person's: A closed shows B, though C is working too and was in line to be shown for them.
  const working = await pane({
    listed: false,
    tabs: ["a", "b", "c"].map((id) =>
      agentTab(id, "root", `https://${id}.example/`, { busy: true }),
    ),
  });
  assert.equal(titleOf(working.selected()), "a.example");
  assert.equal(await shownAfter(working, 0), "b.example", "A closed: B");
  await settle(40);
  assert.equal(titleOf(working.selected()), "b.example", "and nothing takes it back");
});

test("the tab on show is scrolled into view in the strip, by the strip's own scroll, when it changes: shown for them, chosen, or its neighbour after a close", async () => {
  // A DOM lays nothing out, so the boxes are given: a strip 200 px wide with tabs of 64 px side by side, scrolled as the strip is.
  // The prototype that has the box and the scrolling (whichever class of the DOM that is).
  let proto = Object.getPrototypeOf(dom.document.createElement("div"));
  while (!Object.hasOwn(proto, "getBoundingClientRect")) proto = Object.getPrototypeOf(proto);
  const was = proto.getBoundingClientRect;
  const intoView = proto.scrollIntoView;
  let moved = 0;
  proto.scrollIntoView = () => void moved++;
  proto.getBoundingClientRect = function () {
    const box = (left, width) => ({
      left,
      right: left + width,
      width,
      top: 0,
      bottom: 28,
      height: 28,
      x: left,
      y: 0,
    });
    if (this.classList?.contains("br-tabs")) return box(0, 200);
    if (this.getAttribute?.("role") === "tab") {
      const list = this.parentElement;
      return box([...list.children].indexOf(this) * 68 - (list.scrollLeft || 0), 64);
    }
    return box(0, 0);
  };
  const whole = (p) => {
    const tab = p.selected().getBoundingClientRect();
    return tab.left >= 0 && tab.right <= 200;
  };
  try {
    // The fifth tab is shown (a link, ⌘T, the neighbour of one that closed): the strip is scrolled to it.
    const tabs = ["a", "b", "c", "d", "e"].map((id) =>
      agentTab(id, "root", `https://${id}.example/`),
    );
    const p = await pane({ listed: false, tabs });
    await run(() => p.store.show("root", idOf("e")));
    await settle(40);
    const list = p.q(".br-tabs");
    assert.equal(titleOf(p.selected()), "e.example");
    assert.ok(list.scrollLeft > 0 && whole(p), `scrolled to ${list.scrollLeft}`);
    // They choose the first: it is in view again, and the strip goes back for it.
    await click(p.tabs()[0]);
    assert.equal(titleOf(p.selected()), "a.example");
    assert.ok(whole(p) && list.scrollLeft < 8, `scrolled to ${list.scrollLeft}`);
    // One in the middle that is cut at the edge is brought in whole.
    await click(p.tabs()[3]);
    assert.ok(whole(p), "the fourth is whole");
    // Closing the tab on show shows its neighbour, in view.
    await click(closeOf(p.tabs()[3]));
    await settle(40);
    assert.equal(titleOf(p.selected()), "e.example");
    assert.ok(whole(p));
    assert.equal(moved, 0, "never scrollIntoView, which would move the pane around the strip");
  } finally {
    proto.getBoundingClientRect = was;
    proto.scrollIntoView = intoView;
  }
});

test("the strip says which edge has tabs beyond it, as it is scrolled, and nothing when every tab is in view", async () => {
  const p = await pane({
    listed: false,
    tabs: ["a", "b", "c"].map((id) => agentTab(id, "root", `https://${id}.example/`)),
  });
  const list = p.q(".br-tabs");
  Object.defineProperty(list, "clientWidth", { configurable: true, value: 200 });
  const width = (value) =>
    Object.defineProperty(list, "scrollWidth", { configurable: true, value });
  const scroll = (left) => {
    list.scrollLeft = left;
    list.dispatchEvent(new window.Event("scroll"));
    return list.dataset.cut;
  };
  width(200);
  assert.equal(scroll(0), undefined);
  width(208);
  assert.equal(scroll(0), undefined, "only the strip's own padding is out of view");
  assert.equal(scroll(8), undefined);
  width(500);
  assert.equal(scroll(0), "end");
  assert.equal(scroll(120), "both");
  assert.equal(scroll(300), "start");
});

test("a title reads from its own start, and × is on the tab on show, or under the pointer or the keyboard, with 24 px to aim at", () => {
  const css = readFileSync(`${desktopRoot}/renderer/src/mac/styles/03-browser.css`, "utf8");
  const rule = (selector) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, selector);
    return css.slice(at, css.indexOf("}", at));
  };
  assert.match(rule(".br-tab-title"), /unicode-bidi: plaintext;[\s\S]*text-align: start;/);
  assert.match(rule(".br-tab-close"), /display: none;/);
  assert.match(rule('.br-tab[aria-selected="true"] .br-tab-close'), /display: inline-flex;/);
  assert.match(rule(".br-tab-close::before"), /inset: -3px;/);
  assert.match(
    css,
    /@container \(min-width: 82px\) \{\s*\.br-tab:hover \.br-tab-close,\s*\.br-tab:focus-within \.br-tab-close\s*\{\s*display: inline-flex;/,
  );
});

test("the tabs are one list in the order they opened, whoever opened them and whenever they were said; closing and keys follow what is drawn", async () => {
  const p = await pane({
    tabs: [
      agentTab("b", "root", "https://b.example/", { opened: 30 }),
      { ...userTab("root", "https://example.com/"), opened: 20 },
      agentTab("a", "root", "https://a.example/", { opened: 10 }),
    ],
  });
  assert.deepEqual(ids(p), ["a.example", "example.com", "b.example"]);
  // The keys walk the tabs as they are drawn.
  await click(p.tabs()[1]);
  await key(p.tabs()[1], "ArrowLeft");
  assert.equal(titleOf(p.selected()), "a.example");
  await key(p.selected(), "End");
  assert.equal(titleOf(p.selected()), "b.example");
  // Closing the one in the middle shows the tab to its right, as the strip is drawn.
  await click(p.tabs()[1]);
  await click(closeOf(p.tabs()[1]));
  await settle(30);
  assert.deepEqual(ids(p), ["a.example", "b.example"]);
  assert.deepEqual(shownAt(p), ["root", idOf("b")]);
  // Their next is the newest: last.
  await p.event({ ...userTab("root", "https://example.com/again", "next"), opened: 40 });
  assert.deepEqual(ids(p), ["a.example", "b.example", "example.com"]);
});

/* ---------- Closing an agent's tab ---------- */

const closeOf = (tab) => tab.querySelector(".br-tab-close");
const closers = (p) => p.tabs().map((tab) => closeOf(tab)?.getAttribute("aria-label") ?? null);

test("every tab has a × named for its title, whether an agent works in it or not; so has the person's tab, empty or not", async () => {
  const p = await pane({
    tabs: [
      agentTab("a", "root", "https://a.example/", { busy: true }),
      agentTab("b", "root", "https://b.example/"),
      agentTab("c", "root", "https://c.example/", { stopped: true }),
    ],
  });
  assert.deepEqual(closers(p), [
    "Close New tab",
    "Close a.example",
    "Close b.example",
    "Close c.example",
  ]);
  // Their own tab has one with a page, too.
  await p.event(userTab("root", "https://example.com/"));
  assert.equal(closers(p)[0], "Close example.com");
});

test("× closes the agent's tab for its owner without choosing it or stopping the agent; what was kept for it goes, and the person's tab is shown", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("a", "root", "https://a.example/", { busy: true }),
      agentTab("b", "root", "https://b.example/"),
    ],
  });
  // On a tab that is not on show, × closes it and leaves what is shown alone.
  await click(closeOf(p.tabs()[2]));
  assert.deepEqual(p.called("close"), [["close", "root", idOf("b")]]);
  assert.deepEqual(ids(p), ["example.com", "a.example"]);
  assert.equal(titleOf(p.selected()), "example.com", "the × did not choose a tab");
  // On the tab on show (it drives, and the strip with Stop is up): the person's tab is shown, and the agent is not stopped.
  await click(p.tabs()[1]);
  assert.match(p.strip(), /An agent · /);
  await click(closeOf(p.tabs()[1]));
  assert.deepEqual(p.called("close").at(-1), ["close", "root", idOf("a")]);
  assert.deepEqual(ids(p), ["example.com"]);
  assert.equal(titleOf(p.selected()), "example.com");
  assert.equal(p.strip(), null);
  assert.deepEqual(p.stops, [], "closing never stops the agent");
  assert.deepEqual(p.called("nav"), []);
  assert.equal(p.called("close").length, 2, "and nothing but those two closes was sent");
  // What the main process says of it now (it closed) changes nothing.
  await p.emit(gone("a"));
  assert.deepEqual(ids(p), ["example.com"]);
});

test("Delete and Backspace on a focused tab close it, and the keyboard goes to the tab on show", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("a", "root", "https://a.example/"),
      agentTab("b", "root", "https://b.example/", { busy: true }),
    ],
  });
  p.tabs()[1].focus();
  await key(dom.document.activeElement, "Delete");
  assert.deepEqual(p.called("close"), [["close", "root", idOf("a")]]);
  assert.deepEqual(ids(p), ["example.com", "b.example"]);
  await settle(40);
  is(dom.document.activeElement, p.selected(), "the keyboard is on the tab on show");
  p.tabs()[1].focus();
  await key(dom.document.activeElement, "Backspace");
  assert.deepEqual(p.called("close").at(-1), ["close", "root", idOf("b")]);
  assert.deepEqual(ids(p), ["example.com"]);
  // The person's own tab closes the same way, and is not listed after it: only "+" is left.
  p.tabs()[0].focus();
  await key(dom.document.activeElement, "Delete");
  assert.deepEqual(p.called("close").at(-1), ["close", "root", idOf("you")]);
  assert.deepEqual(ids(p), []);
  // An empty tab closes the same way.
  await p.event(userTab("root", "", "next"));
  assert.deepEqual(ids(p), ["New tab"]);
  p.tabs()[0].focus();
  await key(dom.document.activeElement, "Delete");
  assert.deepEqual(ids(p), []);
  assert.equal(p.called("close").length, 4, "and the close of the empty one is sent too");
});

test("Delete held down, or pressed with a modifier, closes nothing more than a plain first press does", async () => {
  const press = (element, init) =>
    run(() =>
      element.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "Delete",
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      ),
    );
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("a", "root", "https://a.example/"),
      agentTab("b", "root", "https://b.example/"),
    ],
  });
  p.tabs()[1].focus();
  for (const init of [
    { repeat: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { shiftKey: true },
  ])
    await press(p.tabs()[1], init);
  assert.deepEqual(p.called("close"), [], "none of those closes a tab");
  // One plain press closes the agent's tab, and the keys that follow while it is held do not close the tab the keyboard moves to.
  await press(p.tabs()[1], {});
  assert.deepEqual(p.called("close"), [["close", "root", idOf("a")]]);
  await settle(40);
  is(dom.document.activeElement, p.selected());
  for (let i = 0; i < 3; i++) await press(dom.document.activeElement, { repeat: true });
  assert.equal(p.called("close").length, 1, "the person's own tab was not closed by the repeats");
});

test('the person\'s own tab closes with the keyboard where it was: on the "+", the only control left of the tab strip, though the × that had it is gone', async () => {
  const p = await pane({ tabs: [userTab("root", "https://example.com/")] });
  closeOf(p.tabs()[0]).focus();
  is(dom.document.activeElement, closeOf(p.tabs()[0]));
  await click(closeOf(p.tabs()[0]));
  await settle(40);
  assert.deepEqual(p.called("close"), [["close", "root", idOf("you")]]);
  assert.deepEqual(ids(p), [], 'the tab is not listed after it: no tabs, and "+"');
  is(dom.document.activeElement, p.button("New Tab"), 'and the keyboard is on the "+"');
});

test("an agent whose tab the person closed opens another: it is listed, and does not take the view from a tab they have", async () => {
  const p = await pane({ tabs: [agentTab("a", "root", "https://a.example/", { busy: true })] });
  assert.equal(titleOf(p.selected()), "a.example");
  await click(closeOf(p.tabs()[1]));
  assert.deepEqual(ids(p), ["New tab"]);
  // News of the closed tab that was on its way: not listed, the strip unchanged.
  await p.event(agentTab("a", "root", "", { busy: true }));
  assert.equal(p.tabs().length, 1);
  assert.equal(p.strip(), null);
  await p.event(agentTab("a", "root", "https://a.example/again", { busy: true, tab: "a2" }));
  assert.deepEqual(ids(p), ["New tab", "a.example"]);
  assert.equal(titleOf(p.selected()), "New tab", "not shown for them");
  assert.equal(p.strip(), null);
  await click(p.tabs()[1]);
  assert.equal(titleOf(p.selected()), "a.example");
  await click(p.tabs()[0]);
  assert.equal(titleOf(p.selected()), "New tab");
});

test("what was kept for a closed tab goes with it: its notice and its typed address", async () => {
  const p = await pane({
    tabs: [agentTab("a", "root", "https://a.example/", { stopped: true })],
    still: "data:image/png;base64,AAAA",
  });
  await click(p.tabs()[1]);
  await p.emit({
    type: "notice",
    chatId: "root",
    tabId: idOf("a"),
    kind: "saved",
    text: "Saved “setup.dmg” to Downloads.",
  });
  assert.equal(p.notice(), "Saved “setup.dmg” to Downloads.");
  await click(p.field());
  await type(p.input(), "typed.example");
  await click(closeOf(p.tabs()[1]));
  assert.equal(p.notice(), null);
  is(p.input(), null, "the typed address went with the tab");
  // Its agent's next tab: none of it is there.
  await p.event(agentTab("a", "root", "https://a.example/again", { stopped: true, tab: "a2" }));
  await click(p.tabs()[1]);
  assert.equal(p.notice(), null);
  is(p.input(), null);
});

/* ---------- The address ---------- */

test("an agent's address is the person's at any time: driving, stopped, chosen or only shown, and so are Back, Forward and Reload", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("agent-chat", "root", "https://acme.com/calendar", {
        busy: true,
        canGoForward: true,
      }),
    ],
  });
  await click(p.tabs()[1]);
  assert.equal(p.field().disabled, false, "driving: the field takes the keyboard");
  assert.equal(
    p.field().getAttribute("title"),
    "https://acme.com/calendar",
    "and says no reason it cannot",
  );
  for (const label of ["Back", "Forward", "Reload"])
    assert.equal(p.button(label).disabled, false, label);
  await click(p.field());
  await type(p.input(), "next.example");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "next.example", idOf("agent-chat")]]);
  // The buttons and the menu bar reach the tab while the agent drives it, with no Stop first.
  await click(p.button("Back"));
  await click(p.button("Forward"));
  await click(p.button("Reload"));
  await p.command("reload");
  assert.deepEqual(p.called("nav"), [
    ["nav", "root", "back", idOf("agent-chat")],
    ["nav", "root", "forward", idOf("agent-chat")],
    ["nav", "root", "reload", idOf("agent-chat")],
    ["nav", "root", "reload", idOf("agent-chat")],
  ]);
  // After Stop it is the same.
  await click(p.button("Stop"));
  await run(() => p.stops[0].resolve());
  assert.equal(p.field().disabled, false);
  assert.equal(p.button("Reload").disabled, false);
});

test("an address typed for an agent's tab that has closed says so, where the person is looking", async () => {
  const stopped = () => agentTab("agent-chat", "root", "https://acme.com/", { stopped: true });
  const typeAddress = async (p) => {
    await click(p.tabs()[1]);
    await click(p.field());
    await type(p.input(), "next.example");
    await key(p.input(), "Enter");
  };
  // The tab is still there when the answer comes.
  const p = await pane({
    tabs: [userTab("root", "https://example.com/"), stopped()],
    goResult: { ok: false, reason: "closed" },
  });
  await typeAddress(p);
  assert.deepEqual(p.called("go"), [["go", "root", "next.example", idOf("agent-chat")]]);
  assert.equal(p.notice(), "That tab has closed.");
  // It closed first: the tab is gone from the pane, and the notice is on the tab now on show.
  const late = await pane({ tabs: [userTab("root", "https://example.com/"), stopped()] });
  let answer;
  late.api.go = () => new Promise((resolve) => (answer = resolve));
  await typeAddress(late);
  await late.emit(gone("agent-chat"));
  assert.equal(late.tabs().length, 1, "the agent's tab is gone");
  await run(() => answer({ ok: false, reason: "closed" }));
  assert.equal(late.notice(), "That tab has closed.");
  assert.equal(titleOf(late.selected()), "example.com");
  // An address that went through says nothing.
  const fine = await pane({ tabs: [userTab("root", "https://example.com/"), stopped()] });
  await typeAddress(fine);
  assert.equal(fine.notice(), null);
});

test("Reload on a tab that gave its page up, with every place held by a chat that works, says so; from its button and from the menu bar", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { evicted: true, page: "empty" })],
    navResult: "busy",
    still: null,
  });
  await click(p.tabs()[1]);
  await settle(30);
  await click(p.q(".br-notice-action"));
  await settle(30);
  assert.deepEqual(p.called("nav"), [["nav", "root", "reload", idOf("agent-chat")]]);
  // Under the notice that says the page was closed, which stays.
  assert.deepEqual(
    [...p.root.querySelectorAll(".br-notice")].map((strip) => strip.textContent.trim()),
    [
      "That page was closed to save memory.Reload",
      "Every browser tab is in use. Try again in a moment.",
    ],
  );
  // The menu bar's Reload says it too.
  const again = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { evicted: true, page: "empty" })],
    navResult: "busy",
  });
  await click(again.tabs()[1]);
  await again.command("reload");
  await settle(30);
  assert.equal(
    [...again.root.querySelectorAll(".br-notice")].at(-1).textContent.trim(),
    "Every browser tab is in use. Try again in a moment.",
  );
});

test("an address typed in a tab that has no room to load says so, where the person is looking", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("agent-chat", "root", "https://acme.com/", { stopped: true }),
    ],
    goResult: { ok: false, reason: "busy" },
  });
  await click(p.tabs()[1]);
  await click(p.field());
  await type(p.input(), "next.example");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "next.example", idOf("agent-chat")]]);
  assert.equal(p.notice(), "Every browser tab is in use. Try again in a moment.");
  assert.equal(titleOf(p.selected()), "acme.com", "the tab stays on show");
  // A tab that gave its page up shows the notice that says so, and this one under it.
  const closed = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { evicted: true, page: "empty" })],
    goResult: { ok: false, reason: "busy" },
  });
  await click(closed.tabs()[1]);
  await click(closed.field());
  await type(closed.input(), "next.example");
  await key(closed.input(), "Enter");
  await settle(30);
  assert.equal(
    [...closed.root.querySelectorAll(".br-notice")].at(-1).textContent.trim(),
    "Every browser tab is in use. Try again in a moment.",
  );
});

test("an agent's tab that was only shown for the person takes their typing without being chosen first, and stays on show when they are done", async () => {
  const p = await pane({
    listed: false,
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  await settle(30);
  assert.equal(titleOf(p.selected()), "acme.com");
  assert.equal(p.field().disabled, false);
  await click(p.field());
  await type(p.input(), "next.example");
  // Another agent starts driving meanwhile: the view does not move from under the text, nor when the typing ends.
  await p.event(agentTab("other", "root", "https://other.example/", { busy: true }));
  await settle(30);
  is(dom.document.activeElement, p.input());
  assert.equal(titleOf(p.selected()), "acme.com");
  await key(p.input(), "Escape");
  await settle(30);
  assert.equal(titleOf(p.selected()), "acme.com");
});

test("Open Location edits the address of the tab on show, an agent's too, and the tab stays on show", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/mine"),
      agentTab("agent-chat", "root", "https://acme.com/theirs", { busy: true }),
    ],
  });
  await click(p.tabs()[1]);
  assert.equal(titleOf(p.selected()), "acme.com");
  await p.again({ locationRequest: 1 });
  assert.equal(titleOf(p.selected()), "acme.com", "the agent's tab is still on show");
  is(dom.document.activeElement, p.input());
  assert.equal(p.input().value, "https://acme.com/theirs");
  await type(p.input(), "typed.example");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "typed.example", idOf("agent-chat")]]);
  assert.match(p.strip(), /An agent · /, "the strip is theirs to read and Stop");
  // On their own tab it is theirs as it was.
  await click(p.tabs()[0]);
  await p.again({ locationRequest: 2 });
  assert.equal(p.input().value, "https://example.com/mine");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go").at(-1), ["go", "root", "https://example.com/mine", idOf("you")]);
});

test("the empty field of a driven tab is a button that edits, as in any tab", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "", { busy: true, page: "loading", url: "" })],
  });
  await click(p.q("button.br-ph"));
  assert.notEqual(p.input(), null, "an input");
});

/* ---------- The address keeps what is typed when a page takes the keyboard ---------- */

/** Whether the app's page has the keyboard, as `document.hasFocus()` says: a page of the Browser that takes it leaves this false. */
const pageFocus = (value) =>
  Object.defineProperty(dom.document, "hasFocus", { value: () => value, configurable: true });
afterEach(() => void delete dom.document.hasFocus);
const caret = (input) => [input.selectionStart, input.selectionEnd];

test("the address is selected whole when the field first takes the keyboard, and not again when a page that took it gives it back", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/calendar", { busy: true })],
  });
  await click(p.tabs()[1]);
  await click(p.field());
  const input = p.input();
  assert.deepEqual(caret(input), [0, "https://acme.com/calendar".length], "selected, to type over");
  await type(input, "next.example/a");
  const typed = caret(input);
  // The agent's page takes the keyboard (the app's page is not the one that has it), and gives it back a moment later.
  pageFocus(false);
  await run(() => input.blur());
  is(p.input(), input, "the address is still being typed");
  assert.equal(input.value, "next.example/a");
  pageFocus(true);
  await run(() => input.focus());
  is(p.input(), input);
  assert.deepEqual(
    caret(input),
    typed,
    "not selected again: the next key does not replace what was typed",
  );
  assert.equal(input.value, "next.example/a");
  // A new edit selects it again.
  await key(input, "Escape");
  await click(p.field());
  assert.deepEqual(caret(p.input()), [0, "https://acme.com/calendar".length]);
});

test("leaving the field for somewhere else in the app ends the edit, as it did; a page that takes the keyboard does not", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/calendar", { busy: true })],
  });
  await click(p.tabs()[1]);
  await click(p.field());
  pageFocus(false);
  await run(() => p.input().blur());
  assert.notEqual(p.input(), null, "the keyboard went to a page");
  pageFocus(true);
  await run(() => p.input().focus());
  await run(() => p.input().blur());
  is(p.input(), null, "the keyboard went to another part of the app");
});

test("the pane says to the main process when an address is being typed, so it can give the keyboard back", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/calendar", { busy: true })],
  });
  await click(p.tabs()[1]);
  await settle(30);
  const editing = () => p.called("viewport").findLast(([, payload]) => payload.rect)[1].editing;
  assert.equal(editing(), false, "nothing is being typed");
  await click(p.field());
  await settle(30);
  assert.equal(editing(), true);
  await key(p.input(), "Escape");
  await settle(30);
  assert.equal(editing(), false);
  await click(p.field());
  await type(p.input(), "next.example");
  await key(p.input(), "Enter");
  await settle(30);
  assert.equal(editing(), false, "Return ends it");
});

test("the person pressing in the page ends the edit, for the tab that was pressed and not another", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/calendar", { busy: true })],
  });
  await click(p.tabs()[1]);
  await click(p.field());
  await p.emit({ type: "pressed", chatId: "root", tabId: idOf("other") });
  await p.emit({ type: "pressed", chatId: "other-chat", tabId: idOf("agent-chat") });
  assert.notEqual(p.input(), null, "a press in another tab's page is nothing to this field");
  await p.emit({ type: "pressed", chatId: "root", tabId: idOf("agent-chat") });
  is(p.input(), null);
});

/* ---------- Nothing changes a tab the person may not steer ---------- */

/** The page states with buttons of their own, as the main process describes them for a tab. */
const pageStates = [
  ["failed", { page: "failed" }, ["Try Again"], true],
  ["offline", { page: "failed" }, ["Try Again"], false],
  ["certificate", { page: "certificate", security: "certificate" }, ["Go Back"], true],
  [
    "blocked",
    { page: "blocked", url: "file:///Users/me/a.html", scheme: "file:" },
    ["Go Back"],
    true,
  ],
];
const online = (value) =>
  Object.defineProperty(globalThis.navigator, "onLine", { value, configurable: true });
/** Calls that change the agent's tab. */
const changes = (p) =>
  ["nav", "go", "open"]
    .flatMap((name) => p.called(name))
    .filter((call) => call.includes(idOf("agent-chat")));

for (const [name, extra, buttonsOf, isOnline] of pageStates) {
  const driven = () => {
    online(isOnline);
    return pane({
      tabs: [agentTab("agent-chat", "root", "https://acme.com/calendar", { busy: true, ...extra })],
    });
  };
  test(`an agent's ${name} page: its buttons work while the agent drives, with no reason given for refusing them`, async () => {
    const p = await driven();
    const opened = [];
    window.jai.openLinkWith = async (...args) => void opened.push(args);
    for (const label of buttonsOf) {
      assert.equal(p.button(label).disabled, false, label);
      assert.equal(p.button(label).getAttribute("title"), null, "no tooltip about who drives");
    }
    // The address, in another browser, as before.
    if (p.button("Open With Safari")) {
      await click(p.button("Open With Safari"));
      assert.equal(opened.length, 1);
      assert.equal(opened[0][1], "safari");
    }
    // The first button does what it does in the person's own tab: Try Again reloads, Go Back leaves the page.
    await click(p.button(buttonsOf[0]));
    assert.deepEqual(changes(p), [
      ["nav", "root", buttonsOf[0] === "Try Again" ? "reload" : "dismiss", idOf("agent-chat")],
    ]);
  });
}

test("an agent's error page buttons work whatever the agent is doing and whether or not the person chose the tab", async () => {
  online(true);
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true, page: "failed" })],
  });
  assert.equal(p.button("Try Again").disabled, false, "driving, and only shown for them");
  await click(p.button("Try Again"));
  assert.deepEqual(p.called("nav"), [["nav", "root", "reload", idOf("agent-chat")]]);
  await p.event(
    agentTab("agent-chat", "root", "file:///a.html", {
      stopped: true,
      page: "blocked",
      scheme: "file:",
    }),
  );
  await click(p.button("Go Back"));
  assert.deepEqual(p.called("nav")[1], ["nav", "root", "dismiss", idOf("agent-chat")]);
});

test("the person's own error page buttons work as they always did", async () => {
  online(true);
  const p = await pane({
    tabs: [{ ...userTab("root", "https://example.com/"), page: "failed" }],
  });
  await click(p.button("Try Again"));
  assert.deepEqual(p.called("nav"), [["nav", "root", "reload", idOf("you")]]);
});

/* ---------- What the pane asks of the main process ---------- */

test("every call about a tab names the pane's chat and the tab on show", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("agent-chat", "root", "https://acme.com/", { busy: true }),
    ],
  });
  await settle(40);
  const shown = () =>
    p
      .called("viewport")
      .map((call) => call[1])
      .filter((v) => v.chatId !== null);
  assert.deepEqual([shown().at(-1).chatId, shown().at(-1).tabId], ["root", idOf("you")]);
  // Menu-bar commands go to the tab on show.
  await p.command("back");
  await p.command("reload");
  assert.deepEqual(p.called("nav"), [
    ["nav", "root", "back", idOf("you")],
    ["nav", "root", "reload", idOf("you")],
  ]);
  // A tab an agent works in: the same chat, that tab. The person's commands reach it as they reach any.
  await click(p.tabs()[1]);
  await settle(40);
  assert.deepEqual([shown().at(-1).chatId, shown().at(-1).tabId], ["root", idOf("agent-chat")]);
  await p.command("reload");
  await click(p.button("Stop"));
  await run(() => p.stops[0].resolve());
  await p.command("back");
  assert.deepEqual(p.called("nav").slice(2), [
    ["nav", "root", "reload", idOf("agent-chat")],
    ["nav", "root", "back", idOf("agent-chat")],
  ]);
  // The address, the menu and the still of that tab, too.
  await click(p.field());
  await type(p.input(), "x.example");
  await key(p.input(), "Enter");
  await click(p.button("More"));
  assert.deepEqual(p.called("go"), [["go", "root", "x.example", idOf("agent-chat")]]);
  assert.equal(p.called("menu")[0][1], "root");
  assert.equal(p.called("menu")[0][3], idOf("agent-chat"));
  assert.equal(
    p.calls.some((call) => JSON.stringify(call).includes("owner")),
    false,
    "no call says whose a tab is",
  );
});

test("a notice shows only for a tab this pane lists, in that tab", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  const notice = (chatId, name, text) =>
    p.emit({ type: "notice", chatId, tabId: idOf(name), kind: "popup", text });
  await notice("other", "someone-elses", "From another chat");
  await notice("other", "agent-chat", "Another chat's, with this tab's id");
  assert.equal(p.notice(), null);
  await notice("root", "agent-chat", "A pop-up from acme.com opened in this tab.");
  assert.equal(p.notice(), "A pop-up from acme.com opened in this tab.");
  // A tab this pane did not list when the notice came does not have it later.
  await notice("root", "late-agent", "Said before it was here");
  await p.event(agentTab("late-agent", "root", "https://late.example/", { busy: true }));
  await click(p.tabs()[2]);
  assert.equal(titleOf(p.selected()), "late.example");
  assert.equal(p.notice(), null);
  await click(p.tabs()[0]);
  assert.equal(p.notice(), null, "a notice stays with its tab");
  await notice("root", "you", "Saved “setup.dmg” to Downloads.");
  assert.equal(p.notice(), "Saved “setup.dmg” to Downloads.");
  await click(p.tabs()[1]);
  assert.equal(p.notice(), "A pop-up from acme.com opened in this tab.");
});

test("a saved download is a plain notice, and one that could not be downloaded is a warning", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  const say = (kind, text) =>
    p.emit({ type: "notice", chatId: "root", tabId: idOf("agent-chat"), kind, text });
  await say("saved", "Saved “setup.dmg” to Downloads.");
  assert.deepEqual([p.notice(), p.noticeTone()], ["Saved “setup.dmg” to Downloads.", "info"]);
  await say("download", "“big.zip” couldn’t be downloaded.");
  assert.deepEqual([p.notice(), p.noticeTone()], ["“big.zip” couldn’t be downloaded.", "warn"]);
});

test("what the manager says when an agent is at work where the person pressed a file chooser is a notice of that agent's tab, in the strip, and ends like any other", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { busy: true })],
  });
  const text = "An agent is using this page. Try again in a moment.";
  await p.emit({ type: "notice", chatId: "root", tabId: idOf("agent-chat"), kind: "busy", text });
  assert.equal(p.notice(), text);
  // Not for the person's own tab of the same chat, nor for another chat's agent.
  await p.emit({ type: "notice", chatId: "root", tabId: idOf("you"), kind: "busy", text: "x" });
  await p.emit({
    type: "notice",
    chatId: "root",
    tabId: idOf("someone-else"),
    kind: "busy",
    text: "y",
  });
  assert.equal(p.notice(), text);
});

async function unmount() {
  await mounted.splice(mounted.length - 1, 1)[0].unmount();
}

/* ---------- A page's alert and confirm: JAI's card over the person's tab ---------- */

const GUARD = 400;
const pastGuard = () => settle(GUARD + 60);
const dialog = (id, extra = {}) => ({
  id,
  type: "confirm",
  source: { host: "ferries.example" },
  message: "Remove the 08:30 sailing?",
  repeat: false,
  ...extra,
});
const asks = (p, id, extra = {}, chatId = "root") =>
  p.emit({ type: "dialog", chatId, tabId: idOf("you"), dialog: dialog(id, extra) });
const closes = (p, id) => p.emit({ type: "dialog-closed", chatId: "root", tabId: idOf("you"), id });
const card = (p) => p.q("[data-page-dialog]");
/** Each answer, less the tab it was for (the person's, in all of these). */
const lessTab = ([chatId, tabId, ...rest]) => (assert.equal(tabId, idOf("you")), [chatId, ...rest]);
const answers = (p) => p.called("answerDialog").map((call) => lessTab(call.slice(1)));
/** What the pane answered quietly itself (an app modal over the page): its own call, which is never the person's answer. */
const quiets = (p) => p.called("answerDialogQuietly").map((call) => lessTab(call.slice(1)));
/** The person's own tab, open on a page. */
const person = (extra = {}) =>
  pane({ tabs: [userTab("root", "https://ferries.example/")], ...extra });
/** An element somewhere in the document that something else of the app would draw there. */
const appends = (html, box) => {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const element = holder.firstElementChild;
  if (box) element.getBoundingClientRect = () => box;
  document.body.appendChild(element);
  appended.push(element);
  return () => element.remove();
};
const lastCover = (p) => p.called("viewport").at(-1)[1].cover;

test("a page's dialog is a card over the person's tab: the origin speaks first, the message is the page's words as text", async () => {
  const p = await person();
  assert.ok(!card(p), "no card without a dialog");
  await asks(p, "d1", {
    source: { host: "ferries.example", insecure: true },
    message: "Remove <b>the</b> sailing?\nSecond line",
  });
  assert.ok(card(p), "drawn");
  assert.equal(card(p).getAttribute("role"), "alertdialog");
  assert.equal(card(p).getAttribute("aria-modal"), "true");
  assert.equal(
    p.q(".br-dlg-head h2").textContent.replace(/\s+/g, " ").trim(),
    "http://ferries.example says",
  );
  assert.match(card(p).textContent, /Not Secure/);
  const message = p.q(".br-dlg-msg");
  assert.equal(message.textContent, "Remove <b>the</b> sailing?\nSecond line", "markup is text");
  assert.ok(!message.querySelector("b"));
  assert.equal(p.q(".br-pane").getAttribute("data-page"), "still", "the page is a still behind it");
  assert.ok(p.q(".br-still-veil"), "with the scrim over the page area");
  assert.deepEqual(p.button("OK") && [p.button("OK").textContent, Boolean(p.button("Cancel"))], [
    "OK",
    true,
  ]);
});

test("a frame of another site, an opaque origin and an alert are titled and drawn as the design says", async () => {
  const p = await person();
  await asks(p, "d1", {
    source: { host: "departures.example", embedded: true },
    type: "alert",
    message: "Hi",
  });
  assert.equal(
    p.q(".br-dlg-head h2").textContent.replace(/\s+/g, " ").trim(),
    "An embedded page at departures.example says",
  );
  assert.ok(!p.button("Cancel"), "an alert has only OK");
  await closes(p, "d1");
  await asks(p, "d2", { source: { embedded: true }, message: "" });
  assert.equal(
    p.q(".br-dlg-head h2").textContent.replace(/\s+/g, " ").trim(),
    "An embedded page on this page says",
  );
  assert.equal(p.q(".br-dlg-none").textContent, "No message");
});

test("OK, Cancel, Return and Esc each send exactly one answer; Esc answers an alert as OK and a confirm as Cancel; ⌘. answers nothing", async () => {
  // OK
  let p = await person();
  await asks(p, "d1");
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
  assert.ok(!card(p), "the card goes with the answer");
  await click(p.button("OK") ?? p.root);
  assert.equal(answers(p).length, 1);
  await mounted.pop().unmount();

  // Cancel
  p = await person();
  await asks(p, "d1");
  await pastGuard();
  await click(p.button("Cancel"));
  assert.deepEqual(answers(p), [["root", "d1", false, false]]);
  await mounted.pop().unmount();

  // Return, anywhere in the card but on a button
  p = await person();
  await asks(p, "d1");
  await pastGuard();
  await key(p.q(".br-dlg-msg") ?? card(p), "Enter");
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
  await mounted.pop().unmount();

  // Esc: a confirm is Cancel, an alert is OK
  p = await person();
  await asks(p, "d1");
  await pastGuard();
  await key(card(p), "Escape");
  assert.deepEqual(answers(p), [["root", "d1", false, false]]);
  await asks(p, "d2", { type: "alert", message: "Saved." });
  await pastGuard();
  await key(card(p), "Escape");
  assert.deepEqual(answers(p).at(-1), ["root", "d2", true, false]);
  assert.equal(answers(p).length, 2);
  await mounted.pop().unmount();

  // ⌘. is Stop Loading in the menu bar, not an answer; neither is any other key
  p = await person();
  await asks(p, "d1");
  await pastGuard();
  await run(() =>
    card(p).dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: ".",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await key(card(p), "a");
  await key(card(p), "Tab");
  assert.deepEqual(answers(p), []);
  assert.ok(card(p), "still up");
});

test("a held or repeating key never answers", async () => {
  const p = await person();
  await asks(p, "d1");
  await pastGuard();
  for (const keyName of ["Enter", "Escape"])
    await run(() =>
      card(p).dispatchEvent(
        new window.KeyboardEvent("keydown", {
          key: keyName,
          repeat: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  assert.deepEqual(answers(p), []);
});

test("the first moment: a click or Return within 400 ms sends nothing, Esc still answers, and the same input after it sends one answer", async () => {
  const p = await person();
  await asks(p, "d1");
  await click(p.button("OK"));
  await click(p.button("Cancel"));
  await key(card(p), "Enter");
  await key(p.q(".br-dlg-msg") ?? card(p), "Enter");
  assert.deepEqual(answers(p), [], "nothing within the first moment");
  assert.ok(card(p), "and the card is still up");
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);

  // Esc is a key that dismisses: it is not held back.
  const q = await person();
  await asks(q, "d1");
  await key(card(q), "Escape");
  assert.deepEqual(answers(q), [["root", "d1", false, false]]);
});

test("a dialog that arrives while an address is being typed leaves the keyboard and the text in the field, and Return there opens it", async () => {
  const p = await person();
  await click(p.field());
  const input = p.input();
  await type(input, "next.exam");
  await asks(p, "d1");
  assert.ok(card(p), "the card is up");
  is(p.input(), input, "the address is still being typed");
  is(document.activeElement, input, "and has the keyboard");
  await type(input, "next.example");
  await pastGuard();
  await key(input, "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "next.example", idOf("you")]]);
  assert.deepEqual(answers(p), [], "Return was the address's, not the card's");
});

test("a half-typed address stays when its window is in the background and a dialog arrives", async () => {
  const p = await person();
  await click(p.field());
  const input = p.input();
  await type(input, "next.exam");
  pageFocus(false);
  await asks(p, "d1");
  is(document.activeElement, input);
  pageFocus(true);
  assert.equal(p.input().value, "next.exam");
});

test("Escape ends the typing, not the dialog, and the card then takes the keyboard with a first moment of its own", async () => {
  const p = await person();
  await click(p.field());
  await type(p.input(), "next.exam");
  await asks(p, "d1");
  await pastGuard();
  await key(p.input(), "Escape");
  await settle(10);
  is(p.input(), null, "the typing ended");
  assert.deepEqual(answers(p), [], "and nothing was answered");
  is(document.activeElement, p.button("OK"), "OK has the keyboard");
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [], "not within its first moment");
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
});

/**
 * The keyboard moves as a browser moves it on a click or Tab: the field blurs and React draws and runs its effects at once, while nothing has
 * the keyboard, and a card that took it then would keep it (Chromium drops the rest of the move). Not inside act(), which would run the effects
 * only after the whole move.
 */
async function leaves(input, next) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    input.blur();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    assert.ok(!input.isConnected, "the typing has ended");
    is(document.activeElement, document.body, "the card has not taken the keyboard meanwhile");
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  }
  await run(() => next.focus());
}

test("leaving the address for another part of the app leaves the keyboard there: the card does not take it", async () => {
  const p = await person();
  appends('<textarea id="composer"></textarea>');
  const composer = document.getElementById("composer");
  await click(p.field());
  await asks(p, "d1");
  await pastGuard();
  await leaves(p.input(), composer);
  await settle(30);
  is(p.input(), null, "the typing ended");
  is(document.activeElement, composer);
});

test("a click on the card's own button straight from the address answers once, with that button", async () => {
  const cases = [
    ["Cancel", false],
    ["OK", true],
  ];
  for (const [name, accept] of cases) {
    const p = await person();
    await click(p.field());
    await asks(p, "d1");
    await pastGuard();
    const button = p.button(name);
    await leaves(p.input(), button);
    await settle(100);
    is(document.activeElement, button, `${name} keeps the keyboard`);
    await click(button);
    assert.deepEqual(answers(p), [["root", "d1", accept, false]], name);
    await mounted.pop().unmount();
  }
});

test("the address typed with a card up, then left: a second card that comes to the front meanwhile does not take the keyboard either", async () => {
  const p = await person();
  await asks(p, "d1");
  is(document.activeElement, p.button("OK"), "no typing: OK has the keyboard, as before");
  await asks(p, "d2", { message: "Two" });
  await click(p.field());
  const input = p.input();
  await type(input, "next.exam");
  await closes(p, "d1");
  assert.match(p.q(".br-dlg-msg").textContent, /Two/);
  is(p.input(), input);
  is(document.activeElement, input);
});

/** The composer, with the keyboard. */
const composing = async (html = '<textarea id="composer"></textarea>') => {
  appends(html);
  const composer = document.getElementById("composer");
  await run(() => composer.focus());
  is(document.activeElement, composer);
  return composer;
};

test("a dialog that arrives while the person types in the composer leaves the keyboard there, and what they type answers nothing", async () => {
  const p = await person();
  for (const html of ['<textarea id="composer"></textarea>', '<input id="composer">']) {
    const composer = await composing(html);
    await asks(p, "d1");
    assert.ok(card(p), "the card is up");
    is(document.activeElement, composer, html);
    await pastGuard();
    await key(composer, " ");
    await key(composer, "Enter");
    is(document.activeElement, composer);
    assert.deepEqual(answers(p), []);
    await closes(p, "d1");
    composer.remove();
  }
});

test("a dialog of a page that has the keyboard is a card that takes it, whatever field of the app had it before", async () => {
  const p = await person();
  await composing();
  await p.emit({
    type: "dialog",
    chatId: "root",
    tabId: idOf("you"),
    dialog: dialog("d1"),
    pageKeys: true,
  });
  is(document.activeElement, p.button("OK"));
});

test("a control of the app that takes no text has the keyboard: the card takes it, as before", async () => {
  const p = await person();
  await composing('<input id="composer" type="checkbox">');
  await asks(p, "d1");
  is(document.activeElement, p.button("OK"));
});

test("a queued dialog that comes forward while the person types in the composer leaves the keyboard there, though its page had it as it asked", async () => {
  const p = await person();
  await asks(p, "d1");
  await p.emit({
    type: "dialog",
    chatId: "root",
    tabId: idOf("you"),
    dialog: dialog("d2", { message: "Two" }),
    pageKeys: true,
  });
  const composer = await composing();
  await closes(p, "d1");
  assert.match(p.q(".br-dlg-msg").textContent, /Two/);
  is(document.activeElement, composer);
});

test("a Return still held down on a button of the card presses nothing", async () => {
  const p = await person();
  await asks(p, "d1");
  await pastGuard();
  const held = new window.KeyboardEvent("keydown", {
    key: "Enter",
    repeat: true,
    bubbles: true,
    cancelable: true,
  });
  await run(() => p.button("OK").dispatchEvent(held));
  assert.equal(held.defaultPrevented, true, "the button is not pressed by it");
  assert.deepEqual(answers(p), []);
});

test("a second card that comes after an answer has its own first moment: a double click cannot answer it", async () => {
  const p = await person();
  await asks(p, "d1", { type: "alert", message: "One" });
  await asks(p, "d2", { message: "Two" });
  await pastGuard();
  await click(p.button("OK"));
  await click(p.button("OK"));
  assert.deepEqual(
    answers(p),
    [["root", "d1", true, false]],
    "the second click met the second card's first moment",
  );
  assert.match(p.q(".br-dlg-msg").textContent, /Two/);
  await pastGuard();
  await click(p.button("Cancel"));
  assert.deepEqual(answers(p).at(-1), ["root", "d2", false, false]);
  assert.equal(answers(p).length, 2);
});

test("one card at a time, the first dialog first; the checkbox is offered from the second dialog and goes with the answer", async () => {
  const p = await person();
  await asks(p, "d1", { type: "alert", message: "First" });
  await asks(p, "d2", { message: "Second", repeat: true });
  assert.equal(p.root.querySelectorAll("[data-page-dialog]").length, 1);
  assert.match(p.q(".br-dlg-msg").textContent, /First/);
  assert.ok(!p.q(".br-dlg-check"), "none on the first dialog");
  await pastGuard();
  await click(p.button("OK"));
  assert.match(p.q(".br-dlg-msg").textContent, /Second/);
  const box = p.q(".br-dlg-check input");
  assert.ok(box, "offered from the second dialog");
  assert.match(p.q(".br-dlg-check").textContent, /Don’t allow more dialogs from this page/);
  await pastGuard();
  await click(box);
  await click(p.button("Cancel"));
  assert.deepEqual(answers(p).at(-1), ["root", "d2", false, true]);
});

test("the main process closing a dialog takes its card away, and an id that is not the card's changes nothing", async () => {
  const p = await person();
  await asks(p, "d1");
  await closes(p, "other");
  assert.ok(card(p));
  await closes(p, "d1");
  assert.ok(!card(p));
  assert.deepEqual(answers(p), [], "closed by the main process, nothing is sent back");
  await asks(p, "d2");
  await asks(p, "d3");
  await closes(p, "d2");
  assert.match(p.q(".br-dlg-msg").textContent, /Remove the 08:30/);
});

test("a dialog is drawn only over its own tab, while that is on show, whoever works in it; each tab has a queue of its own", async () => {
  const p = await person({
    tabs: [
      userTab("root", "https://ferries.example/"),
      agentTab("agent-chat", "root", "https://acme.com/calendar"),
    ],
  });
  await asks(p, "other", {}, "other-chat");
  assert.ok(!card(p), "another chat's");
  // A page in a tab an agent has been in asks: its card waits with its tab.
  await p.emit({
    type: "dialog",
    chatId: "root",
    tabId: idOf("agent-chat"),
    dialog: dialog("a1", { message: "Leave the calendar?" }),
  });
  assert.ok(!card(p), "not over the tab on show");
  await asks(p, "d1");
  assert.match(card(p).textContent, /Remove the 08:30/);
  await click(p.tabs()[1]);
  assert.match(card(p).textContent, /Leave the calendar/);
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(
    p.called("answerDialog"),
    [["answerDialog", "root", idOf("agent-chat"), "a1", true, false]],
    "answered for that tab",
  );
  assert.ok(!card(p));
  await click(p.tabs()[0]);
  assert.ok(card(p), "the other tab's is still held");
});

test("the pane reports what covers the page: the card, a toast or a menu over it, and an app modal", async () => {
  const p = await person();
  const area = p.q(".br-slot");
  area.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 400,
    bottom: 300,
    width: 400,
    height: 300,
  });
  await settle(40);
  assert.equal(lastCover(p), "none");
  // A popover over the page.
  const popover = appends('<div data-slot="popover-content"></div>', {
    left: 10,
    top: 10,
    right: 100,
    bottom: 50,
    width: 90,
    height: 40,
  });
  await settle(40);
  assert.equal(lastCover(p), "floating", "a popover over the page");
  popover();
  await settle(40);
  assert.equal(lastCover(p), "none");
  // A toast over the page.
  const toast = appends('<div class="undo-toast"></div>', {
    left: 10,
    top: 10,
    right: 100,
    bottom: 50,
    width: 90,
    height: 40,
  });
  await settle(40);
  assert.equal(lastCover(p), "floating", "a toast over the page");
  await asks(p, "d1");
  await settle(40);
  assert.equal(lastCover(p), "page-dialog", "only the card, and the toast it is above");
  toast();
  await settle(40);
  assert.equal(lastCover(p), "page-dialog", "while only the page dialog is open");
  const still = p.called("viewport").at(-1)[1].still;
  void still;
  // An app dialog.
  const modal = appends('<div data-slot="dialog-content"></div>');
  await settle(40);
  assert.equal(lastCover(p), "modal", "with an app dialog open");
  modal();
  await closes(p, "d1");
  await settle(40);
  assert.equal(lastCover(p), "none");
  // The page asked for a still the whole time the card was up: the view cannot stay over it.
  assert.ok(p.called("still").length >= 1, "a still of the page was requested");
});

test("a modal over the page is never the card itself: an app dialog is a modal, a [role=alertdialog] that is the card is not", async () => {
  const p = await person();
  await asks(p, "d1");
  await settle(40);
  assert.equal(lastCover(p), "page-dialog");
  for (const html of [
    '<div role="alertdialog"></div>',
    '<div data-slot="dialog-overlay"></div>',
    '<div data-slot="alert-dialog-overlay"></div>',
  ]) {
    const remove = appends(html);
    await settle(40);
    assert.equal(lastCover(p), "modal", html);
    remove();
  }
  await settle(40);
  assert.equal(lastCover(p), "page-dialog");
});

test("an app modal that opened in the same frame as the dialog: the page is answered quietly through the pane's own call, and no card is drawn", async () => {
  const p = await person();
  const remove = appends('<div data-slot="dialog-content"></div>');
  await asks(p, "d1");
  assert.ok(!card(p), "no card behind the modal");
  assert.deepEqual(quiets(p), [["root", "d1"]], "answered quietly, with no answer in it");
  assert.deepEqual(answers(p), [], "and never as the person's answer");
  assert.equal(p.store.getState().dialogs["user:root"]?.length ?? 0, 0, "gone from the store");
  remove();
  // The next dialog, with nothing open, is the person's.
  await asks(p, "d2");
  assert.ok(card(p));
  assert.equal(quiets(p).length, 1);
  assert.deepEqual(answers(p), []);
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(
    answers(p),
    [["root", "d2", true, false]],
    "the person's answer is the person's",
  );
  assert.equal(quiets(p).length, 1);
});

test("a queued dialog that reaches the front under an app modal is answered quietly the same way, and the person's answer to the one before it was theirs", async () => {
  const p = await person();
  await asks(p, "d1");
  await asks(p, "d2");
  await pastGuard();
  assert.equal(card(p).querySelector("h2") !== null, true, "d1 is the card");
  // An app modal opens while the card is up: nothing is sent for it, and the person cancels d1 (their own answer).
  const remove = appends('<div data-slot="dialog-content"></div>');
  await settle(40);
  assert.deepEqual([answers(p), quiets(p)], [[], []], "nothing is sent when the modal opens");
  await click(p.button("Cancel"));
  assert.deepEqual(
    answers(p),
    [["root", "d1", false, false]],
    "the person's Cancel is the person's form",
  );
  // d2 came to the front behind the modal: the pane's own quiet answer, and no card.
  await settle(40);
  assert.deepEqual(quiets(p), [["root", "d2"]]);
  assert.equal(answers(p).length, 1, "no second person's answer");
  assert.ok(!card(p), "no card behind the modal");
  remove();
});

test("a dialog the main process closes while an app modal is open lets the next queued one reach the front under it, and that one is answered quietly", async () => {
  const p = await person();
  await asks(p, "d1");
  await asks(p, "d2");
  await pastGuard();
  const remove = appends('<div data-slot="dialog-content"></div>');
  await settle(40);
  await closes(p, "d1");
  await settle(40);
  assert.deepEqual(quiets(p), [["root", "d2"]]);
  assert.deepEqual(answers(p), []);
  assert.ok(!card(p));
  remove();
});

test("the card before it was answered quietly under an app modal: the next card offers the checkbox only as long as the main process says it is not the page's first", async () => {
  const p = await person();
  const remove = appends('<div data-slot="dialog-content"></div>');
  // As the main process marks two dialogs of one page: the second follows the first, so it offers the checkbox.
  const quiet = p.api.answerDialogQuietly;
  p.api.answerDialogQuietly = async (...args) => {
    remove(); // the modal closes as the first is answered, so the second reaches the front with nothing over it
    return quiet(...args);
  };
  await run(() => {
    for (const [id, repeat] of [
      ["d1", false],
      ["d2", true],
    ])
      p.store.dispatch({
        type: "event",
        event: {
          type: "dialog",
          chatId: "root",
          tabId: idOf("you"),
          dialog: dialog(id, { repeat }),
        },
      });
  });
  await settle(40);
  assert.deepEqual(quiets(p), [["root", "d1"]]);
  assert.ok(card(p), "the second is the card");
  assert.ok(p.q(".br-dlg-check"), "marked as it was sent, until the main process says otherwise");
  // The main process took the first's ask back: the second is the first the person is asked.
  await p.emit({
    type: "dialog-repeat",
    chatId: "root",
    tabId: idOf("you"),
    id: "d2",
    repeat: false,
  });
  assert.ok(card(p), "the same card stays");
  assert.ok(!p.q(".br-dlg-check"), "and no longer offers the checkbox");
  assert.deepEqual(answers(p), []);
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d2", true, false]]);
});

test("an app modal that opens after the card is up leaves the dialog held: nothing is sent, and the answer later is one", async () => {
  const p = await person();
  await asks(p, "d1");
  await pastGuard();
  const remove = appends('<div data-slot="dialog-content"></div>');
  await settle(60);
  // The pane renders again for other reasons while the modal is open.
  await p.again({ newTabRequest: 0 });
  await p.again();
  assert.equal(lastCover(p), "modal");
  assert.deepEqual(answers(p), [], "no answer when the modal opens");
  assert.ok(card(p), "still held");
  remove();
  await settle(40);
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
});

test("a menu open when the dialog arrives: the card is drawn above it and takes the keyboard, and one answer is sent", async () => {
  const p = await person();
  const area = p.q(".br-slot");
  area.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 400,
    bottom: 300,
    width: 400,
    height: 300,
  });
  const remove = appends('<div role="menu"></div>', {
    left: 10,
    top: 10,
    right: 90,
    bottom: 80,
    width: 80,
    height: 70,
  });
  await asks(p, "d1");
  assert.ok(card(p), "a menu is not an app modal");
  assert.ok(document.activeElement === p.button("OK"), "OK has the keyboard");
  await pastGuard();
  await key(document.activeElement, "Escape");
  assert.deepEqual(answers(p), [["root", "d1", false, false]]);
  remove();
});

test("closing the pane while a card is up: the card goes with it, and the main process (which hears visible: false) answers the page", async () => {
  const p = await person();
  await asks(p, "d1");
  await mounted.pop().unmount();
  const last = p.called("viewport").at(-1)[1];
  assert.equal(
    last.visible,
    false,
    "the pane says it is gone, which is what answers the page quietly",
  );
  assert.deepEqual(answers(p), [], "the pane itself answers nothing");
});

/* ---------- A page closed to save memory ---------- */

const STILL = "data:image/jpeg;base64,AAAA";
const FERRY = "https://ferry.example/timetable";
/** What the main process says of a tab whose page it closed: no view, the address and the title stay. */
const closedTab = (extra = {}) => ({
  chatId: "root",
  ...tabOf("you"),
  url: FERRY,
  title: "Ferry timetable",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  security: "secure",
  page: "empty",
  evicted: true,
  ...extra,
});
/**
 * The same tab a moment after Reload: a view is loading the page, and it is not closed any more, but the page is not back (`reviving`)
 * until its document is ready. The address is not committed yet.
 */
const reloadingTab = (extra = {}) => ({
  ...closedTab({ url: "", page: "loading", loading: true, reviving: true, ...extra }),
  evicted: undefined,
});
const backTab = () => ({ ...userTab("root", FERRY), title: "Ferry timetable" });
/** What the pane shows of the closed page, as plain values. */
const closedView = (p) => ({
  kind: p.q(".br-page")?.getAttribute("data-kind") ?? null,
  image: p.q(".br-still-img")?.getAttribute("src") ?? null,
  imageName: p.q(".br-still-img")?.getAttribute("alt") ?? null,
  wash: Boolean(p.q(".br-evicted-wash")),
  notice: p.q(".br-notice span")?.textContent ?? null,
  action: p.q(".br-notice-action")?.textContent ?? null,
  actionOff: p.q(".br-notice-action")?.getAttribute("aria-disabled") === "true",
  name: p.q('.br-state[data-kind="evicted"] h3')?.textContent ?? null,
  host: p.q('.br-state[data-kind="evicted"] p')?.textContent ?? null,
  emptyPage: Boolean(p.q('.br-state[data-kind="empty"]')),
  dismiss: Boolean(p.q('.br-notice button[aria-label="Dismiss"]')),
});
/** Whether the page's view is held back (the pane sent `still: true`), as of the last viewport message. */
const held = (p) => p.called("viewport").at(-1)?.[1].still;
const NOTICE = "That page was closed to save memory. This is how it looked.";

test("a page closed to save memory shows its last view under a wash, with a notice that has Reload and no Dismiss; it is not the empty page", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  assert.deepEqual(closedView(p), {
    kind: "evicted",
    image: STILL,
    imageName: "Last view of Ferry timetable",
    wash: true,
    notice: NOTICE,
    action: "Reload",
    actionOff: false,
    name: null,
    host: null,
    emptyPage: false,
    dismiss: false,
  });
  assert.deepEqual(p.called("still"), [["still", "root", idOf("you")]], "asked once, for this tab");
});

test("with no last view the closed page shows its name and host, and the notice drops its second sentence", async () => {
  const p = await pane({ tabs: [closedTab()] });
  await settle(30);
  assert.deepEqual(closedView(p), {
    kind: "evicted",
    image: null,
    imageName: null,
    wash: false,
    notice: "That page was closed to save memory.",
    action: "Reload",
    actionOff: false,
    name: "Ferry timetable",
    host: "ferry.example",
    emptyPage: false,
    dismiss: false,
  });
});

test("the closed page's notice is not one of the ten-second notices: no timer is set for it, and it stays", async () => {
  const delays = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => (delays.push(ms), real(fn, ms, ...rest));
  try {
    const p = await pane({ tabs: [closedTab()], still: STILL });
    await settle(30);
    assert.equal(delays.includes(10000), false, "nothing is set to take it down");
    assert.equal(closedView(p).notice, NOTICE);
    // The spy sees a ten-second notice when there is one: a refusal the page says takes the usual ten seconds.
    await p.emit({ type: "notice", chatId: "root", tabId: idOf("you"), kind: "popup", text: "x" });
    assert.equal(delays.includes(10000), true, "control: the spy hears such a timer");
    assert.equal(closedView(p).notice, NOTICE, "and it does not take the closed page's place");
  } finally {
    globalThis.setTimeout = real;
  }
});

test("Reload keeps the last view and the notice, which reads Reloading…, and holds the page's own view back until it has loaded", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(60);
  assert.equal(held(p), true, "nothing of a page is shown over the last view of another");
  await click(p.q(".br-notice-action"));
  assert.deepEqual(p.called("nav"), [["nav", "root", "reload", idOf("you")]]);
  // The main process clears "closed" the moment it loads the page; the pane keeps the last view itself.
  await p.event(reloadingTab());
  await settle(60);
  assert.deepEqual(closedView(p), {
    kind: "evicted",
    image: STILL,
    imageName: "Last view of Ferry timetable",
    wash: true,
    notice: NOTICE,
    action: "Reloading…",
    actionOff: true,
    name: null,
    host: null,
    emptyPage: false,
    dismiss: false,
  });
  assert.equal(held(p), true, "the page's view is not shown while it loads");
  assert.equal(
    p.q('button[aria-label="Stop Loading"]') !== null,
    true,
    "the address strip says it loads, with Stop",
  );
  await click(p.q(".br-notice-action"));
  assert.equal(p.called("nav").length, 1, "Reloading… is not pressed again");
  // The page has loaded: its view is shown, the last view stays a moment under it, and then it and the notice go.
  const reloadButton = p.q(".br-notice-action");
  reloadButton.focus();
  is(dom.document.activeElement, reloadButton, "the keyboard was on the button");
  await p.event(backTab());
  await settle(60);
  assert.equal(held(p), false, "the view may be shown now");
  assert.equal(
    closedView(p).image,
    STILL,
    "the last view stays a moment, so the page is never seen blank",
  );
  assert.equal(closedView(p).notice, null);
  assert.equal(closedView(p).kind, "page");
  await settle(30);
  is(
    dom.document.activeElement,
    p.selected(),
    "the button went with the notice: the keyboard goes to the tab on show",
  );
  await settle(500);
  assert.deepEqual(
    [closedView(p).image, closedView(p).notice, closedView(p).wash, closedView(p).kind],
    [null, null, false, "page"],
  );
});

test("a reload that fails keeps the last view and offers Try Again, which loads the page again", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  await p.event(reloadingTab({ url: FERRY, page: "failed", loading: false }));
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice, closedView(p).action],
    ["evicted", STILL, "Couldn’t reload that page. The server didn’t answer.", "Try Again"],
  );
  assert.equal(held(p), true);
  await click(p.q(".br-notice-action"));
  assert.equal(p.called("nav").length, 2, "Try Again asks for the load again");
  await p.event(reloadingTab({ url: FERRY }));
  assert.equal(closedView(p).action, "Reloading…");
  assert.equal(closedView(p).image, STILL);
  await p.event(reloadingTab({ url: FERRY, page: "offline", loading: false }));
  assert.deepEqual(
    [closedView(p).notice, closedView(p).action, closedView(p).image],
    ["You’re offline. That page can’t reload yet.", "Try Again", STILL],
  );
});

test("the address strip's Reload and View > Reload Page do what the notice's Reload does: the page is asked for again, and the notice follows the page's state", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q('button[aria-label="Reload"]'));
  await p.command("reload");
  assert.deepEqual(p.called("nav"), [
    ["nav", "root", "reload", idOf("you")],
    ["nav", "root", "reload", idOf("you")],
  ]);
  await p.event(reloadingTab());
  assert.deepEqual([closedView(p).action, closedView(p).image], ["Reloading…", STILL]);
});

test("Stop on the reload returns to the closed page with its last view; another address in its place replaces it and the notice goes", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  // The main process puts the page back as it was when Stop is pressed.
  await p.event(closedTab());
  await settle(60);
  assert.deepEqual(
    [closedView(p).notice, closedView(p).action, closedView(p).image, held(p)],
    [NOTICE, "Reload", STILL, true],
  );
  // Another address typed: that page loads in its place.
  await p.event(reloadingTab());
  await p.event({ ...backTab(), url: "https://other.example/", title: "Other" });
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice, held(p)],
    ["page", null, null, false],
  );
});

test("closed again later, the page is asked for its last view again; a certificate page ends the closed page", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  await p.event(
    reloadingTab({ url: FERRY, page: "certificate", loading: false, security: "certificate" }),
  );
  await settle(30);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice],
    ["certificate", null, null],
  );
  await p.event(backTab());
  await settle(500);
  await p.event(closedTab());
  await settle(30);
  assert.equal(p.called("still").length, 2, "asked again for the page closed the second time");
  assert.equal(closedView(p).image, STILL);
});

test("an agent's closed tab has Reload, which reloads that tab", async () => {
  const p = await pane({
    tabs: [agentTab("agent-chat", "root", "https://acme.com/", { evicted: true, page: "empty" })],
    still: STILL,
  });
  await click(p.tabs()[1]);
  await settle(30);
  const button = p.q(".br-notice-action");
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("title"), null);
  await click(button);
  assert.deepEqual(p.called("nav"), [["nav", "root", "reload", idOf("agent-chat")]]);
  assert.deepEqual(
    p.called("still"),
    [["still", "root", idOf("agent-chat")]],
    "asked for that tab, not another",
  );
});

/** Every message about where the page's view goes that came after `from`, as plain values: whether it was to be shown, and held back. */
const viewportsSince = (p, from) =>
  p
    .called("viewport")
    .slice(from)
    .map((call) => [call[1].visible, call[1].still]);

test("the page's view is shown once its document is ready, though the page is still loading; the last view stays a moment under it", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  // Committed at its address: its document is not ready yet, and the page is still held back.
  await p.event(reloadingTab({ url: FERRY }));
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).action, held(p)],
    ["evicted", "Reloading…", true],
  );
  // The document is ready (the main process drops `reviving`), and the rest of the page is still loading.
  await p.event({
    ...userTab("root", FERRY),
    loading: true,
    page: "loading",
    title: "Ferry timetable",
  });
  await settle(60);
  assert.equal(held(p), false, "the view may be shown");
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice],
    ["loading", STILL, null],
    "the last view stays a moment, and the notice has done its work",
  );
  await settle(500);
  assert.deepEqual([closedView(p).image, closedView(p).kind], [null, "loading"]);
});

test("a pane that is mounted again in the middle of the reload (the chat was switched away from and back, or the pane was closed and opened) shows the last view and holds the page's view back", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab({ url: FERRY }));
  await settle(60);
  const before = p.called("viewport").length;
  await p.again({ key: "mounted again" });
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice, closedView(p).action],
    ["evicted", STILL, NOTICE, "Reloading…"],
  );
  const shown = viewportsSince(p, before).filter(([visible]) => visible);
  assert.equal(shown.length > 0, true, "the pane said where its page goes");
  assert.deepEqual(
    shown.filter(([, still]) => !still),
    [],
    "from its first message the pane's page is held back: nothing is shown over the last view",
  );
  assert.equal(held(p), true);
  assert.equal(p.called("still").length, 2, "its last view is asked for again");
  // The page has loaded: the view is shown, as if nothing had happened.
  await p.event(backTab());
  await settle(60);
  assert.deepEqual([held(p), closedView(p).kind], [false, "page"]);
  await settle(500);
  assert.deepEqual([closedView(p).image, closedView(p).notice], [null, null]);
});

test("a pane mounted again after the reload failed still has the last view, the reason and Try Again", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  await p.event(reloadingTab({ url: FERRY, page: "failed", loading: false }));
  await settle(60);
  await p.again({ key: "mounted again" });
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice, closedView(p).action],
    ["evicted", STILL, "Couldn’t reload that page. The server didn’t answer.", "Try Again"],
  );
  assert.equal(held(p), true);
  await click(p.q(".br-notice-action"));
  assert.deepEqual(p.called("nav").at(-1), ["nav", "root", "reload", idOf("you")]);
  // And the offline case, which the pane words differently.
  await p.event(reloadingTab({ url: FERRY, page: "offline", loading: false }));
  await p.again({ key: "and again" });
  await settle(60);
  assert.deepEqual(
    [closedView(p).image, closedView(p).notice, closedView(p).action],
    [STILL, "You’re offline. That page can’t reload yet.", "Try Again"],
  );
});

test("Stop after the page has committed puts the closed page back with its last view, even when the main process has none to give a second time", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab({ url: FERRY }));
  await settle(30);
  // Whatever it is asked now has no last view in it.
  p.api.still = async () => null;
  await p.event(closedTab());
  await settle(60);
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).notice, closedView(p).action, held(p)],
    ["evicted", STILL, NOTICE, "Reload", true],
  );
  // The page is back, and closed again before the hold under it has ended: the copy of its last view is not thrown away for a new
  // answer that has less in it.
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab({ url: FERRY }));
  await p.event(backTab());
  await p.event(closedTab());
  await settle(60);
  assert.deepEqual([closedView(p).kind, closedView(p).image], ["evicted", STILL]);
});

test("a page that comes back under an open dialog stays hidden until the dialog closes, and the last view stays drawn under it", async () => {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  await settle(30);
  // A dialog (the Import Cookies sheet, ⌘K) opens while the page loads again behind its last view.
  const sheet = dom.document.createElement("div");
  sheet.setAttribute("data-slot", "dialog-content");
  dom.document.body.appendChild(sheet);
  try {
    await settle(60);
    assert.equal(held(p), true, "held while it loads");
    const from = p.called("viewport").length;
    // The page's document is ready: the hold ends, with the dialog still open.
    await p.event(backTab());
    await settle(400);
    const sent = viewportsSince(p, from).filter(([visible]) => visible);
    assert.deepEqual(
      sent.filter(([, still]) => !still),
      [],
      "the page's view is never shown over the dialog",
    );
    assert.equal(held(p), true, "and the last word is that it stays down");
    assert.equal(closedView(p).image, STILL, "what the page looked like stays drawn: no blank");
  } finally {
    // The dialog closes: the page's view is shown again.
    sheet.remove();
  }
  await settle(400);
  assert.equal(held(p), false, "the dialog is gone: the page shows");
});

/* ---------- A page's dialog while the closed page loads again ---------- */

/** The closed page, reloading (its view held back behind the last view). */
async function reloading() {
  const p = await pane({ tabs: [closedTab()], still: STILL });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab());
  await settle(60);
  return p;
}

test("the page held back while it loads again is not an app modal: the pane says still, and the cover is none", async () => {
  const p = await reloading();
  const last = p.called("viewport").at(-1)[1];
  assert.deepEqual([last.visible, last.still, last.cover], [true, true, "none"]);
  assert.equal(closedView(p).kind, "evicted");
});

test("a dialog the loading page raises is the card over its last view: the view stays held, the cover is the card's, and one answer goes through the person's call", async () => {
  const p = await reloading();
  await asks(p, "d1");
  await settle(60);
  assert.ok(card(p), "drawn");
  const view = closedView(p);
  assert.deepEqual(
    [view.kind, view.image, view.wash, view.action],
    ["evicted", STILL, true, "Reloading…"],
    "over the last view, which stays under its wash, with the notice",
  );
  assert.equal(held(p), true);
  assert.equal(lastCover(p), "page-dialog", "the card, not an app modal: the hold is not a cover");
  assert.deepEqual(quiets(p), [], "the pane does not answer it itself");
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
  await settle(60);
  assert.ok(!card(p));
  assert.equal(held(p), true, "its document is not ready yet: the view is still held");
  assert.equal(lastCover(p), "none");
  // The page goes on, and its document is ready: the view is shown.
  await p.event(backTab());
  await settle(400);
  assert.equal(held(p), false);
});

test("the hold ends while the card is still up (a frame's dialog can outlive dom-ready): the page's view is never shown over it, and shows once it is answered", async () => {
  const p = await reloading();
  await asks(p, "d1");
  await settle(60);
  const from = p.called("viewport").length;
  await p.event(backTab());
  await settle(400);
  const sent = viewportsSince(p, from).filter(([visible]) => visible);
  assert.deepEqual(
    sent.filter(([, still]) => !still),
    [],
    "no message lets the view show while the card is up",
  );
  assert.ok(card(p), "the card is still there");
  assert.equal(held(p), true);
  assert.equal(lastCover(p), "page-dialog");
  await pastGuard();
  await click(p.button("OK"));
  assert.deepEqual(answers(p), [["root", "d1", true, false]]);
  await settle(400);
  assert.equal(held(p), false, "answered: the page shows");
  assert.equal(lastCover(p), "none");
});

test("Stop on the reload, with the card up: the main process closes the card and puts the closed page back with its last view", async () => {
  const p = await reloading();
  await asks(p, "d1");
  await settle(60);
  await closes(p, "d1");
  await p.event(closedTab());
  await settle(60);
  assert.ok(!card(p));
  assert.deepEqual(
    [closedView(p).kind, closedView(p).image, closedView(p).action, held(p)],
    ["evicted", STILL, "Reload", true],
  );
  assert.deepEqual(answers(p), [], "the pane answered nothing");
});

test("an app modal over the loading page when its dialog arrives: the pane answers it quietly through its own call and draws no card; the page stays held", async () => {
  const p = await reloading();
  const remove = appends('<div data-slot="dialog-content"></div>');
  await settle(60);
  assert.equal(lastCover(p), "modal");
  await asks(p, "d1");
  await settle(60);
  assert.deepEqual(quiets(p), [["root", "d1"]]);
  assert.deepEqual(answers(p), []);
  assert.ok(!card(p));
  assert.equal(held(p), true);
  remove();
});

test("a dialog of the loading page that had no last view is the card over the page's name and host, not over an empty page", async () => {
  const p = await pane({ tabs: [closedTab()] });
  await settle(30);
  await click(p.q(".br-notice-action"));
  await p.event(reloadingTab({ url: FERRY }));
  await settle(60);
  await asks(p, "d1");
  await settle(60);
  assert.ok(card(p));
  const view = closedView(p);
  assert.deepEqual(
    [view.kind, view.image, view.name, view.host, view.emptyPage],
    ["evicted", null, "Ferry timetable", "ferry.example", false],
  );
  assert.equal(held(p), true);
  assert.equal(lastCover(p), "page-dialog");
  await pastGuard();
  await click(p.button("Cancel"));
  assert.deepEqual(answers(p), [["root", "d1", false, false]]);
});

/* ---------- The toolbar: ⋯ ends the address row, Forward has a place to give up ---------- */

/** The names of the controls in a row, in order: a button's label, or "field" for the address. */
const controls = (row) =>
  [...row.children].map((child) =>
    child.matches(".br-field") ? "field" : (child.getAttribute("aria-label") ?? child.className),
  );

test("⋯ is the last control of the address row and is not in the tab row, which has no controls", async () => {
  const p = await pane({ tabs: [userTab("root", "https://example.com/")] });
  const row = p.q(".br-address");
  const more = p.button("More");
  is(row.lastElementChild, more, "the last thing in the address row");
  assert.deepEqual(controls(row), ["Back", "Forward", "Reload", "field", "More"]);
  is(p.q(".br-tabrow").contains(more), false, "not in the tab row");
});

test("⋯ opens the one native menu, for the tab on show", async () => {
  const p = await pane({
    tabs: [
      userTab("root", "https://example.com/"),
      agentTab("agent-chat", "root", "https://acme.com/", { busy: true }),
    ],
  });
  const asked = () => p.called("menu").map(([, chat, , tabId]) => [chat, tabId]);
  // The tab on show has a page: the menu is about it.
  assert.equal(titleOf(p.selected()), "example.com");
  await click(p.button("More"));
  assert.deepEqual(asked(), [["root", idOf("you")]]);
  // Another tab is chosen: the same button now asks for that tab's menu, and nothing else changed about where it is.
  await click(p.tabs()[1]);
  assert.equal(titleOf(p.selected()), "acme.com");
  is(p.q(".br-address").lastElementChild, p.button("More"));
  await click(p.button("More"));
  assert.deepEqual(asked(), [
    ["root", idOf("you")],
    ["root", idOf("agent-chat")],
  ]);
  // It is anchored at the button, wherever the button is, so the native menu drops from the address row.
  assert.deepEqual(Object.keys(p.called("menu")[0][2]).sort(), ["x", "y"]);
});

test("Forward stays in the address row, with its state and its shortcut, for the narrow pane to hide with a style rule", async () => {
  const p = await pane({
    tabs: [{ ...userTab("root", "https://example.com/"), canGoForward: true }],
  });
  const forward = p.button("Forward");
  assert.match(forward.className, /\bbr-forward\b/, "the class the toolbar's rule hides");
  is(forward.parentElement, p.q(".br-address"));
  is(forward.disabled, false);
  assert.equal(forward.getAttribute("title"), "Forward ⌘]");
  // Hiding is the stylesheet's, so nothing here leaves the row or depends on a width read in script: Back, Reload and the field have no such class.
  for (const label of ["Back", "Reload"])
    assert.doesNotMatch(p.button(label).className, /br-forward/);
  // The menu bar's Forward still reaches the page while the button is hidden.
  await p.command("forward");
  assert.deepEqual(p.called("nav").at(-1), ["nav", "root", "forward", idOf("you")]);
});

/* ---------- Several tabs: "+", ⌘T, links, the empty pane, and which is on show ---------- */

/** Where the page's view is asked to be, as of the last viewport message that had a place: the chat and the tab. */
const shownAt = (p) => {
  const last = p.called("viewport").findLast(([, payload]) => payload.rect);
  return last && [last[1].chatId, last[1].tabId];
};
const emptyPage = (p) => p.q('.br-state[data-kind="empty"]');
const NEW = "New Tab";
const FULL = "10 tabs is the most. Close one to open another.";
/** The person's own new tab, as the main process describes it. */
const emptyTab = (name, chatId = "root") => userTab(chatId, "", name);

test('with no tab at all the strip is only "+", and the empty page takes an address, which makes the tab it shows', async () => {
  const p = await pane({ listed: false, goResult: { ok: true, tabId: idOf("made") } });
  await settle(30);
  assert.deepEqual(ids(p), []);
  is(p.q('[role="tablist"]'), null, "no strip of tabs to read, only the button");
  assert.deepEqual(
    [...p.q(".br-tabset").children].map((child) => child.getAttribute("aria-label")),
    [NEW],
  );
  assert.notEqual(emptyPage(p), null, "the page area is the empty page");
  assert.deepEqual(shownAt(p), ["root", null], "which is no tab's");
  for (const command of ["reload", "back", "stop"]) await p.command(command);
  assert.deepEqual(p.called("nav"), [], "and there is no page to steer");
  await click(p.q(".br-ph"));
  await type(p.input(), "example.com");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "example.com", null]]);
  await p.event(userTab("root", "https://example.com/", "made"));
  await settle(30);
  assert.deepEqual(ids(p), ["example.com"]);
  assert.equal(titleOf(p.selected()), "example.com");
  assert.deepEqual(shownAt(p), ["root", idOf("made")]);
});

test('"+" is always after the last tab, and asks for a tab; the one it made is shown with its address field ready', async () => {
  const p = await pane({
    listed: false,
    newTab: { ok: true, tabId: idOf("new") },
    tabs: [agentTab("a", "root", "https://acme.com/", { busy: true })],
  });
  await settle(30);
  assert.deepEqual(ids(p), ["acme.com"]);
  const plus = p.button(NEW);
  is(p.q(".br-tabset").lastElementChild, plus);
  assert.equal(plus.getAttribute("title"), NEW);
  assert.equal(plus.getAttribute("aria-disabled"), null);
  await click(plus);
  assert.deepEqual(p.called("newTab"), [["newTab", "root"]]);
  await p.event(emptyTab("new"));
  await settle(30);
  assert.deepEqual(ids(p), ["acme.com", "New tab"]);
  assert.equal(titleOf(p.selected()), "New tab");
  is(dom.document.activeElement, p.input(), "the address field has the keyboard");
  assert.equal(p.input().value, "");
  is(p.q(".br-tabset").lastElementChild, p.button(NEW), "and it is still there");
  assert.deepEqual(shownAt(p), ["root", idOf("new")]);
  // The agent that works does not take it back, under their typing or after it.
  await p.event(agentTab("a", "root", "https://acme.com/more", { busy: true }));
  await key(p.input(), "Escape");
  await settle(30);
  assert.equal(titleOf(p.selected()), "New tab");
  assert.equal(p.called("close").length, 0);
});

test("a second press of + while the first is asked for asks once; ⌘T is the same request", async () => {
  const p = await pane({ listed: false });
  let answer;
  p.api.newTab = (...args) => (
    p.calls.push(["newTab", ...args]),
    new Promise((resolve) => (answer = resolve))
  );
  await click(p.button(NEW));
  await click(p.button(NEW));
  await p.again({ newTabRequest: 1 });
  assert.equal(p.called("newTab").length, 1);
  await run(() => answer({ ok: true, tabId: idOf("new") }));
  await p.event(emptyTab("new"));
  assert.deepEqual(ids(p), ["New tab"]);
  is(dom.document.activeElement, p.input());
  // ⌘T again: the main process gives the empty tab on show back, and its field is ready again.
  await key(p.input(), "Escape");
  is(p.input(), null);
  await p.again({ newTabRequest: 2 });
  await run(() => answer({ ok: true, tabId: idOf("new") }));
  assert.equal(p.called("newTab").length, 2);
  assert.deepEqual(ids(p), ["New tab"]);
  is(dom.document.activeElement, p.input());
});

test("ten tabs is the most: + says so in its tooltip and is dimmed, and pressing it, or ⌘T, says so under the page", async () => {
  const tabs = Array.from({ length: 10 }, (_, n) =>
    userTab("root", `https://s${n}.example/`, `n${n}`),
  );
  const p = await pane({ listed: false, tabs, newTab: { ok: false, reason: "full" } });
  const plus = p.button(NEW);
  assert.equal(plus.getAttribute("title"), FULL);
  assert.equal(plus.getAttribute("aria-disabled"), "true");
  assert.equal(plus.disabled, false, "still reachable, so its reason can be read");
  await click(plus);
  assert.equal(p.notice(), FULL);
  assert.equal(p.noticeTone(), "info");
  assert.equal(titleOf(p.selected()), "s0.example", "nothing else changed");
  await click(p.button("Dismiss"));
  await p.again({ newTabRequest: 1 });
  assert.equal(p.notice(), FULL);
  // One closes: it is ready again.
  await click(closeOf(p.tabs()[9]));
  assert.equal(p.button(NEW).getAttribute("aria-disabled"), null);
  assert.equal(p.button(NEW).getAttribute("title"), NEW);
});

test("a tab a call made is shown though it has not been described yet, and another tab is not shown for it; one that is not there after all is not waited for", async () => {
  const p = await pane({
    tabs: [userTab("root", "https://example.com/")],
    newTab: { ok: true, tabId: idOf("new") },
  });
  let list;
  p.api.tabs = () => new Promise((resolve) => (list = resolve));
  p.store.connect(p.api);
  await click(p.button(NEW));
  await settle(30);
  assert.deepEqual(shownAt(p), ["root", idOf("new")], "the pane is on the new tab");
  is(p.selected(), null, "which the strip does not list yet");
  is(dom.document.activeElement, p.input(), "its field is ready");
  await p.event(agentTab("a", "root", "https://a.example/", { busy: true }));
  assert.deepEqual(shownAt(p), ["root", idOf("new")]);
  await p.event(emptyTab("new"));
  await run(() => list([]));
  assert.equal(
    titleOf(p.selected()),
    "New tab",
    "described: a list that came late changes nothing",
  );
  // A tab that closed before it was ever described: the main process's answer says it is not there, and the first is shown.
  await run(() => p.store.show("root", "t77"));
  await settle(30);
  assert.deepEqual(shownAt(p), ["root", "t77"]);
  await run(() => list([]));
  await settle(30);
  assert.deepEqual(shownAt(p), ["root", idOf("you")]);
  // One whose close is told first is not shown either, and an ask that fails keeps nothing waiting.
  await run(() => p.store.show("root", "t78"));
  await p.emit({ type: "closed", chatId: "root", tabId: "t78" });
  await settle(30);
  assert.deepEqual(shownAt(p), ["root", idOf("you")]);
  p.api.tabs = async () => {
    throw new Error("no");
  };
  await run(() => p.store.show("root", "t79"));
  await settle(30);
  assert.deepEqual(shownAt(p), ["root", idOf("you")]);
});

test("closing an empty tab and a tab with a page are the same: sent, gone at once, and the + has the keyboard when none is left", async () => {
  const p = await pane({ listed: false, tabs: [emptyTab("one")] });
  assert.equal(closers(p)[0], "Close New tab");
  await click(closeOf(p.tabs()[0]));
  assert.deepEqual(ids(p), []);
  await settle(30);
  is(dom.document.activeElement, p.button(NEW));
  await p.event(userTab("root", "https://example.com/", "two"));
  await click(closeOf(p.tabs()[0]));
  assert.deepEqual(p.called("close"), [
    ["close", "root", idOf("one")],
    ["close", "root", idOf("two")],
  ]);
  assert.deepEqual(ids(p), []);
  assert.notEqual(emptyPage(p), null);
});

test("with no pick the first tab is shown, whoever works where; a pick is what calls about the tab on show go to", async () => {
  const p = await pane({
    listed: false,
    tabs: [
      agentTab("a", "root", "https://a.example/", { stopped: true }),
      agentTab("b", "root", "https://b.example/"),
    ],
  });
  await settle(30);
  assert.deepEqual(ids(p), ["a.example", "b.example"]);
  assert.equal(titleOf(p.selected()), "a.example");
  assert.deepEqual(shownAt(p), ["root", idOf("a")]);
  assert.equal(emptyPage(p), null, "no empty page in front of a tab that has one");
  await p.event(agentTab("b", "root", "https://b.example/", { busy: true }));
  assert.equal(titleOf(p.selected()), "a.example");
  await click(p.tabs()[1]);
  await p.command("reload");
  assert.deepEqual(p.called("nav").at(-1), ["nav", "root", "reload", idOf("b")]);
  // The one on show closes by itself (idle, or its chat went): the first.
  await p.emit(gone("b"));
  assert.equal(titleOf(p.selected()), "a.example");
});

test("closing the last tabs one by one ends on the empty page, whose address field makes a tab", async () => {
  const p = await pane({
    listed: false,
    tabs: [
      agentTab("a", "root", "https://a.example/", { busy: true }),
      agentTab("b", "root", "https://b.example/"),
    ],
  });
  await settle(30);
  await click(closeOf(p.tabs()[0]));
  assert.deepEqual(ids(p), ["b.example"]);
  assert.equal(titleOf(p.selected()), "b.example");
  await click(closeOf(p.tabs()[0]));
  await settle(30);
  assert.deepEqual(ids(p), []);
  assert.notEqual(emptyPage(p), null, "the empty page");
  assert.deepEqual(shownAt(p), ["root", null]);
  await click(p.q(".br-ph"));
  await type(p.input(), "example.com");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go"), [["go", "root", "example.com", null]]);
});

test("Open Location edits the tab on show, whoever works in it, or the empty page's field when there is none", async () => {
  const p = await pane({
    listed: false,
    tabs: [agentTab("a", "root", "https://a.example/", { busy: true })],
  });
  await settle(30);
  await p.again({ locationRequest: 1 });
  await settle(30);
  assert.deepEqual(ids(p), ["a.example"]);
  is(dom.document.activeElement, p.input());
  assert.equal(p.input().value, "https://a.example/");
  const alone = await pane({ listed: false });
  await settle(30);
  await alone.again({ locationRequest: 1 });
  await settle(30);
  assert.deepEqual(ids(alone), [], "no tab is made until an address is");
  is(dom.document.activeElement, alone.input());
});

test("a link shows the tab it opened in, over one an agent works in; at ten tabs it is the tab on show, and that is said", async () => {
  const p = await pane({
    listed: false,
    tabs: [agentTab("a", "root", "https://a.example/", { busy: true })],
  });
  await settle(30);
  await run(() => p.store.show("root", idOf("link")));
  await p.event(userTab("root", "https://example.com/", "link"));
  await settle(30);
  assert.deepEqual(ids(p), ["a.example", "example.com"]);
  assert.equal(titleOf(p.selected()), "example.com");
  assert.equal(p.notice(), null);
  // The set is full: the link took the tab on show (the main process says so), and its page is told to the person there.
  await run(() => {
    p.store.show("root", idOf("a"));
    p.store.dispatch({ type: "full", tabId: idOf("a") });
  });
  assert.equal(titleOf(p.selected()), "a.example");
  assert.equal(p.notice(), "10 tabs are open. The link opened in this tab.");
  assert.equal(p.noticeTone(), "info");
  await click(p.button("Dismiss"));
  await click(p.tabs()[1]);
  await click(p.tabs()[0]);
  assert.equal(p.notice(), null, "said once");
});

test("a link that opened before the pane was there is said in it when it is", async () => {
  const store = createBrowserTabs();
  store.dispatch({
    type: "event",
    event: { type: "state", tab: userTab("root", "https://example.com/") },
  });
  store.show("root", idOf("you"));
  store.dispatch({ type: "full", tabId: idOf("you") });
  const p = await pane({ store });
  assert.equal(p.notice(), "10 tabs are open. The link opened in this tab.");
  assert.equal(store.getState().full, null);
});

test("a chat switched away from and back to shows the tab it was on, and another chat has its own", async () => {
  const first = await pane({
    listed: false,
    tabs: [
      userTab("root", "https://one.example/", "one"),
      userTab("root", "https://two.example/", "two"),
      userTab("other", "https://other.example/", "theirs"),
    ],
  });
  assert.deepEqual(ids(first), ["one.example", "two.example"], "this chat's tabs and no other's");
  await click(first.tabs()[1]);
  const store = first.store;
  await unmount();
  const other = await pane({ store, props: { chatId: "other" } });
  assert.deepEqual(ids(other), ["other.example"]);
  await unmount();
  const back = await pane({ store });
  assert.equal(titleOf(back.selected()), "two.example");
  await click(closeOf(back.tabs()[1]));
  await unmount();
  const again = await pane({ store });
  assert.deepEqual(ids(again), ["one.example"], "a closed tab stays closed");
});

test("an agent's tab that turns up while the person types in the empty page does not take the view or their text; Return makes their tab, and the view is theirs when it ends", async () => {
  for (const ending of ["opened", "refused", "blocked", "escape"]) {
    const p = await pane({ listed: false });
    await settle(20);
    await click(p.q(".br-ph"));
    await type(p.input(), "exa");
    for (const extra of [{}, { busy: true }]) {
      await p.event(agentTab("a", "root", "https://a.example/", { tab: `a-${ending}`, ...extra }));
      await settle(20);
      is(dom.document.activeElement, p.input(), "the field keeps the keyboard");
      assert.equal(p.input().value, "exa", "and what was typed");
      is(p.selected(), null);
      assert.deepEqual(shownAt(p), ["root", null]);
    }
    if (ending === "escape") {
      await key(p.input(), "Escape");
      await settle(30);
      assert.equal(titleOf(p.selected()), "a.example", "nothing is typed: the first tab is shown");
      continue;
    }
    // The answer to Return is slow: the view waits for it.
    let answer;
    p.api.go = (...args) => (
      p.calls.push(["go", ...args]),
      new Promise((resolve) => (answer = resolve))
    );
    await key(p.input(), "Enter");
    await settle(30);
    assert.deepEqual(p.called("go"), [["go", "root", "exa", null]]);
    assert.deepEqual(shownAt(p), ["root", null], "while it ends");
    const made = `made-${ending}`;
    if (ending !== "refused")
      await p.event({
        ...userTab("root", "https://exa.example/", made),
        ...(ending === "blocked" ? { page: "blocked", scheme: "file:" } : {}),
      });
    assert.deepEqual(shownAt(p), ["root", null]);
    await run(() =>
      answer(
        ending === "opened"
          ? { ok: true, tabId: idOf(made) }
          : ending === "blocked"
            ? { ok: false, reason: "blocked", scheme: "file:", tabId: idOf(made) }
            : { ok: false, reason: "invalid" },
      ),
    );
    await settle(40);
    if (ending === "refused") {
      assert.equal(titleOf(p.selected()), "a.example");
      assert.match(p.notice(), /^That can’t be opened or searched for/, "said where they are now");
    } else assert.equal(titleOf(p.selected()), "exa.example", ending);
  }
});

test("a tab picked while an address is typed in the empty page is shown, and the typing ends with it", async () => {
  const p = await pane({ listed: false });
  await click(p.q(".br-ph"));
  await type(p.input(), "exa");
  await p.event(agentTab("a", "root", "https://a.example/", { busy: true }));
  await run(() => p.store.show("root", idOf("a")));
  assert.equal(titleOf(p.selected()), "a.example");
  is(p.input(), null);
});

test("what the main process says of a full set or no room for a typed address is said, and nothing else happens", async () => {
  const p = await pane({ listed: false, goResult: { ok: false, reason: "full" } });
  await click(p.q(".br-ph"));
  await type(p.input(), "example.com");
  await key(p.input(), "Enter");
  await settle(30);
  assert.equal(p.notice(), FULL);
  assert.deepEqual(ids(p), []);
});

test("Stop stops the agent that has the seat, and a stop that lands after another agent took it marks nothing", async () => {
  const p = await pane({
    tabs: [agentTab("first", "root", "https://acme.com/", { busy: true, tab: "shared" })],
  });
  await click(p.button("Stop"));
  assert.equal(p.stops[0].id, "first");
  await p.event(agentTab("second", "root", "https://acme.com/", { busy: true, tab: "shared" }));
  assert.equal(p.button("Stop").disabled, false, "the other agent's Stop is ready");
  await run(() => p.stops[0].resolve());
  assert.match(p.strip(), /^An agent · /, "it was not stopped");
  await click(p.button("Stop"));
  assert.equal(p.stops[1]?.id, "second");
  await run(() => p.stops[1].resolve());
  assert.match(p.strip(), /An agent stopped/);
  // The seat is given up: nobody is in the tab, and the strip is gone.
  await p.event({ ...userTab("root", "https://acme.com/"), ...tabOf("shared") });
  assert.equal(p.strip(), null);
  assert.equal(markOf(p.selected()), null);
});

test("the strip is the same element, and keeps the keyboard, as tabs come and go beside the one it is on", async () => {
  const p = await pane({
    listed: false,
    tabs: [agentTab("a", "root", "https://a.example/", { stopped: true })],
  });
  await settle(30);
  const list = p.q('[role="tablist"]');
  const tab = p.tabs()[0];
  tab.focus();
  for (const event of [
    () => p.event(userTab("root", "https://example.com/", "beside")),
    () => p.emit(gone("beside")),
  ]) {
    await event();
    await settle(30);
    is(p.q('[role="tablist"]'), list, "the same strip");
    is(p.tabs()[0], tab, "the same tab");
    is(dom.document.activeElement, tab, "with the keyboard");
  }
  assert.deepEqual(ids(p), ["a.example"]);
});

/* ---------- The site's icon ---------- */

test("a tab draws its site's icon in the place of the globe, from pixels; the globe while there is none; nothing that is not one icon's pixels is drawn", async () => {
  const drawn = [];
  const proto = dom.win.HTMLCanvasElement.prototype;
  const was = proto.getContext;
  const wasData = globalThis.ImageData;
  globalThis.ImageData = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
    }
  };
  proto.getContext = function (kind) {
    assert.equal(kind, "2d");
    return { putImageData: (data, x, y) => drawn.push([this, data, x, y]) };
  };
  try {
    const p = await pane({
      listed: false,
      tabs: [
        userTab("root", "https://one.example/", "one"),
        userTab("root", "https://two.example/", "two"),
      ],
    });
    const icon = (name, pixels) =>
      p.emit({ type: "icon", chatId: "root", tabId: idOf(name), pixels });
    const globes = () => p.tabs().map((tab) => tab.querySelectorAll("svg.lucide-globe").length);
    assert.deepEqual(globes(), [1, 1]);
    const pixels = new Uint8Array(4096).map((_, n) => n % 251);
    await icon("two", pixels);
    assert.deepEqual(globes(), [1, 0]);
    const canvas = p.tabs()[1].querySelector("canvas");
    assert.deepEqual([canvas.width, canvas.height], [32, 32]);
    assert.equal(canvas.parentElement.getAttribute("aria-hidden"), "true");
    assert.equal(drawn.length, 1);
    is(drawn[0][0], canvas);
    assert.deepEqual([...drawn[0][1].data], [...pixels]);
    assert.deepEqual(drawn[0].slice(2), [0, 0]);
    // Not in the address field, whatever tab is on show.
    await click(p.tabs()[1]);
    is(p.q(".br-address canvas"), null);
    // Gone, too long, too short, not bytes: the globe.
    for (const bad of [null, new Uint8Array(4095), new Uint8Array(5000), "x".repeat(4096), [1]]) {
      await icon("two", pixels);
      assert.deepEqual(globes(), [1, 0]);
      await icon("two", bad);
      assert.deepEqual(globes(), [1, 1]);
    }
    // A closed tab's icon goes with it.
    await icon("one", pixels);
    await p.emit(gone("one"));
    await icon("one", pixels);
    assert.deepEqual(Object.keys(p.store.getState().icons), []);
  } finally {
    proto.getContext = was;
    globalThis.ImageData = wasData;
  }
});

/* ---------- The corners ---------- */

// The page's view is square; the container's rounded bottom is drawn by two small views over its bottom corners (browser-corners.test.mjs,
// browser-host.test.mjs). The pane says how round, and in what colours: the container's inner radius while the page is the last thing in
// the pane, none when a strip is under it or there is no rounded container.
const TOKENS = ":root{--inset:#ffffff;--card:#f6f6f7;--line:rgba(0,0,0,.1)}";
const ROUNDED = { borderRadius: "8px" };
const lastViewport = (p) => p.called("viewport").findLast(([, payload]) => payload.rect)[1];
const withTokens = async (run) => {
  const style = document.createElement("style");
  style.textContent = TOKENS;
  document.head.appendChild(style);
  try {
    await run();
  } finally {
    style.remove();
  }
};

test("the pane says the container's inner radius and its two colours while the page is the last thing in it", () =>
  withTokens(async () => {
    const p = await pane({ tabs: [userTab("root", "https://example.com/")], container: ROUNDED });
    await settle(30);
    const sent = lastViewport(p);
    assert.equal(sent.radius, 7, "the container's 8 px less its hairline");
    assert.equal(sent.ground, "#f6f6f7", "what the container sits on");
    assert.equal(
      sent.hairline,
      "#ddddde",
      "the hairline's own colour over the toolbar's, which is what shows at its edges",
    );
  }));

test("a strip under the page, or no rounded container, and the page is square at the bottom: radius 0", () =>
  withTokens(async () => {
    const p = await pane({ tabs: [userTab("root", "https://example.com/")], container: ROUNDED });
    await settle(30);
    assert.equal(lastViewport(p).radius, 7);
    await p.emit({ type: "notice", chatId: "root", tabId: idOf("you"), kind: "popup", text: "x" });
    await settle(30);
    assert.equal(p.notice(), "x");
    assert.equal(
      lastViewport(p).radius,
      0,
      "a notice is drawn under the page, which is square there",
    );
    await click(p.button("Dismiss"));
    await settle(30);
    assert.equal(lastViewport(p).radius, 7, "and the corners are back when it goes");
    const bare = await pane({ tabs: [userTab("root", "https://example.com/")] });
    await settle(30);
    assert.equal(lastViewport(bare).radius, 0, "no container to follow");
    const flat = await pane({
      tabs: [userTab("root", "https://example.com/")],
      container: { borderRadius: "0px" },
    });
    await settle(30);
    assert.equal(lastViewport(flat).radius, 0, "a container with a square bottom");
  }));

test("a change of theme sends the corners' new colours, with the page where it was", () =>
  withTokens(async () => {
    const p = await pane({ tabs: [userTab("root", "https://example.com/")], container: ROUNDED });
    await settle(30);
    const light = lastViewport(p);
    assert.equal(light.ground, "#f6f6f7");
    const dark = document.createElement("style");
    dark.textContent = ":root{--inset:#39393b;--card:#2f2f30;--line:rgba(255,255,255,.1)}";
    document.head.appendChild(dark);
    try {
      document.documentElement.setAttribute("data-theme", "dark");
      await settle(60);
      const sent = lastViewport(p);
      assert.deepEqual(
        [sent.ground, sent.hairline, sent.radius, sent.rect],
        ["#2f2f30", "#444445", 7, light.rect],
      );
    } finally {
      document.documentElement.removeAttribute("data-theme");
      dark.remove();
    }
  }));
