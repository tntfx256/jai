// The address list as a person uses it: the real BrowserHost and BrowserPane rendered into a DOM, with a fake of the main process's browser
// API (and its address list) that records every call. The matching is the main process's and is tested there (browser-history-match.test.mjs);
// here the rows are what the fake says, and the rules are the pane's: when the list shows, what the keys do, what a press does, and how the
// page's view gives way to it.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";
import { createBrowserTabs } from "../renderer/src/mac/browserTabs.ts";

const { BrowserHost } = await load("BrowserHost");
await stopEsbuild();
const h = React.createElement;
const { click, key, type, run, settle } = dom;

const STILL = "data:image/jpeg;base64,AAAA";
const FERRY = "https://ferries.example/timetable/buyukada";
const page = (url) => ({
  url,
  title: url ? new URL(url).host : "",
  loading: false,
  canGoBack: true,
  canGoForward: false,
  security: "secure",
  page: url ? "page" : "empty",
});
const userTab = (url) => ({ chatId: "root", tabId: "t1", opened: 1, ...page(url) });
const agentTab = (url, { busy = false } = {}) => ({
  chatId: "root",
  tabId: "t2",
  opened: 2,
  ...page(url),
  agent: { chatId: "agent-chat", busy, stopped: false },
});

/** A row as the main process sends it: nothing is marked unless the test says so. */
const row = (url, title = "", extra = {}) => {
  const u = new URL(url);
  const where = u.host.replace(/^www\./, "") + (u.pathname === "/" ? "" : u.pathname) + u.search;
  return { url, title, where, titleRanges: [], whereRanges: [], ...extra };
};
const ROWS = [
  row("https://ferries.example/timetable/buyukada", "Büyükada ferries", {
    titleRanges: [[9, 12]],
    whereRanges: [[0, 3]],
  }),
  row("https://ferries.example/fares", "Ferry fares", {
    titleRanges: [[0, 3]],
    whereRanges: [[0, 3]],
  }),
  row("https://ferrymap.example/routes", "", { whereRanges: [[0, 3]] }),
];

/** The main process's browser API as the pane sees it, with an address list: every call recorded, answers held back when a test says. */
function fakeApi({
  still = STILL,
  answer = () => ROWS,
  withHistory = true,
  holdRemove = null,
} = {}) {
  const calls = [];
  const searches = [];
  const removed = [];
  const events = new Set();
  const record =
    (name, result) =>
    async (...args) => {
      calls.push([name, ...args]);
      return result;
    };
  const api = {
    open: record("open", { ok: true }),
    go: record("go", { ok: true }),
    nav: record("nav"),
    close: record("close"),
    still: record("still", still),
    menu: record("menu", null),
    viewport: (payload) => void calls.push(["viewport", payload]),
    onEvent: (callback) => (events.add(callback), () => events.delete(callback)),
    onCommand: () => () => {},
    onKey: () => () => {},
    tabs: async () => [],
  };
  if (withHistory)
    api.history = {
      search: (query) => {
        searches.push(query);
        return Promise.resolve(answer(query));
      },
      remove: async (url) => {
        removed.push(url);
        // A reply that comes when the test lets it.
        if (holdRemove) await holdRemove;
        return true;
      },
    };
  return {
    api,
    calls,
    searches,
    removed,
    called: (name) => calls.filter((call) => call[0] === name),
    emit: (event) => run(() => events.forEach((callback) => callback(event))),
  };
}

const mounted = [];
async function pane({ tabs = [userTab(FERRY)], ...options } = {}) {
  const main = fakeApi(options);
  window.jai = { browser: main.api, openLinkWith: async () => {} };
  const store = createBrowserTabs();
  store.connect(main.api);
  for (const tab of tabs.some((tab) => tab.tabId === "t1") ? tabs : [userTab(""), ...tabs])
    store.dispatch({ type: "event", event: { type: "state", tab } });
  const view = await dom.mount(
    h(BrowserHost, {
      chatId: "root",
      tabs: store,
      stopAgent: async () => ({}),
      locationRequest: 0,
    }),
  );
  mounted.push(view);
  const root = view.container;
  const q = (selector) => root.querySelector(selector);
  return {
    ...main,
    root,
    q,
    field: () => q(".br-url"),
    input: () => q("input.br-input"),
    list: () => q(".br-suggest"),
    anchor: () => q(".br-suggest-anchor"),
    options: () => [...root.querySelectorAll(".br-sg")],
    tabs: () => [...root.querySelectorAll('[role="tab"]')],
    /** Edits the address and types `text` into it. */
    async typeAddress(text) {
      await click(q(".br-url"));
      await type(q("input.br-input"), text);
      await settle(5);
    },
  };
}
afterEach(async () => {
  while (mounted.length) await mounted.pop().unmount();
  delete dom.document.hasFocus;
});
after(() => dom.close());

const texts = (elements) => elements.map((element) => element.textContent.trim());
/** A keydown on the field that is part of an input method's composition. */
const composing = (input, keyName, extra = {}) =>
  run(() =>
    input.dispatchEvent(
      new dom.win.KeyboardEvent("keydown", {
        key: keyName,
        isComposing: true,
        bubbles: true,
        cancelable: true,
        ...extra,
      }),
    ),
  );
const press = async (element, type = "mousedown") => {
  const event = new dom.win.MouseEvent(type, { bubbles: true, cancelable: true });
  await run(() => element.dispatchEvent(event));
  return event;
};

/* ---------- When the list shows ---------- */

test("an address that is not typed over is not asked about: the one a tab opens with, nothing, or only spaces", async () => {
  const p = await pane();
  await click(p.field());
  await settle(5);
  assert.notEqual(p.input(), null, "the field is open with the address in it");
  assert.deepEqual(p.searches, []);
  assert.equal(p.list(), null);
  await type(p.input(), "");
  await type(p.input(), "   ");
  await settle(5);
  assert.deepEqual(p.searches, [], "spaces are not a query");
  assert.equal(p.list(), null, "and nothing is listed");
});

test("typing lists the pages that match, with the letters that matched in bold, the title above the address, a globe and a ×", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  assert.deepEqual(p.searches, ["fer"]);
  const list = p.list();
  assert.notEqual(list, null);
  assert.equal(list.getAttribute("role"), "listbox");
  assert.equal(list.getAttribute("aria-label"), "Addresses you visited");
  assert.deepEqual(
    texts(p.options()),
    [
      "Büyükada ferriesferries.example/timetable/buyukada",
      "Ferry faresferries.example/fares",
      "ferrymap.example/routes",
    ].map((text) => text),
  );
  const [first, , third] = p.options();
  assert.deepEqual(texts([...first.querySelectorAll(".br-sg-title mark")]), ["fer"]);
  assert.deepEqual(texts([...first.querySelectorAll(".br-sg-url mark")]), ["fer"]);
  assert.equal(first.querySelector(".br-sg-title").textContent, "Büyükada ferries");
  assert.equal(third.querySelector(".br-sg-title"), null, "a page with no title has one line");
  assert.equal(third.querySelector(".br-sg-url").hasAttribute("data-only"), true);
  for (const option of p.options()) {
    assert.ok(option.querySelector(".br-sg-icon svg"), "the globe");
    assert.ok(option.querySelector("button.br-sg-remove"), "a ×");
    assert.equal(option.querySelector("img"), null, "no site icon");
  }
  assert.equal(
    first.getAttribute("title"),
    "Büyükada ferries\nhttps://ferries.example/timetable/buyukada",
  );
  assert.equal(
    p.options()[0].querySelector(".br-sg-remove").getAttribute("aria-label"),
    "Remove Büyükada ferries from history",
  );
  assert.equal(
    third.querySelector(".br-sg-remove").getAttribute("aria-label"),
    "Remove ferrymap.example/routes from history",
  );
});

test("each key asks again, and an answer for text that has been typed over is dropped", async () => {
  const held = [];
  const p = await pane({
    answer: (query) => new Promise((resolve) => held.push({ query, resolve })),
  });
  await click(p.field());
  await type(p.input(), "f");
  await type(p.input(), "fe");
  await type(p.input(), "fer");
  assert.deepEqual(p.searches, ["f", "fe", "fer"]);
  // The answers come in the wrong order: the newest first, the oldest last.
  await run(() => held[2].resolve([row("https://new.example/", "New")]));
  await run(() => held[0].resolve([row("https://old.example/", "Old")]));
  await run(() => held[1].resolve([row("https://older.example/", "Older")]));
  assert.deepEqual(texts(p.options()), ["Newnew.example"]);
});

test("an answer that comes after the edit has ended opens nothing", async () => {
  const held = [];
  const p = await pane({
    answer: (query) => new Promise((resolve) => held.push({ query, resolve })),
  });
  await click(p.field());
  await type(p.input(), "fer");
  // No list is showing yet, so Escape ends the edit.
  await key(p.input(), "Escape");
  assert.equal(p.input(), null, "the edit is over");
  await run(() => held[0].resolve(ROWS));
  assert.equal(p.list(), null);
});

test("a main process with no list, or an answer that fails, leaves a plain field", async () => {
  const none = await pane({ withHistory: false });
  await none.typeAddress("fer");
  assert.equal(none.list(), null);
  assert.equal(none.input().getAttribute("role"), null, "a plain field: no combobox");
  const failing = await pane({
    answer: () => Promise.reject(new Error("SENTINEL")),
  });
  await failing.typeAddress("fer");
  assert.equal(failing.list(), null);
  assert.notEqual(failing.input(), null, "and the edit goes on");
});

test("with nothing to show there is no list: Return opens what was typed", async () => {
  const p = await pane({ answer: () => [] });
  await p.typeAddress("nowhere.example");
  assert.equal(p.list(), null);
  assert.equal(p.input().getAttribute("aria-expanded"), "false");
  await key(p.input(), "Enter");
  assert.deepEqual(p.called("go").at(-1).slice(1), ["root", "nowhere.example", "t1"]);
});

/* ---------- The field is a combobox ---------- */

test("the field is a combobox: expanded while the list shows, naming the list and the row the keyboard is on", async () => {
  const p = await pane();
  await click(p.field());
  const input = p.input();
  assert.equal(input.getAttribute("role"), "combobox");
  assert.equal(input.getAttribute("aria-autocomplete"), "list");
  assert.equal(input.getAttribute("aria-expanded"), "false");
  await type(input, "fer");
  await settle(5);
  const id = p.list().id;
  assert.ok(id);
  assert.equal(input.getAttribute("aria-expanded"), "true");
  assert.equal(input.getAttribute("aria-controls"), id);
  assert.equal(
    input.getAttribute("aria-activedescendant"),
    null,
    "no row until the keyboard moves to one",
  );
  assert.deepEqual(
    p.options().map((option) => option.getAttribute("aria-selected")),
    ["false", "false", "false"],
  );
  await key(input, "ArrowDown");
  assert.equal(input.getAttribute("aria-activedescendant"), p.options()[0].id);
  assert.equal(p.options()[0].id, `${id}-0`);
  assert.deepEqual(
    p.options().map((option) => option.getAttribute("aria-selected")),
    ["true", "false", "false"],
  );
  assert.equal(p.options()[0].hasAttribute("data-active"), true);
});

test("↓ and ↑ move through the rows and through the text as typed between the last and the first; the text is never changed", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  const at = () =>
    p.options().findIndex((option) => option.getAttribute("aria-selected") === "true");
  const event = async (name) => {
    const e = new dom.win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    await run(() => p.input().dispatchEvent(e));
    return e;
  };
  assert.equal(at(), -1);
  const first = await event("ArrowDown");
  assert.equal(first.defaultPrevented, true, "the caret does not jump");
  assert.equal(at(), 0);
  await event("ArrowDown");
  await event("ArrowDown");
  assert.equal(at(), 2);
  await event("ArrowDown");
  assert.equal(at(), -1, "past the last: the text as typed");
  await event("ArrowDown");
  assert.equal(at(), 0);
  await event("ArrowUp");
  assert.equal(at(), -1);
  await event("ArrowUp");
  assert.equal(at(), 2, "from the text, up is the last row");
  assert.equal(p.input().value, "fer", "the field still says what was typed");
});

test("Return opens the row the keyboard is on, and the text as typed when it is on none", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  await key(p.input(), "ArrowDown");
  await key(p.input(), "ArrowDown");
  await key(p.input(), "Enter");
  await settle(5);
  assert.deepEqual(
    p.called("go").map((call) => call.slice(1)),
    [["root", "https://ferries.example/fares", "t1"]],
  );
  assert.equal(p.input(), null, "the edit is over");
  assert.equal(p.list(), null);
  // With the keyboard on no row it is the text.
  await p.typeAddress("fer");
  await key(p.input(), "Enter");
  await settle(5);
  assert.deepEqual(p.called("go").at(-1).slice(1), ["root", "fer", "t1"]);
});

test("Escape closes the list and keeps the field and its text; the next Escape ends the edit; typing opens the list again", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  assert.notEqual(p.list(), null);
  await key(p.input(), "ArrowDown");
  await key(p.input(), "Escape");
  assert.equal(p.list(), null, "the list is gone");
  assert.notEqual(p.input(), null, "the field is not");
  assert.equal(p.input().value, "fer");
  assert.equal(p.input().getAttribute("aria-expanded"), "false");
  assert.equal(p.input().getAttribute("aria-activedescendant"), null);
  await type(p.input(), "ferr");
  await settle(5);
  assert.notEqual(p.list(), null, "typing again opens it");
  assert.equal(
    p.options().filter((option) => option.getAttribute("aria-selected") === "true").length,
    0,
  );
  await key(p.input(), "Escape");
  await key(p.input(), "Escape");
  assert.equal(p.input(), null, "the second one ends the edit");
  assert.deepEqual(p.called("go"), [], "and nothing was opened");
});

test("↓ opens a list that Escape closed, and Tab closes it without opening anything", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  await key(p.input(), "Escape");
  assert.equal(p.list(), null);
  await key(p.input(), "ArrowDown");
  assert.notEqual(p.list(), null, "↓ brings it back");
  await key(p.input(), "Tab");
  assert.equal(p.list(), null, "Tab closes it");
  assert.deepEqual(p.called("go"), []);
});

test("leaving the field for somewhere else in the app ends the edit and the list with it", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  assert.notEqual(p.list(), null);
  await run(() => p.input().blur());
  assert.equal(p.input(), null);
  assert.equal(p.list(), null);
});

/* ---------- A press in the list ---------- */

test("a press in the list does not take the keyboard from the field, so the edit goes on; a click opens the row", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  const option = p.options()[1];
  const down = await press(option);
  assert.equal(down.defaultPrevented, true, "the field keeps the keyboard");
  assert.equal(p.list().querySelector("button") !== null, true);
  assert.notEqual(p.input(), null, "still editing");
  await click(option);
  await settle(5);
  assert.deepEqual(
    p.called("go").map((call) => call.slice(1)),
    [["root", "https://ferries.example/fares", "t1"]],
  );
  assert.equal(p.input(), null);
});

test("× forgets that address and nothing else: the row goes, the field stays, the row is not opened, and the list is asked again", async () => {
  const p = await pane({
    answer: () => (p.removed.length ? ROWS.slice(1) : ROWS),
  });
  await p.typeAddress("fer");
  assert.equal(p.options().length, 3);
  const remove = p.options()[0].querySelector(".br-sg-remove");
  const down = await press(remove);
  assert.equal(down.defaultPrevented, true);
  await click(remove);
  await settle(5);
  assert.deepEqual(p.removed, ["https://ferries.example/timetable/buyukada"]);
  assert.deepEqual(p.called("go"), [], "the row was not opened by the click on its ×");
  assert.notEqual(p.input(), null, "still editing");
  assert.equal(p.input().value, "fer");
  assert.deepEqual(texts(p.options()), [
    "Ferry faresferries.example/fares",
    "ferrymap.example/routes",
  ]);
  assert.equal(p.searches.length, 2, "and the list was asked again");
});

test("× on the last row closes the list; the keyboard row stays where it was after a removal above it", async () => {
  const p = await pane({ answer: () => (p.removed.length ? [] : [ROWS[0]]) });
  await p.typeAddress("ferries.ex");
  await click(p.options()[0].querySelector(".br-sg-remove"));
  await settle(5);
  assert.equal(p.list(), null);
  assert.notEqual(p.input(), null);
  const q = await pane({ answer: () => (q.removed.length ? ROWS.slice(1) : ROWS) });
  await q.typeAddress("fer");
  await key(q.input(), "ArrowDown");
  await key(q.input(), "ArrowDown");
  await key(q.input(), "ArrowDown");
  assert.equal(q.options()[2].getAttribute("aria-selected"), "true");
  await click(q.options()[0].querySelector(".br-sg-remove"));
  await settle(5);
  assert.equal(q.options().length, 2);
  assert.equal(
    q.options()[1].getAttribute("aria-selected"),
    "true",
    "still on the same page: it moved up by one",
  );
});

/* ---------- Input methods ---------- */

test("a key that belongs to an input method is the method's: it does not move, choose, close or open anything", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  await key(p.input(), "ArrowDown");
  await composing(p.input(), "ArrowDown");
  await composing(p.input(), "ArrowUp");
  assert.equal(p.options()[0].getAttribute("aria-selected"), "true", "the highlight did not move");
  await composing(p.input(), "Enter");
  await composing(p.input(), "Enter", { isComposing: false, keyCode: 229 });
  await settle(5);
  assert.deepEqual(
    p.called("go"),
    [],
    "Return committed the text of the method, and nothing was opened",
  );
  assert.notEqual(p.input(), null);
  await composing(p.input(), "Escape");
  assert.notEqual(p.list(), null, "Escape cancelled the composition, not the list");
  await composing(p.input(), "Escape", { isComposing: false, keyCode: 229 });
  assert.notEqual(p.input(), null);
});

test("the text a method writes is asked about like any other, in the form it is in when typed", async () => {
  const p = await pane();
  await click(p.field());
  await type(p.input(), "کشتی");
  await type(p.input(), "İstanbul");
  assert.deepEqual(p.searches, ["کشتی", "İstanbul"]);
});

/* ---------- Where the list is, and when ---------- */

test("the list is in the toolbar under the address row; in a tab an agent works in it is under the agent strip, so Stop stays in view", async () => {
  const plain = await pane();
  await plain.typeAddress("fer");
  assert.equal(plain.anchor().parentElement.className, "br-toolbar");
  assert.equal(plain.anchor().previousElementSibling.className.includes("br-address"), true);
  assert.equal(plain.anchor().hasAttribute("data-below"), false);
  const driven = await pane({ tabs: [agentTab("https://acme.com/calendar", { busy: true })] });
  await click(driven.tabs()[1]);
  await driven.typeAddress("fer");
  const anchor = driven.anchor();
  assert.equal(anchor.hasAttribute("data-below"), true);
  assert.equal(
    anchor.previousElementSibling.className.includes("br-drive"),
    true,
    "after the strip, not over it",
  );
  assert.ok(driven.q(".br-drive button"), "Stop is there");
  assert.equal(driven.q(".br-toolbar .br-suggest-anchor"), null);
});

/** Geometry for the two boxes the overlay check measures: happy-dom lays nothing out. */
function geometry() {
  const proto = dom.win.Element.prototype;
  const real = proto.getBoundingClientRect;
  const box = (left, top, width, height) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
  });
  proto.getBoundingClientRect = function () {
    if (this.classList?.contains("br-slot")) return box(0, 100, 400, 300);
    if (this.classList?.contains("br-suggest")) return box(8, 90, 380, 140);
    return real.call(this);
  };
  return () => (proto.getBoundingClientRect = real);
}
const lastViewport = (p) => p.called("viewport").findLast(([, payload]) => payload.rect)?.[1];

test("over a page with a view the list is laid out hidden until the view has been swapped for its still, and the view stays down while it shows", async () => {
  const restore = geometry();
  try {
    const p = await pane({ still: STILL });
    await settle(30);
    assert.equal(lastViewport(p).still, false, "the page is live");
    // The page takes its time to be captured.
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    p.api.still = async (...args) => (p.calls.push(["still", ...args]), slow.then(() => STILL));
    const stills = p.called("still").length;
    await p.typeAddress("fer");
    // The list is in the DOM at once (it is what the check measures) and not to be seen.
    assert.notEqual(p.list(), null);
    assert.equal(
      p.anchor().hasAttribute("data-pending"),
      true,
      "hidden at first: the page's view would paint over it",
    );
    await settle(50);
    assert.equal(p.called("still").length > stills, true, "the page was asked for its still");
    assert.equal(
      p.anchor().hasAttribute("data-pending"),
      true,
      "and until it has it the list is not shown",
    );
    release();
    await settle(400);
    assert.equal(
      p.q(".br-still-img")?.getAttribute("src"),
      STILL,
      "the still is drawn where the page was",
    );
    assert.equal(
      lastViewport(p).still,
      true,
      "the main process takes the view, and the corners with it, off the screen",
    );
    assert.equal(p.anchor().hasAttribute("data-pending"), false, "and now the list shows");
    assert.equal(lastViewport(p).editing, true, "the address is still being typed");
    // The list goes: the page's view comes back, and the still after a moment.
    await key(p.input(), "Escape");
    await settle(400);
    assert.equal(lastViewport(p).still, false);
    assert.equal(p.q(".br-still-img"), null);
  } finally {
    restore();
  }
});

test("typing never waits for the still: the field takes every key while the page is being captured, and the rows follow", async () => {
  const restore = geometry();
  try {
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    const p = await pane({ answer: (query) => [row(`https://${query}.example/`, query)] });
    await settle(30);
    p.api.still = () => slow.then(() => STILL);
    await click(p.field());
    for (const text of ["f", "fe", "fer", "ferr"]) await type(p.input(), text);
    await settle(10);
    assert.equal(p.input().value, "ferr");
    assert.deepEqual(p.searches, ["f", "fe", "fer", "ferr"]);
    assert.deepEqual(
      texts(p.options()),
      ["ferrferr.example"],
      "the rows are the newest text's, while the still is not there yet",
    );
    assert.equal(p.anchor().hasAttribute("data-pending"), true);
    release();
  } finally {
    restore();
  }
});

test("over a page that has no view to swap the list shows at once", async () => {
  const empty = await pane({ tabs: [] });
  await click(empty.q(".br-url"));
  await type(empty.input(), "fer");
  await settle(5);
  assert.notEqual(empty.list(), null);
  assert.equal(empty.anchor().hasAttribute("data-pending"), false);
  const failed = await pane({ tabs: [{ ...userTab("https://down.example/"), page: "failed" }] });
  await failed.typeAddress("fer");
  assert.equal(failed.anchor().hasAttribute("data-pending"), false);
});

test("a list of no rows measures nothing: the page's view is not swapped for it", async () => {
  const restore = geometry();
  try {
    const p = await pane({ answer: () => [] });
    await settle(30);
    const stills = p.called("still").length;
    await p.typeAddress("ferries.ex");
    await settle(300);
    assert.equal(p.called("still").length, stills, "no still was taken");
    assert.equal(lastViewport(p).still, false);
  } finally {
    restore();
  }
});

/* ---------- Whose tab, and what else ends the edit ---------- */

test("a row opens in the tab on show, one an agent works in included, and its strip and Stop stay while the list shows", async () => {
  const p = await pane({ tabs: [agentTab("https://acme.com/calendar", { busy: true })] });
  await click(p.tabs()[1]);
  await p.typeAddress("fer");
  await key(p.input(), "ArrowDown");
  await key(p.input(), "Enter");
  await settle(5);
  assert.deepEqual(
    p.called("go").map((call) => call.slice(1)),
    [["root", "https://ferries.example/timetable/buyukada", "t2"]],
  );
  assert.equal(p.list(), null);
});

test("the person pressing in the page ends the edit and the list with it, for the tab that was pressed and not another", async () => {
  const restore = geometry();
  try {
    const p = await pane();
    await settle(30);
    await p.typeAddress("fer");
    await settle(300);
    assert.equal(lastViewport(p).still, true, "the list is up and the page is a still");
    await p.emit({ type: "pressed", chatId: "root", tabId: "t9" });
    assert.notEqual(p.list(), null, "a press in another tab's page is nothing to this field");
    await p.emit({ type: "pressed", chatId: "root", tabId: "t1" });
    assert.equal(p.input(), null);
    assert.equal(p.list(), null);
    await settle(400);
    assert.equal(lastViewport(p).still, false, "the page's view comes back");
    assert.equal(lastViewport(p).editing, false);
  } finally {
    restore();
  }
});

test("a tab switched to while a list shows takes the list with the edit: another tab is another page", async () => {
  const p = await pane({ tabs: [userTab(FERRY), agentTab("https://acme.com/calendar")] });
  await p.typeAddress("fer");
  assert.notEqual(p.list(), null);
  await click(p.tabs()[1]);
  await settle(5);
  assert.equal(p.list(), null);
  assert.equal(p.input(), null);
});

/* ---------- The field's own keys, and a long paste ---------- */

/** A keydown on the field; the event says whether the pane took the key from the field. */
const arrow = async (input, name, extra = {}) => {
  const event = new dom.win.KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  await run(() => input.dispatchEvent(event));
  return event.defaultPrevented;
};

test("the arrows are the field's own where there is no list to move in: ↑ and ↓ go to the ends of the text, and with a modifier they select", async () => {
  // No list at all (the main process has none), then a list that has nothing, then one that is closed.
  for (const p of [await pane({ withHistory: false }), await pane({ answer: () => [] })]) {
    await p.typeAddress("ferries.ex");
    for (const name of ["ArrowDown", "ArrowUp"])
      for (const extra of [{}, { shiftKey: true }, { altKey: true }, { metaKey: true }])
        assert.equal(
          await arrow(p.input(), name, extra),
          false,
          `${name} ${JSON.stringify(extra)}`,
        );
  }
  const p = await pane();
  await p.typeAddress("ferries.ex");
  assert.notEqual(p.list(), null);
  await key(p.input(), "Escape");
  assert.equal(p.list(), null);
  assert.equal(
    await arrow(p.input(), "ArrowUp"),
    false,
    "↑ has nothing to do in a closed list: it is the field's",
  );
  assert.equal(await arrow(p.input(), "ArrowDown", { shiftKey: true }), false, "⇧↓ selects");
  assert.equal(p.list(), null, "and it did not bring the list back");
  assert.equal(await arrow(p.input(), "ArrowDown"), true, "↓ brings the closed list back");
  assert.notEqual(p.list(), null);
});

test("with the list showing, plain ↑ and ↓ are the list's, and the same keys with a modifier are still the field's", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  const selected = () =>
    p.options().findIndex((option) => option.getAttribute("aria-selected") === "true");
  for (const extra of [
    { shiftKey: true },
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
  ]) {
    assert.equal(await arrow(p.input(), "ArrowDown", extra), false, JSON.stringify(extra));
    assert.equal(await arrow(p.input(), "ArrowUp", extra), false, JSON.stringify(extra));
  }
  assert.equal(selected(), -1, "no row moved");
  assert.equal(await arrow(p.input(), "ArrowDown"), true);
  assert.equal(selected(), 0);
  assert.equal(await arrow(p.input(), "ArrowUp"), true);
  assert.equal(selected(), -1);
});

test("a long address pasted into the field asks for its first 256 characters, never a text the main process would refuse", async () => {
  const p = await pane();
  await click(p.field());
  const long = "https://ferries.example/" + "a".repeat(300);
  await type(p.input(), long);
  await settle(5);
  assert.equal(p.searches.length, 1);
  assert.equal(p.searches[0].length, 256);
  assert.equal(p.searches[0], long.slice(0, 256));
  assert.equal(p.input().value, long, "the field keeps all of it");
  assert.notEqual(p.list(), null);
});

/* ---------- Rows of text that has been typed over, and a list that was closed ---------- */

test("a row the keyboard was on does not stay on while the text changes: Return opens what is typed, not the row of the text before", async () => {
  let hold = false;
  const held = [];
  const p = await pane({
    answer: () => (hold ? new Promise((resolve) => held.push(resolve)) : ROWS),
  });
  await p.typeAddress("fer");
  await key(p.input(), "ArrowDown");
  assert.equal(p.input().getAttribute("aria-activedescendant"), p.options()[0].id);
  hold = true;
  await type(p.input(), "fer.example/new");
  assert.equal(p.input().getAttribute("aria-activedescendant"), null, "at once, before any answer");
  assert.equal(
    p.options().filter((option) => option.getAttribute("aria-selected") === "true").length,
    0,
  );
  await key(p.input(), "Enter");
  await settle(5);
  assert.deepEqual(
    p.called("go").map((call) => call.slice(1)),
    [["root", "fer.example/new", "t1"]],
  );
});

test("rows of the text before are not walked into while the answer for the text now is on its way", async () => {
  let hold = false;
  const p = await pane({ answer: () => (hold ? new Promise(() => {}) : ROWS) });
  await p.typeAddress("fer");
  hold = true;
  await type(p.input(), "zzz");
  await settle(5);
  assert.equal(p.options().length, 3, "they stay, as a list does between two keys");
  await key(p.input(), "ArrowDown");
  assert.equal(
    p.input().getAttribute("aria-activedescendant"),
    null,
    "but ↓ does not go into them",
  );
  await key(p.input(), "Enter");
  await settle(5);
  assert.deepEqual(
    p.called("go").map((call) => call.slice(1)),
    [["root", "zzz", "t1"]],
  );
});

test("Escape closes the list for good until the next key: an answer that was on its way does not open it again", async () => {
  let hold = false;
  const held = [];
  const p = await pane({
    answer: () => (hold ? new Promise((resolve) => held.push(resolve)) : ROWS),
  });
  await p.typeAddress("fer");
  hold = true;
  await type(p.input(), "ferr");
  await key(p.input(), "Escape");
  assert.equal(p.list(), null);
  await run(() => held[0](ROWS));
  await settle(5);
  assert.equal(p.list(), null, "the late answer did not reopen it");
  assert.notEqual(p.input(), null);
  // ↓ asks again for the text that is there, and the list comes back with its answer.
  hold = false;
  await key(p.input(), "ArrowDown");
  await settle(5);
  assert.notEqual(p.list(), null);
  assert.equal(p.searches.at(-1), "ferr");
});

/* ---------- A page's dialog closes the list ---------- */

const asks = (p, id = "d1") =>
  p.emit({
    type: "dialog",
    chatId: "root",
    tabId: "t1",
    dialog: {
      id,
      type: "confirm",
      source: { host: "ferries.example" },
      message: "Leave?",
      repeat: false,
    },
  });
const dialogGone = (p, id = "d1") =>
  p.emit({ type: "dialog-closed", chatId: "root", tabId: "t1", id });

test("a page's dialog closes the list and keeps the field, its text and the keyboard; typing does not open it over the card", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  const input = p.input();
  assert.notEqual(p.list(), null);
  await key(input, "ArrowDown");
  await asks(p);
  assert.notEqual(p.q("[data-page-dialog]"), null, "the card is up");
  assert.equal(p.list(), null, "and the list is gone");
  assert.equal(p.input() === input && document.activeElement === input, true);
  assert.equal(input.value, "fer");
  assert.equal(input.getAttribute("aria-expanded"), "false");
  const asked = p.searches.length;
  await type(input, "ferr");
  await key(input, "ArrowDown");
  await settle(5);
  assert.equal(p.list(), null);
  assert.equal(p.searches.length, asked, "nothing is asked while there is no list to show it in");
  await key(input, "Enter");
  assert.deepEqual(
    p.called("go").map((call) => call[2]),
    ["ferr"],
    "Return opens what is typed, not the row the keyboard was on",
  );
});

test("one Escape ends the edit while the card is up, as there is no list to close first", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  await asks(p);
  await key(p.input(), "Escape");
  assert.equal(p.input(), null);
  assert.deepEqual(p.called("go"), []);
});

test("an answer that was on its way when the dialog came opens nothing over the card", async () => {
  const held = [];
  const p = await pane({ answer: () => new Promise((resolve) => held.push(resolve)) });
  await p.typeAddress("fer");
  await asks(p);
  await run(() => held[0](ROWS));
  await settle(5);
  assert.equal(p.list(), null);
});

test("the list comes back for what is typed once the card is gone, and not if the typing has ended", async () => {
  const p = await pane();
  await p.typeAddress("fer");
  await asks(p);
  await type(p.input(), "ferr");
  await dialogGone(p);
  await settle(5);
  assert.equal(p.searches.at(-1), "ferr");
  assert.notEqual(p.list(), null);
  await asks(p, "d2");
  await key(p.input(), "Escape");
  await dialogGone(p, "d2");
  await settle(5);
  assert.equal(p.list(), null);
});

test("a dialog in one tab does not touch the list in another", async () => {
  const p = await pane({
    tabs: [userTab(FERRY), agentTab("https://acme.com/calendar")],
  });
  await click(p.tabs()[1]);
  await p.typeAddress("fer");
  await asks(p);
  assert.equal(p.q("[data-page-dialog]"), null);
  assert.notEqual(p.list(), null);
});

/* ---------- The keyboard removes a row, and a long list scrolls ---------- */

const shiftKey = async (input, name, extra = {}) => {
  const event = new dom.win.KeyboardEvent("keydown", {
    key: name,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    ...extra,
  });
  await run(() => input.dispatchEvent(event));
  return event.defaultPrevented;
};

test("⇧⌫ and ⇧⌦ on the row the keyboard is on forget its address, as in Chrome; the field stays, and the × is not a thing a screen reader walks to", async () => {
  for (const name of ["Backspace", "Delete"]) {
    const p = await pane({ answer: () => (p.removed.length ? ROWS.slice(1) : ROWS) });
    await p.typeAddress("fer");
    assert.equal(await shiftKey(p.input(), name), false, "no row: the field's own key");
    assert.deepEqual(p.removed, []);
    await key(p.input(), "ArrowDown");
    await key(p.input(), "ArrowDown");
    assert.equal(
      await shiftKey(p.input(), name, { ctrlKey: true }),
      false,
      "with another modifier it is not this key",
    );
    assert.equal(await shiftKey(p.input(), name, { metaKey: true }), false);
    assert.deepEqual(p.removed, []);
    assert.equal(await shiftKey(p.input(), name), true, name);
    await settle(5);
    assert.deepEqual(p.removed, ["https://ferries.example/fares"], name);
    assert.notEqual(p.input(), null, "still editing");
    assert.equal(p.input().value, "fer");
    assert.equal(p.options().length, 2);
    // A plain Backspace is the field's, with the list showing.
    const plain = new dom.win.KeyboardEvent("keydown", {
      key: name,
      bubbles: true,
      cancelable: true,
    });
    await run(() => p.input().dispatchEvent(plain));
    assert.equal(plain.defaultPrevented, false);
  }
  const p = await pane();
  await p.typeAddress("fer");
  for (const option of p.options())
    assert.equal(option.querySelector(".br-sg-remove").getAttribute("aria-hidden"), "true");
});

test("the list has a height of its own and scrolls, so the eighth row is reachable in the smallest window, and the row the keyboard moves to is scrolled into view", async () => {
  const css = await readFile(
    join(desktopRoot, "renderer", "src", "mac", "styles", "03-browser.css"),
    "utf8",
  );
  const block = css.match(/\n\.br-suggest \{[^}]*\}/)?.[0] ?? "";
  assert.match(block, /max-height:\s*min\([^;]*vh[^;]*\);/);
  assert.match(block, /overflow-y:\s*auto;/);
  assert.match(block, /overscroll-behavior:\s*contain;/);
});

test("the row the keyboard moves to is scrolled into view by the list's own scroll, never by scrollIntoView, which would move what the list sits in", async () => {
  const eight = Array.from({ length: 8 }, (_, i) => row(`https://s${i}.example/`, `Site ${i}`));
  const proto = dom.win.Element.prototype;
  const real = proto.scrollIntoView;
  let into = 0;
  proto.scrollIntoView = () => void (into += 1);
  try {
    const p = await pane({ answer: () => eight });
    await p.typeAddress("s");
    // A list three rows high, whose rows are 42 px and start 4 px down (its padding), with a scroll that a test can read.
    const list = p.list();
    let top = 0;
    Object.defineProperty(list, "clientHeight", { value: 126, configurable: true });
    Object.defineProperty(list, "scrollTop", {
      get: () => top,
      set: (value) => {
        top = value;
      },
      configurable: true,
    });
    p.options().forEach((option, i) => {
      Object.defineProperty(option, "offsetTop", { value: 4 + i * 42, configurable: true });
      Object.defineProperty(option, "offsetHeight", { value: 42, configurable: true });
    });
    const down = async () => key(p.input(), "ArrowDown");
    const up = async () => key(p.input(), "ArrowUp");
    await down();
    assert.equal(top, 0, "row 0 is in view");
    await down();
    assert.equal(top, 0, "so is row 1");
    await down();
    assert.equal(top, 8, "row 2 ends at 134, 126 being the height: 8 further down");
    for (let i = 0; i < 5; i++) await down();
    assert.equal(top, 218, "row 7 ends at 344 less 126");
    await up();
    assert.equal(top, 218, "row 6 is in view");
    await up();
    assert.equal(top, 210, "row 5 starts at 214, less the 4 px of padding");
    await up();
    assert.equal(top, 168, "row 4 starts at 172");
    assert.equal(into, 0, "scrollIntoView was never used");
  } finally {
    if (real) proto.scrollIntoView = real;
    else delete proto.scrollIntoView;
  }
});

/* ---------- A key that repeats, and a removal that is answered late ---------- */

test("⇧⌫ held down forgets the row once: a repeat of the key is the field's no more than the list's", async () => {
  const p = await pane({ answer: () => (p.removed.length ? ROWS.slice(1) : ROWS) });
  await p.typeAddress("fer");
  await key(p.input(), "ArrowDown");
  assert.equal(await shiftKey(p.input(), "Backspace"), true);
  await settle(5);
  assert.deepEqual(p.removed, ["https://ferries.example/timetable/buyukada"]);
  for (let i = 0; i < 5; i++)
    assert.equal(
      await shiftKey(p.input(), "Backspace", { repeat: true }),
      true,
      "taken, and nothing done",
    );
  await settle(5);
  assert.deepEqual(p.removed.length, 1, "one row was forgotten");
  assert.equal(p.input().value, "fer", "and the field's text was not eaten");
});

test("× and then Escape before the answer to the removal comes: the list stays closed when it does", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const p = await pane({
    holdRemove: gate,
    answer: () => (p.removed.length ? ROWS.slice(1) : ROWS),
  });
  await p.typeAddress("fer");
  await click(p.options()[0].querySelector(".br-sg-remove"));
  assert.equal(p.options().length, 2, "the row is gone at once");
  await key(p.input(), "Escape");
  assert.equal(p.list(), null);
  assert.notEqual(p.input(), null, "the edit goes on");
  release();
  await settle(10);
  assert.equal(p.searches.length >= 1, true);
  assert.equal(p.list(), null, "the answer that follows the removal did not open it again");
  // The next key does.
  await type(p.input(), "ferr");
  await settle(5);
  assert.notEqual(p.list(), null);
});

test("words with a space: the first row searches Google for them, and Return on it or on no row searches", async () => {
  const p = await pane({ answer: () => [] });
  await p.typeAddress("ferry times");
  await settle(30);
  const rows = p.options();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].textContent.trim(), "Search Google for “ferry times”");
  await key(p.input(), "ArrowDown");
  assert.equal(rows[0].getAttribute("aria-selected"), "true");
  await key(p.input(), "Enter");
  await settle(10);
  assert.deepEqual(p.called("go").at(-1).slice(1), ["root", "ferry times", "t1"]);
});
