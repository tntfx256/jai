// The chat list as the sidebar draws it (renderer/src/mac/ChatSidebar.tsx): what a change draws again. A row is a memoized component with
// its two menus, and takes only what is its own (its title, status, selection, tab stop, drag marks and whether its menu is open) and
// functions that never change, so choosing another chat draws the two rows whose selection changed and not every row of the list. The
// counts come from the benchmark hook (`benchRender("ChatRow")`), which a test bundle has off until the global below is set.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { ChatSidebar, memorySidebarStore, SidebarProvider, CreationDialog } = await load(
  "ChatSidebar",
  "CreationDialog",
  "../../../../../packages/ui/src/components/ui/sidebar",
);
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;

const CHATS = 60;
const chats = Array.from({ length: CHATS }, (_, i) => ({ id: `c${i}`, title: `Chat ${i}` }));
const counts = () => globalThis.__jaiBench.renders;
/** Runs `step` with the render counters on and zeroed, and returns the renders of each counted component during it. */
async function counted(step) {
  globalThis.__JAI_BENCH__ = true;
  globalThis.__jaiBench = { renders: {}, times: {}, open: {} };
  try {
    await step();
    return { rows: counts().ChatRow ?? 0, sidebar: counts().ChatSidebar ?? 0 };
  } finally {
    delete globalThis.__JAI_BENCH__;
  }
}

function props(extra = {}) {
  const log = [];
  return {
    log,
    props: {
      mode: "workspace",
      store: memorySidebarStore({ folders: [], items: { "": chats.map((chat) => chat.id) } }),
      chats,
      active: "c0",
      statusFor: () => null,
      onSelect: (id) => log.push(["select", id]),
      onRename: async () => {},
      onDelete: async (id) => void log.push(["delete", id]),
      onNew: async () => "new",
      onSettings: () => {},
      creation: null,
      onCreationChange: () => {},
      ...extra,
    },
  };
}
const tree = (p) => h(SidebarProvider, null, h(ChatSidebar, p));
async function start(extra) {
  const made = props(extra);
  const mounted = await dom.mount(tree(made.props));
  await dom.settle(30);
  return { ...made, mounted, page: mounted.container };
}
const row = (page, id) => page.querySelector(`[data-chat="${id}"]`);
const selected = (page) =>
  [...page.querySelectorAll('[role="treeitem"][aria-selected="true"]')].map((el) =>
    el.getAttribute("data-chat"),
  );
const dragEvent = (type, y = 0) => {
  const event = new dom.win.Event(type, { bubbles: true, cancelable: true });
  const data = {};
  Object.defineProperty(event, "dataTransfer", {
    value: { effectAllowed: "", setData: (key, value) => (data[key] = value) },
  });
  Object.defineProperty(event, "clientY", { value: y });
  return event;
};

test("a layout refused during recovery is asked again quietly, said if it is refused again, and cleared once it loads", async () => {
  const good = memorySidebarStore({ folders: [], items: { "": ["c0"] } });
  let fail = true;
  const store = {
    ...good,
    load: () =>
      fail ? Promise.reject(new Error("Connection interrupted. Refreshing chat.")) : good.load(),
  };
  const { props: p, mounted, page } = await start({ store, revision: 0 });
  const said = () => page.querySelector(".cl-list-error")?.textContent ?? "";
  assert.equal(said(), "");
  await mounted.rerender(tree({ ...p, revision: 1 }));
  await dom.settle(30);
  assert.match(said(), /Connection interrupted/);
  fail = false;
  await mounted.rerender(tree({ ...p, revision: 2 }));
  await dom.settle(30);
  assert.equal(said(), "");
  await mounted.unmount();
});

test("a row gives its full title on hover, and reads in the direction of its own words", async () => {
  const { mounted, page } = await start({ chats: [{ id: "c0", title: "گفتگوی تازه" }] });
  const shown = row(page, "c0");
  assert.equal(shown.getAttribute("title"), "گفتگوی تازه");
  assert.equal(shown.querySelector(".cl-title").getAttribute("dir"), "auto");
  await mounted.unmount();
});

test("choosing another chat draws the two rows whose selection changed, not the whole list", async () => {
  const { props: p, mounted, page } = await start();
  assert.equal(page.querySelectorAll("[data-chat]").length, CHATS, "every chat has a row");
  assert.deepEqual(selected(page), ["c0"]);
  const drawn = await counted(async () => {
    await mounted.rerender(tree({ ...p, active: "c7" }));
    await dom.settle(5);
  });
  assert.deepEqual(selected(page), ["c7"], "the selection moved");
  // The row that was selected and the row that is: two of the sixty. (The sidebar itself is drawn once for the new selection.)
  assert.equal(drawn.rows, 2, "rows drawn for a switch");
  assert.equal(drawn.sidebar, 1);
  await mounted.unmount();
});

test("a render of the sidebar for anything else draws no row: new functions, a new list with the same chats, a status that did not change", async () => {
  const { props: p, mounted } = await start();
  const drawn = await counted(async () => {
    // What the app does on every render of the shell: functions that are new each time, and (when a chat is marked used) a new list.
    await mounted.rerender(
      tree({
        ...p,
        chats: chats.map((chat) => ({ ...chat, lastUsedAt: "later" })),
        statusFor: () => null,
        onSelect: () => {},
        onDelete: async () => {},
      }),
    );
    await dom.settle(5);
  });
  assert.equal(drawn.sidebar, 1, "the sidebar was drawn");
  assert.equal(drawn.rows, 0, "a row was drawn for something that is not its own");
  await mounted.unmount();
});

test("a row is drawn again when its own title or status changes, and only that row", async () => {
  const { props: p, mounted, page } = await start();
  const renamed = chats.map((chat) => (chat.id === "c3" ? { ...chat, title: "Renamed" } : chat));
  let drawn = await counted(async () => {
    await mounted.rerender(tree({ ...p, chats: renamed }));
    await dom.settle(5);
  });
  assert.equal(drawn.rows, 1);
  assert.equal(row(page, "c3").querySelector(".cl-title").textContent, "Renamed");
  drawn = await counted(async () => {
    await mounted.rerender(
      tree({ ...p, chats: renamed, statusFor: (id) => (id === "c9" ? "working" : null) }),
    );
    await dom.settle(5);
  });
  assert.equal(drawn.rows, 1);
  assert.ok(row(page, "c9").querySelector('.cl-dot[data-kind="working"]'), "the status shows");
  await mounted.unmount();
});

test("focus moving between rows, a menu opening and a drag draw the rows they mark, and nothing else", async () => {
  const { mounted, page } = await start();
  // The roving tab stop: the first row has it, then the one that took focus.
  let drawn = await counted(async () => {
    await dom.run(async () => row(page, "c4").focus());
    await dom.settle(5);
  });
  assert.equal(row(page, "c4").tabIndex, 0);
  assert.equal(row(page, "c0").tabIndex, -1);
  assert.equal(drawn.rows, 2, "the row that lost the tab stop and the one that took it");
  // A menu: its row only.
  drawn = await counted(async () => {
    await dom.click(page.querySelector('[aria-label="More for Chat 5"]'));
    await dom.settle(20);
  });
  assert.equal(drawn.rows, 1, "the row whose menu opened");
  assert.ok(
    [...document.querySelectorAll('[role="menuitem"]')].some(
      (item) => item.textContent === "Rename",
    ),
    "the menu is open",
  );
  await dom.run(async () =>
    document.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await dom.settle(20);
  // A drag: the row dragged, then the rows the drop mark goes through.
  const at = (id, type, y) =>
    dom.run(async () => row(page, id).closest("[data-id]").dispatchEvent(dragEvent(type, y)));
  drawn = await counted(() => at("c10", "dragstart"));
  assert.equal(drawn.rows, 1, "the row that is dragged");
  drawn = await counted(() => at("c12", "dragover", 1e6));
  assert.equal(drawn.rows, 1, "the row the drop mark is on");
  drawn = await counted(() => at("c13", "dragover", 0));
  assert.equal(drawn.rows, 2, "the mark leaves one row and reaches the next");
  drawn = await counted(() => at("c10", "dragend"));
  assert.equal(drawn.rows, 2, "the dragged row and the one with the mark");
  await mounted.unmount();
});

test("the rows use the latest functions of the sidebar, not the ones of the render that drew them", async () => {
  const first = props();
  const mounted = await dom.mount(tree(first.props));
  await dom.settle(30);
  const second = props();
  await mounted.rerender(tree({ ...second.props, store: first.props.store }));
  await dom.settle(5);
  await dom.click(row(mounted.container, "c2"));
  assert.deepEqual(first.log, [], "the first render's onSelect was called");
  assert.deepEqual(second.log, [["select", "c2"]]);
  // A menu item too: Delete calls the latest onDelete.
  await dom.click(mounted.container.querySelector('[aria-label="More for Chat 3"]'));
  await dom.settle(20);
  const item = [...document.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent === "Delete",
  );
  assert.ok(item, "the menu has Delete");
  await dom.click(item);
  await dom.settle(10);
  assert.deepEqual(first.log, []);
  assert.deepEqual(second.log, [
    ["select", "c2"],
    ["delete", "c3"],
  ]);
  await mounted.unmount();
});

test("the tree keeps its keyboard: arrows, Home and End move focus between rows", async () => {
  const { mounted, page } = await start();
  row(page, "c1").focus();
  const key = (name) =>
    dom.run(async () =>
      document.activeElement.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
      ),
    );
  await key("ArrowDown");
  assert.equal(document.activeElement.getAttribute("data-chat"), "c2");
  await key("ArrowUp");
  await key("ArrowUp");
  assert.equal(document.activeElement.getAttribute("data-chat"), "c0");
  await key("End");
  assert.equal(document.activeElement.getAttribute("data-chat"), `c${CHATS - 1}`);
  await key("Home");
  assert.equal(document.activeElement.getAttribute("data-chat"), "c0");
  await mounted.unmount();
});

test("a chat that needs the user has a dot in place of its status, and a closed folder shows the dot of a chat anywhere inside it", async () => {
  const store = memorySidebarStore({
    folders: [
      { id: "outer", name: "Outer" },
      { id: "inner", name: "Inner", parentId: "outer" },
      { id: "quiet", name: "Quiet" },
    ],
    items: { "": chats.slice(3).map((chat) => chat.id), inner: ["c1"], quiet: ["c2"] },
  });
  const needs = new Set(["c1", "c9"]);
  const base = {
    store,
    statusFor: (id) => (needs.has(id) ? "question" : id === "c8" ? "working" : null),
  };
  const { props: p, mounted, page } = await start({ ...base, defaultExpanded: [] });
  const dot = (el) => el?.querySelector('.cl-dot[data-kind="question"]') ?? null;
  const heading = (id) => page.querySelector(`[data-tree-key="folder:${id}"]`);
  assert.ok(dot(row(page, "c9")));
  assert.equal(row(page, "c9").querySelectorAll(".cl-dot").length, 1, "one dot per row");
  assert.ok(row(page, "c8").querySelector('.cl-dot[data-kind="working"]'));
  assert.equal(dot(row(page, "c8")), null);
  assert.ok(dot(heading("outer")), "a chat two folders down");
  // The chevron leads the name; the dot is at the row's trailing end.
  assert.deepEqual(
    [...heading("outer").children].map((el) =>
      ["cl-chevron", "cl-title", "cl-dot"].find((c) => el.classList.contains(c)),
    ),
    ["cl-chevron", "cl-title", "cl-dot"],
  );
  assert.equal(dot(heading("quiet")), null);
  // Open, the dot is on what is inside it.
  await dom.click(heading("outer"));
  await dom.settle(10);
  assert.equal(dot(heading("outer")), null);
  assert.ok(dot(heading("inner")));
  await dom.click(heading("inner"));
  await dom.settle(10);
  assert.equal(dot(heading("inner")), null);
  assert.ok(dot(row(page, "c1")));
  // Answered: gone, and only its own row is drawn for it.
  needs.delete("c1");
  const drawn = await counted(async () => {
    await mounted.rerender(tree({ ...p }));
    await dom.settle(5);
  });
  assert.equal(dot(row(page, "c1")), null);
  assert.equal(drawn.rows, 1);
  // Closed again, its folder has none either.
  await dom.click(heading("outer"));
  await dom.settle(10);
  assert.equal(heading("outer").getAttribute("aria-expanded"), "false");
  assert.equal(dot(heading("outer")), null);
  await mounted.unmount();
});

const nested = () => ({
  folders: [
    { id: "outer", name: "Outer", parentId: null },
    { id: "inner", name: "Inner", parentId: "outer" },
    { id: "other", name: "Other", parentId: null },
    { id: "launch", name: "Launch", parentId: null },
  ],
  items: { "": ["c3", "c4"], outer: ["c1"], inner: ["c2"], other: [], launch: [] },
});
const few = chats.slice(1, 5);
const heading = (page, id) => page.querySelector(`[data-tree-key="folder:${id}"]`);
const section = (page, id) => heading(page, id).closest(".cl-folder");
const order = (page) =>
  [...page.querySelectorAll('[role="treeitem"]')].map((el) => el.getAttribute("data-tree-key"));

test("a folder's folders come before its chats, with their depth, and the arrow keys walk the list as it is drawn", async () => {
  const { mounted, page } = await start({
    store: memorySidebarStore(nested()),
    chats: few,
    active: "c3",
    defaultExpanded: ["outer", "inner"],
  });
  const drawn = [
    "folder:outer",
    "folder:inner",
    "chat:c2",
    "chat:c1",
    "folder:other",
    "folder:launch",
    "chat:c3",
    "chat:c4",
  ];
  assert.deepEqual(order(page), drawn);
  const level = (key) => page.querySelector(`[data-tree-key="${key}"]`).getAttribute("aria-level");
  assert.deepEqual(["folder:outer", "folder:inner", "chat:c2", "chat:c1", "chat:c3"].map(level), [
    "1",
    "2",
    "3",
    "2",
    "1",
  ]);
  await dom.run(async () => heading(page, "outer").focus());
  for (const key of drawn.slice(1)) {
    await dom.run(async () =>
      document.activeElement.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      ),
    );
    assert.equal(document.activeElement.getAttribute("data-tree-key"), key);
  }
  await mounted.unmount();
});

test("a dragged folder goes before or after another at the edges of its row and into it in the middle, never into itself or what it holds", async () => {
  const moves = [];
  const store = memorySidebarStore(nested());
  const moveFolder = store.moveFolder;
  store.moveFolder = (id, before, parent) => (
    moves.push([id, before, parent]),
    moveFolder(id, before, parent)
  );
  const told = [];
  const { mounted, page } = await start({
    store,
    chats: few,
    active: "c3",
    defaultExpanded: ["outer"],
    onUndoable: (message, undo) => told.push([message, undo]),
  });
  // Every row is drawn at 0 to 32 px here: where the pointer is in it is what counts.
  const boxed = dom.win.Element.prototype.getBoundingClientRect;
  dom.win.Element.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 32, height: 32 });
  try {
    const drag = async (id, onto, y) => {
      await dom.run(async () => heading(page, id).dispatchEvent(dragEvent("dragstart")));
      await dom.run(async () => section(page, onto).dispatchEvent(dragEvent("dragover", y)));
      const marks = [...section(page, onto).classList].filter((c) => c.startsWith("cl-drop"));
      await dom.run(async () => section(page, onto).dispatchEvent(dragEvent("drop", y)));
      await dom.run(async () => heading(page, id).dispatchEvent(dragEvent("dragend")));
      await dom.settle(10);
      return marks;
    };
    assert.deepEqual(await drag("other", "outer", 16), ["cl-drop-target"]);
    assert.deepEqual(moves.pop(), ["other", undefined, "outer"]);
    assert.equal(heading(page, "other").getAttribute("aria-level"), "2");
    assert.equal(told.at(-1)[0], "Moved “Other” to “Outer”");
    await dom.run(async () => told.at(-1)[1]());
    assert.equal(heading(page, "other").getAttribute("aria-level"), "1", "Undo puts it back");
    assert.deepEqual(
      order(page).filter((key) => key.startsWith("folder:")),
      ["folder:outer", "folder:inner", "folder:other", "folder:launch"],
    );
    moves.length = 0;
    assert.deepEqual(await drag("other", "outer", 2), ["cl-drop-before"]);
    assert.deepEqual(moves.pop(), ["other", "outer", null]);
    assert.deepEqual(
      await drag("other", "outer", 30),
      ["cl-drop-target"],
      "open: what it holds is below",
    );
    assert.deepEqual(moves.pop(), ["other", undefined, "outer"]);
    await dom.run(async () => told.at(-1)[1]());
    await dom.click(heading(page, "outer"));
    moves.length = 0;
    assert.deepEqual(await drag("other", "outer", 30), ["cl-drop-after"], "closed");
    assert.deepEqual(moves.pop(), ["other", "launch", null], "before the one that follows it");
    await dom.click(heading(page, "outer"));
    const count = told.length;
    assert.deepEqual(await drag("outer", "inner", 16), [], "not into what it holds");
    assert.deepEqual(await drag("outer", "outer", 16), [], "not into itself");
    assert.deepEqual(moves, []);
    assert.equal(told.length, count, "a new order has no toast");
    // Onto the chats in no folder: out to the top level.
    const top = page.querySelector('.cl-folder[data-folder=""]');
    await dom.run(async () => heading(page, "inner").dispatchEvent(dragEvent("dragstart")));
    await dom.run(async () => top.dispatchEvent(dragEvent("drop", 16)));
    await dom.settle(10);
    assert.deepEqual(moves.pop(), ["inner", undefined, null]);
    assert.equal(told.at(-1)[0], "Moved “Inner” to the top level");
  } finally {
    dom.win.Element.prototype.getBoundingClientRect = boxed;
  }
  await mounted.unmount();
});

test("an empty list says how a chat is started, and an empty folder that it has none", async () => {
  let { mounted, page } = await start({
    store: memorySidebarStore({ folders: [], items: {} }),
    chats: [],
    active: "",
  });
  assert.equal(page.querySelector(".cl-empty").textContent, "No chats yet. ⌘N starts one.");
  await mounted.unmount();
  ({ mounted, page } = await start({
    store: memorySidebarStore(nested()),
    chats: few,
    active: "c3",
    defaultExpanded: ["other"],
  }));
  assert.equal(page.querySelector(".cl-empty").textContent, "No chats yet");
  await mounted.unmount();
});

const field = (label) =>
  [...document.querySelectorAll('[role="dialog"] label')]
    .find((l) => l.textContent.startsWith(label))
    .querySelector("input, select");
const typed = (input, value) =>
  dom.run(async () => {
    const proto =
      input.tagName === "SELECT"
        ? dom.win.HTMLSelectElement.prototype
        : dom.win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(input, value);
    input.dispatchEvent(
      new dom.win.Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
const dialogButton = (name) =>
  [...document.querySelectorAll('[role="dialog"] button')].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
const alertText = () => document.querySelector('[role="dialog"] [role="alert"]')?.textContent;

test("New Folder takes a name, a place and, if one is chosen, a working folder; a name that is taken is refused before anything is made", async () => {
  const made = [];
  let refuse = "";
  const mounted = await dom.mount(
    h(CreationDialog, {
      kind: "folder",
      chooseFolder: async () => "/Users/someone/work/nubex",
      folders: [
        { id: "outer", name: "Outer", parentId: null, workspacePath: "/Users/someone/work/outer" },
        { id: "inner", name: "Inner", parentId: "outer" },
      ],
      onClose: () => made.push("closed"),
      onCreateFolder: async (...args) => {
        if (refuse) throw new Error(refuse);
        made.push(args);
      },
      onCreateChat: async () => {},
    }),
  );
  await dom.settle(60);
  assert.deepEqual(
    [...field("Place").options].map((o) => o.textContent),
    ["Top Level", "Outer", "Outer › Inner"],
  );
  await typed(field("Name"), " outer ");
  await dom.click(dialogButton("Create Folder"));
  assert.equal(alertText(), "A folder named “outer” already exists. Choose another name.");
  await typed(field("Name"), "Release");
  assert.equal(alertText(), undefined);
  // Inside a folder it works where that does, until it has a place of its own.
  await typed(field("Place"), "inner");
  const text = () => document.querySelector('[role="dialog"]').textContent;
  assert.match(text(), /From “Outer”\. Choose another to change it\./);
  await dom.click(dialogButton("Choose…"));
  await dom.settle(10);
  assert.match(text(), /Optional\. Chats in this folder work here\./);
  refuse = "Error invoking remote method 'jai:folder-create': Error: This folder is gone.";
  await dom.click(dialogButton("Create Folder"));
  await dom.settle(10);
  assert.equal(alertText(), "This folder is gone.");
  assert.deepEqual(made, [], "it stays open with what was filled in");
  refuse = "";
  await dom.click(dialogButton("Create Folder"));
  await dom.settle(10);
  assert.deepEqual(made, [["Release", "inner", "/Users/someone/work/nubex"], "closed"]);
  await mounted.unmount();
});
