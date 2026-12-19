// The screens over a fake bridge, rendered into a DOM (docs/mobile-step-3-plan.md, P4a): what each state shows, what a tap or a typed
// word does, and what the host is asked. A screen and its design board are the same component, so this checks behaviour, not words.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop } from "esbuild";
import React from "react";
import dom from "../../../desktop/test/fixtures/dom.mjs";
import { fakeClient, load, summary } from "../fixtures/ui-load.mjs";

const ui = await load("App.tsx", "state.ts", "nav.ts", "screens/ChatsTab.tsx");
await stop();
const h = React.createElement;
const win = dom.win;
let stopNavigation;
let mounted;
after(() => dom.close());
afterEach(async () => {
  stopNavigation?.();
  await mounted?.unmount().catch(() => {});
  mounted = undefined;
  dom.document.body.replaceChildren();
  win.localStorage?.clear?.();
});

async function open(client, bootState = { state: "ready" }) {
  win.jaiPhoneBoot = bootState;
  win.history.replaceState(null, "");
  stopNavigation = ui.startNavigation();
  const view = await dom.mount(
    h(ui.PhoneContext.Provider, { value: ui.createPhoneState(client) }, h(ui.App)),
  );
  mounted = view;
  // The data comes through promises: wait for it (the placeholders go) rather than for a fixed time.
  if (bootState.state === "ready")
    await until(() => !view.container.querySelector('[data-slot="skeleton"]'));
  return view;
}
/** Polls `check` (letting React and the promises run) for up to 3 s. */
async function until(check) {
  for (let i = 0; i < 60; i++) {
    if (check()) return;
    await dom.settle(50);
  }
  assert.fail("the screen did not reach the state the test waits for");
}
const text = (view) => view.container.textContent;
const button = (view, name) =>
  [...view.container.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name,
  );

const chats = {
  summaries: [
    summary("1", "Weekend in Istanbul", { status: "running" }),
    summary("2", "Reading notes"),
    summary("3", "Plan the launch"),
  ],
  layout: {
    folders: [{ id: "f", name: "Work", parentId: null, workspacePath: null }],
    items: { "": ["1", "2"], f: ["3"] },
  },
  previews: [
    { id: "1", preview: "Saturday is Sultanahmet." },
    { id: "3", preview: "Two things left." },
  ],
  routes: [{ id: "fake:model" }],
  providers: [{ id: "chatgpt", status: "connected" }],
};

test("starting shows the placeholders and no words, and a failed start says so and offers Try again", async () => {
  const starting = await open(fakeClient(chats), { state: "starting" });
  assert.equal(text(starting).includes("Weekend"), false);
  assert.ok(starting.container.querySelector('[data-slot="skeleton"]'));
  await starting.unmount();
  const failed = await open(fakeClient(chats), { state: "failed", message: "sqlite" });
  assert.match(text(failed), /JAI couldn’t start/);
  assert.ok(button(failed, "Try again"));
  assert.equal(text(failed).includes("sqlite"), false, "the raw reason is not shown");
});

test("the chats: the layout's order, folders under their name, previews, a working chat, and the tab bar", async () => {
  const client = fakeClient(chats);
  const view = await open(client);
  const t = text(view);
  const titles = [...view.container.querySelectorAll('[data-slot="item-title"]')].map((e) =>
    e.textContent.trim(),
  );
  assert.deepEqual(titles, ["Weekend in Istanbul", "Reading notes", "Work", "Plan the launch"]);
  assert.match(t, /Saturday is Sultanahmet\./);
  assert.match(t, /Working/);
  assert.deepEqual(
    [...view.container.querySelectorAll('nav[aria-label="Sections"] button')].map((b) =>
      b.textContent.trim(),
    ),
    ["Chats", "Planner", "Settings"],
  );
  // The store was booted (the list was not empty) and no chat was made for it.
  assert.equal(
    client.calls.some(([name]) => name === "createChat"),
    false,
  );
});

test("the search field filters the titles on the device and says when nothing matches", async () => {
  const view = await open(fakeClient(chats));
  const field = view.container.querySelector('input[aria-label="Search chats"]');
  await dom.type(field, "reading");
  assert.match(text(view), /Reading notes/);
  assert.equal(text(view).includes("Weekend in Istanbul"), false);
  await dom.type(field, "zzz");
  assert.match(text(view), /No chat matches “zzz”\./);
});

test("the first launch: no chats and no model shows Add a model, and it opens Settings; no chat is made", async () => {
  const client = fakeClient({ routes: [], providers: [{ id: "chatgpt", status: "signed-out" }] });
  const view = await open(client);
  await until(() => /Add a model to start/.test(text(view)));
  assert.equal(
    client.calls.some(([name]) => name === "createChat"),
    false,
    "no empty chat is made",
  );
  await dom.click(button(view, "Add a model"));
  await until(() => /Plans/.test(text(view)), "the Providers page");
  assert.match(text(view), /ChatGPT.*Not signed in/);
  assert.equal(win.history.state.tab, "settings");
  assert.equal(win.history.state.page, "providers");
  assert.equal(win.history.state.depth, 2, "Settings is under it, and Chats under that");
});

/** The system's history as the page sees it: `go` and `back` are recorded and then do what the system does (a popstate to the entry reached). */
function systemHistory() {
  const calls = [];
  const land = (state) =>
    dom.run(() => {
      win.history.replaceState(state, "");
      win.dispatchEvent(new win.PopStateEvent("popstate", { state }));
    });
  win.history.go = (n) => {
    calls.push(["go", n]);
    void land({ tab: "chats", depth: 0 });
  };
  win.history.back = () => {
    calls.push(["back"]);
    void land({ tab: "chats", depth: 0 });
  };
  return { calls };
}

test("a model and no chats: No chats yet, and New chat opens the page over the tab; its Back control is the system's back", async () => {
  const view = await open(fakeClient({ routes: [{ id: "fake:model" }] }));
  await until(() => /No chats yet/.test(text(view)));
  const length = win.history.length;
  await dom.click(button(view, "New chat"));
  assert.match(text(view), /What are we working on\?/);
  assert.equal(win.history.state.page, "new-chat");
  assert.equal(win.history.state.depth, 1);
  assert.equal(win.history.length, length + 1, "a page over a tab is a step in the history");
  const system = systemHistory();
  await dom.click(button(view, "Back to Chats"));
  assert.deepEqual(system.calls, [["back"]]);
  await until(() => /No chats yet/.test(text(view)));
});

test("another tab is one step above Chats and a switch between tabs replaces it; Chats unwinds to the bottom", async () => {
  const view = await open(fakeClient(chats));
  const length = win.history.length;
  await dom.click(button(view, "Planner"));
  assert.match(text(view), /Your day shows here/);
  assert.equal(win.history.length, length + 1, "one step above Chats");
  assert.equal(win.history.state.depth, 1);
  await dom.click(button(view, "Settings"));
  assert.match(text(view), /Providers/);
  assert.equal(win.history.length, length + 1, "a tab to a tab replaces it");
  const system = systemHistory();
  await dom.click(button(view, "Chats"));
  assert.deepEqual(system.calls, [["go", -1]], "Chats goes back instead of adding a step");
  await until(() => view.container.querySelector('input[aria-label="Search chats"]'));
});

test("a page over a tab over Chats: Chats unwinds both steps, and from home it only replaces", async () => {
  const view = await open(fakeClient(chats));
  await dom.click(button(view, "New chat"));
  assert.equal(win.history.state.depth, 1);
  const system = systemHistory();
  await dom.run(() => ui.navigation.openTab("settings"));
  assert.equal(win.history.state.depth, 1, "a tab from a page replaces the page's step");
  await dom.run(() => ui.navigation.openTab("chats"));
  assert.deepEqual(system.calls, [["go", -1]]);
  const length = win.history.length;
  await dom.run(() => ui.navigation.openTab("chats"));
  assert.equal(win.history.length, length, "at home, Chats adds nothing");
  assert.equal(system.calls.length, 1);
});

test("the list and the search text are kept when a tab is left, not read or reset again", async () => {
  const client = fakeClient(chats);
  const view = await open(client);
  const field = view.container.querySelector('input[aria-label="Search chats"]');
  await dom.type(field, "reading");
  const reads = () => client.calls.filter(([name]) => name === "chatPreviews").length;
  const before = reads();
  systemHistory();
  await dom.click(button(view, "Planner"));
  await dom.click(button(view, "Chats"));
  await until(() => view.container.querySelector('input[aria-label="Search chats"]'));
  assert.equal(view.container.querySelector('input[aria-label="Search chats"]').value, "reading");
  assert.equal(text(view).includes("Weekend in Istanbul"), false);
  assert.equal(reads(), before, "the list was not read again for a tab switch");
});

test("New chat with no model has its box off, the card says so, and Add a model opens Settings", async () => {
  const view = await open(
    fakeClient({ routes: [], providers: [{ id: "chatgpt", status: "signed-out" }] }),
  );
  await until(() => /Add a model to start/.test(text(view)));
  await dom.click(button(view, "New chat"));
  await until(() => view.container.querySelector("textarea"));
  await until(() => /No model yet/.test(text(view)));
  const box = view.container.querySelector("textarea");
  assert.equal(box.disabled, true);
  assert.equal(button(view, "Send message").disabled, true);
  await dom.click(button(view, "Add a model"));
  await until(() => /Plans/.test(text(view)), "the Providers page");
});

test("New chat with a model: the box takes a draft and Send is on once there is one (the chat view's tests cover what Send does)", async () => {
  const view = await open(fakeClient({ routes: [{ id: "fake:model" }] }));
  await dom.click(button(view, "New chat"));
  await until(() => view.container.querySelector("textarea"));
  await until(() => view.container.querySelector("textarea").disabled === false);
  const box = view.container.querySelector("textarea");
  await dom.type(box, "Which ferry?");
  assert.equal(box.value, "Which ferry?");
  assert.equal(button(view, "Send message").disabled, false);
});

test("when the models cannot be read the Chats tab does not claim there is none", async () => {
  const view = await open(fakeClient({ routesFail: true }));
  await until(() => /No chats yet/.test(text(view)));
  await dom.settle(100);
  assert.doesNotMatch(text(view), /Add a model to start/);
});

test("a connected account is a model even when the routes cannot be read, and the list does not wait for either", async () => {
  const client = fakeClient({
    routesHang: true,
    providers: [{ id: "chatgpt", status: "connected" }],
  });
  const view = await open(client);
  await until(() => /No chats yet/.test(text(view)));
  assert.equal(await ui.modelReady(client.bridge, 50), "ready");
});

test("modelReady: routes, then what is signed out, then what could not be read", async () => {
  const ask = (data, timeout = 50) => ui.modelReady(fakeClient(data).bridge, timeout);
  assert.equal(await ask({ routes: [{ id: "x" }] }), "ready");
  assert.equal(await ask({ providers: [{ id: "a", status: "signed-out" }] }), "none");
  assert.equal(await ask({ providers: [{ id: "a", status: "unavailable" }] }), "unknown");
  assert.equal(await ask({ routesFail: true }), "unknown");
  assert.equal(
    await ask({ routesHang: true }),
    "unknown",
    "a provider that never answers is not a no",
  );
});

test("a chat event reaches the list: the layout and the previews are read again after the burst", async () => {
  const client = fakeClient({ ...chats, previews: [] });
  const view = await open(client);
  assert.equal(text(view).includes("Saturday is Sultanahmet."), false);
  client.bridge.chatPreviews = async () => [{ id: "1", preview: "Saturday is Sultanahmet." }];
  await dom.run(() =>
    client.emit({
      kind: "chat",
      event: {
        chatId: "1",
        type: "renamed",
        chat: { ...summary("1", "Istanbul, renamed", { status: "running" }), messages: [] },
      },
    }),
  );
  await until(() => /Saturday is Sultanahmet\./.test(text(view)));
  // The event itself (not only the read) reached the store: the new title is shown.
  assert.match(text(view), /Istanbul, renamed/);
});

test("chatSections: a chat the layout does not list is shown first, an untitled one says New chat", () => {
  const data = {
    phase: "ready",
    layout: { folders: [], items: { "": ["1", "9"] } },
    previews: new Map(),
  };
  const sections = ui.chatSections(
    [
      { id: "1", title: "  ", status: "idle", lastUsedAt: "2026-12-16T09:00:00.000Z" },
      { id: "2", title: "Not listed", status: "idle", lastUsedAt: "2026-12-16T09:00:00.000Z" },
    ],
    data,
    "",
  );
  assert.deepEqual(
    sections.map((s) => s.chats.map((c) => c.title)),
    [["Not listed", "New chat"]],
  );
});
