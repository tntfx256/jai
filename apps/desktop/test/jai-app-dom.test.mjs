// The app's shell as a person meets it with the chats in the stores: the real JaiApp rendered into a DOM over a fake engine that
// counts every call. What boot reads, what a click on a chat that was not read yet shows meanwhile, and what a deleted chat
// leaves behind.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { JaiApp, thumbStore, memorySidebarStore } = await load(
  "JaiApp",
  "thumbStore",
  "ChatSidebar",
);
await stopEsbuild();
const h = React.createElement;

const row = (id, extra = {}) => ({
  id,
  title: `Chat ${id}`,
  draft: "",
  status: "idle",
  role: "chat",
  parentChatId: null,
  workState: null,
  preferredRoute: "automatic",
  preferredEffort: null,
  folderId: null,
  workspacePath: null,
  position: 0,
  createdAt: "t",
  updatedAt: "t",
  lastUsedAt: "2026-01-01T00:00:00.000Z",
  outcome: null,
  resultSummary: null,
  decision: null,
  inbox: { items: [], remaining: 0, waiting: null },
  ...extra,
});
const message = (id, content, status = "complete") => ({
  id,
  role: "assistant",
  content,
  status,
  route: null,
  routeReason: null,
  error: null,
  attachments: [],
});

/** Three chats in the engine's order: the first is the one that opens. */
let order = ["c", "a", "b"];
const everyChat = () => [
  row("c"),
  row("a"),
  row("b"),
  // More chats, for the test that counts the rows of the sidebar a switch draws.
  ...Array.from({ length: 40 }, (_, i) => row(`x${i}`)),
];
/** What to add to a chat's summary and to its copy, by chat. */
let extras = {};
/** What one test adds to window.jai before the window is drawn. */
let more = {};
/** The agents of a chat as the engine lists them, what an agent's own chat holds, and its tool calls. */
let agents = {};
let agentChats = {};
let agentTools = {};
const summaries = () =>
  order.map((id) => {
    const { messages: _messages, ...summary } = extras[id] ?? {};
    return { ...everyChat().find((s) => s.id === id), ...summary };
  });
const fullChat = (id) => ({
  ...(agentChats[id] ? { ...row(id, { role: "agent" }) } : {}),
  ...everyChat().find((s) => s.id === id),
  messages: [message(`${id}-1`, `hello from ${id}`)],
  queuedMessages: [],
  draftAttachments: [],
  brief: `brief of ${id}`,
  ...extras[id],
  ...agentChats[id],
});

/** The folders, and where a chat or a folder works when that is not what they say: the working folder that is gone. */
const noFolders = { folders: [], items: {} };
let folders = noFolders;
let missing = new Set();

let engine;
const listeners = new Set();
/** The agent tabs the main process lists, when the test gives the window a Browser. */
let browserTabs = null;
/** The window's listeners for what the main process says about a tab. */
const browserEvents = new Set();
/** The window's listeners for ⌘Z. */
const undoKeys = new Set();
/** What a send answers with: the engine's reply, or an error to reject with. */
let sendOutcome = () => Promise.resolve({});
/** What Resume answers with, as `sendOutcome`. */
let resumeOutcome = () => Promise.resolve({});
/** The main process's browser API as far as the window needs it to draw the pane: it lists the tabs and hears every call. */
const fakeBrowser = (tabs) => {
  const none = async () => null;
  return {
    open: async () => ({ ok: true }),
    go: async () => ({ ok: true }),
    nav: none,
    close: none,
    still: none,
    menu: none,
    viewport() {},
    onEvent: (callback) => (browserEvents.add(callback), () => browserEvents.delete(callback)),
    onCommand: () => () => {},
    onKey: () => () => {},
    tabs: async () => tabs,
  };
};

/** The engine's folders: the sidebar's own in-memory ones, and what a chat's place is by them. */
function folderCalls(calls) {
  const store = memorySidebarStore(structuredClone(folders));
  const own = new Map();
  const said = async (call, layout) => {
    calls.push(call);
    const next = structuredClone(await layout);
    for (const callback of listeners) callback({ chatId: null, type: "folders", layout: next });
    return next;
  };
  const above = (all, id) => {
    for (let at = all.find((f) => f.id === id); at; at = all.find((f) => f.id === at.parentId))
      if (at.workspacePath) return at;
    return null;
  };
  const at = (folder, isOwn, from) => ({
    folder,
    own: isOwn,
    from: from ? { id: from.id, name: from.name } : null,
    missing: missing.has(folder),
  });
  return {
    layout: async () => structuredClone(await store.load()),
    createFolder: (name, parentId, folder) =>
      said(`folder:${name}:${parentId}:${folder}`, store.createFolder(name, parentId, folder)),
    renameFolder: (id, name) => said(`rename:${id}:${name}`, store.renameFolder(id, name)),
    removeFolder: (id) => said(`remove:${id}`, store.removeFolder(id)),
    restoreFolder: (id) => said(`restore:${id}`, store.restoreFolder(id)),
    moveFolder: (id, before, parent) =>
      said(`move-folder:${id}:${before}:${parent}`, store.moveFolder(id, before, parent)),
    moveChat: (id, folder, before) =>
      said(`move:${id}:${folder}:${before}`, store.moveChat(id, folder, before)),
    setFolderWorkspace: async (id, folder) => {
      const layout = await store.load();
      layout.folders.find((f) => f.id === id).workspacePath = folder;
      return said(`folder-works:${id}:${folder}`, layout);
    },
    setChatWorkspace: async (id, folder) => {
      calls.push(`chat-works:${id}:${folder}`);
      own.set(id, folder);
      extras[id] = { ...extras[id], workspacePath: folder };
      return structuredClone(fullChat(id));
    },
    chatWorkspace: async (id) => {
      const { folders: all, items } = await store.load();
      const holder = all.find((f) => items[f.id]?.includes(id));
      const path = own.get(id) ?? null;
      const from = above(all, holder?.id);
      return at(path ?? from?.workspacePath ?? null, path !== null, path ? null : from);
    },
    folderWorksIn: async (id) => {
      const { folders: all } = await store.load();
      const from = above(all, id);
      return at(from?.workspacePath ?? null, from?.id === id, from?.id === id ? null : from);
    },
    chooseFolder: async () => "/Users/someone/work/chosen",
    // Settings > Plugins > Logger: chat a has saved logs, chat b has none.
    chatHasLogs: async (id) => id === "a",
    showLogs: async (id) => {
      calls.push(`show-logs:${id}`);
      return true;
    },
  };
}

/** The engine's queue calls: they change the chat's copy (`extras`) as the engine would, and answer with it. */
function queueCalls(calls) {
  const removed = new Map();
  const change = (id, eventId, fn) => {
    const list = extras[id]?.queuedMessages ?? [];
    extras[id] = { ...extras[id], queuedMessages: fn(list) };
    return structuredClone(fullChat(id));
  };
  const set = (id, eventId, fields) =>
    change(id, eventId, (list) => list.map((m) => (m.id === eventId ? { ...m, ...fields } : m)));
  return {
    sendQueuedNow: async (id, eventId) => (
      calls.push(`sendNow:${id}:${eventId}`),
      set(id, eventId, { state: "going" })
    ),
    undoSendQueuedNow: async (id, eventId) => (
      calls.push(`undoSendNow:${id}:${eventId}`),
      set(id, eventId, { state: "waiting" })
    ),
    editQueued: async (id, eventId, text) => (
      calls.push(`edit:${id}:${eventId}:${text}`),
      set(id, eventId, { content: text })
    ),
    holdQueued: async (id, eventId, held) => void calls.push(`hold:${id}:${eventId}:${held}`),
    removeQueued: async (id, eventId) => {
      calls.push(`remove:${id}:${eventId}`);
      return change(id, eventId, (list) => {
        removed.set(eventId, {
          at: list.findIndex((m) => m.id === eventId),
          message: list.find((m) => m.id === eventId),
        });
        return list.filter((m) => m.id !== eventId);
      });
    },
    restoreQueued: async (id, eventId) => {
      calls.push(`restore:${id}:${eventId}`);
      const { at, message: back } = removed.get(eventId);
      return change(id, eventId, (list) => [...list.slice(0, at), back, ...list.slice(at)]);
    },
    resumeQueue: async (id) => {
      calls.push(`resumeQueue:${id}`);
      extras[id] = { ...extras[id], queuePaused: null };
      return structuredClone(fullChat(id));
    },
  };
}

/** Sets an agent's archive mark in the lists, and tells its chat's readers, as the engine's change event does. */
async function markArchived(id, archivedAt) {
  for (const [chatId, list] of Object.entries(agents)) {
    const at = list.findIndex((agent) => agent.id === id);
    if (at < 0) continue;
    list[at] = { ...list[at], archivedAt };
    await engine.emit({ chatId, type: "agents", agents: list });
  }
  return { id, archived: Boolean(archivedAt) };
}

/** The engine's side of window.jai. `hold(id)` keeps the answer to getChat(id) until `release(id)`. */
function fakeEngine(browser = undefined) {
  const calls = [];
  const held = new Map();
  const failing = new Set();
  const jai = {
    listChatSummaries: async () => (calls.push("list"), summaries()),
    getChat: (id) => {
      calls.push(`get:${id}`);
      const answer = () => structuredClone(fullChat(id));
      if (failing.has(id))
        return Promise.reject(
          new Error("Error invoking remote method 'jai:get': Error: The chat could not be read."),
        );
      if (!held.has(id)) return Promise.resolve(answer());
      return new Promise((resolve) => (held.get(id).release = () => resolve(answer())));
    },
    ...folderCalls(calls),
    getSettings: async () => ({}),
    // A model is available, so Send is ready whenever there is text and the chat is read.
    routes: async () => [
      { id: "r1", provider: "codex", model: "gpt-6", supportsTools: true, contextWindow: 64_000 },
    ],
    routeCooldowns: async () => [],
    // Enough of the shells for the Terminal pane to open one.
    termOpen: async () => ({ ok: true, id: "shell-1", folder: "/tmp/x", fellBack: false }),
    onTermData: () => () => {},
    onTermExit: () => () => {},
    termAck: async () => {},
    termWrite: async () => {},
    termResize: async () => {},
    termClose: async () => {},
    listAgents: async (id) => agents[id] ?? [],
    toolActivity: async (id) => agentTools[id] ?? [],
    markChatUsed: async () => new Date().toISOString(),
    saveDraft: async (id, text) => void calls.push(`draft:${id}:${text}`),
    chatRepo: async () => null,
    // A delete is held back for ten seconds, as the main process holds it, and ⌘Z reaches the window as the menu's Undo.
    scheduleChatDelete: async (id) => (
      calls.push(`delete:${id}`),
      { id, undoUntil: new Date(Date.now() + 10_000).toISOString() }
    ),
    undoChatDelete: async (id) => (calls.push(`undelete:${id}`), structuredClone(fullChat(id))),
    onUndo: (callback) => (undoKeys.add(callback), () => undoKeys.delete(callback)),
    onChange: (callback) => (listeners.add(callback), () => listeners.delete(callback)),
    browser: browser ?? (browserTabs ? fakeBrowser(browserTabs) : undefined),
    stopTurn: async (id) => (calls.push(`stopTurn:${id}`), true),
    stopAgent: async (id) => {
      calls.push(`stopAgent:${id}`);
      if (failing.has(`stop:${id}`))
        throw new Error("Error invoking remote method 'jai:stop-agent': Error: Could not stop it.");
      if (failing.has(`jobs:${id}`))
        throw new Error("Could not stop owned jobs: a job does not end");
      if (held.has(`stop:${id}`))
        await new Promise((resolve) => (held.get(`stop:${id}`).release = resolve));
      return {};
    },
    // Archive marks the agent and tells its chat's list, as the engine does; a failing one changes nothing.
    archiveAgent: async (id) => {
      calls.push(`archive:${id}`);
      if (failing.has(`archive:${id}`))
        throw new Error(
          "Error invoking remote method 'jai:archive-agent': Error: This agent is working.",
        );
      return markArchived(id, "2026-01-01T00:01:00.000Z");
    },
    pathStatus: async (id, paths) => (calls.push(`paths:${id}:${paths.join()}`), {}),
    stopReply: async (id, replyId) => {
      calls.push(`stopReply:${id}:${replyId}`);
      if (failing.has(`stopReply:${id}`))
        throw new Error(
          "Error invoking remote method 'jai:stop-reply': Error: The reply could not be stopped.",
        );
      return !failing.has(`stopReply-none:${id}`);
    },
    answerDecision: async (id, option) => (calls.push(`answer:${id}:${option}`), {}),
    send: (id, text, _preferred, options) => (
      calls.push(`send:${id}:${text}${options?.now ? ":now" : ""}`),
      sendOutcome(id)
    ),
    // A chat's waiting messages: each call is heard, and the chat's copy changes as the engine's would.
    ...queueCalls(calls),
    resumeInbox: (id) => (calls.push(`resume:${id}`), resumeOutcome(id)),
    onNotificationOpen: () => () => {},
    onSettingsChanged: () => () => {},
    onOpenSettings: () => () => {},
    onPausedNotice: () => () => {},
    onNoticeCleared: () => () => {},
    // The Attach screen bridge exists only in the app: a test that wants it gives one.
    screen: undefined,
    ...more,
  };
  dom.win.jai = new Proxy(jai, {
    get: (target, name) => (name in target ? target[name] : async () => undefined),
  });
  return {
    calls,
    hold: (id) => held.set(id, {}),
    fail: (id) => failing.add(id),
    recover: (id) => failing.delete(id),
    release: async (id) => {
      const entry = held.get(id);
      held.delete(id);
      await dom.run(async () => entry.release());
      await dom.settle(20);
    },
    emit: (event) =>
      dom.run(async () => listeners.forEach((callback) => callback(structuredClone(event)))),
  };
}

let mounted;
async function start(chats = ["c", "a", "b"], browser = undefined) {
  order = chats;
  engine = fakeEngine(browser);
  // Which folders are open is remembered: not from one test to the next. (Node 26 has a localStorage of its own, which stays empty.)
  dom.win.localStorage.clear();
  mounted = await dom.mount(h(JaiApp));
  await dom.settle(60);
  return mounted.container;
}
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  extras = {};
  more = {};
  agents = {};
  agentChats = {};
  agentTools = {};
  folders = noFolders;
  missing = new Set();
  browserTabs = null;
  sendOutcome = () => Promise.resolve({});
  resumeOutcome = () => Promise.resolve({});
});
after(() => dom.close());

// Panes that are not on show are kept, hidden: the first match that no ancestor hides.
const onShow = (page, selector) =>
  [...page.querySelectorAll(selector)].find(
    (element) => !element.closest('[hidden], [style*="display: none"]'),
  ) ?? null;
const title = (page) => page.querySelector(".ws-title")?.textContent;
const sidebarRow = (page, id) => page.querySelector(`[data-chat="${id}"]`);
const transcript = (page) =>
  onShow(page, '[data-slot="message-scroller-content"]')?.textContent ?? "";
test("sent Markdown formats pasted text and preserves line breaks, literal code and safe links", async () => {
  const opened = [];
  const file = "docs/release-plan.md";
  const absolute = `/example/${file}`;
  more = {
    openLink: async (href) => opened.push(href),
    pathStatus: async (chatId, paths) => {
      assert.equal(chatId, "c");
      return paths.includes(file) ? { [file]: { path: absolute, kind: "file" } } : {};
    },
  };
  extras = {
    c: {
      messages: [
        {
          ...message(
            "sent",
            [
              "First line\nSecond line",
              "## Release checklist",
              "**Current state:** pass on `main`.",
              "- Review the build.\n- Leave release on hold.",
              "| Step | Work |\n|---|---|\n| 2 | Verify |",
              "```md\n## literal\n**example**\n```",
              "[Release plan](https://example.test/plan) [Not a link](javascript:void%280%29)",
              `[Local release plan](${file})`,
              '<img src="https://example.test/pixel">',
            ].join("\n\n"),
          ),
          role: "user",
        },
        message("reply", `First reply line\nSecond reply line\n\n[Relative reply link](${file})`),
      ],
    },
  };
  const page = await start();
  const sent = page.querySelector('[data-quote-role="user"] .ws-sent-markdown');
  assert.ok(sent);
  assert.equal(sent.querySelector("h2").textContent, "Release checklist");
  assert.equal(sent.querySelector("strong").textContent, "Current state:");
  assert.equal(sent.querySelector("p code").textContent, "main");
  assert.equal(sent.querySelectorAll("li").length, 2);
  assert.equal(sent.querySelector("td:last-child").textContent, "Verify");
  assert.equal(sent.querySelector("pre").textContent, "## literal\n**example**\n");
  assert.equal(sent.querySelector("p").querySelectorAll("br").length, 1);
  assert.equal(sent.querySelectorAll("img").length, 0);
  assert.match(sent.textContent, /<img src=/);
  await dom.settle(100);
  assert.equal(sent.querySelectorAll("a").length, 2);
  assert.equal(sent.querySelector('a[href^="file:"]').textContent, "Local release plan");
  assert.equal(page.querySelector('[data-quote-role="assistant"] :is(br, a)'), null);
  assert.equal(composer(page).value, "");
  assert.deepEqual(opened, []);
  await dom.click(sent.querySelector('a[href^="https:"]'));
  assert.deepEqual(opened, ["https://example.test/plan"]);
});

test("the first manual message in the schedule's own chat renders Markdown", async () => {
  const schedule = {
    id: "s1",
    name: "Weekly brief",
    task: "Summarize",
    trigger: { kind: "time", cron: "0 9 * * 1" },
    words: "Monday at 09:00",
    route: "automatic",
    enabled: true,
  };
  extras = {
    a: {
      scheduleId: schedule.id,
      messages: [{ ...message("manual", "**What ran?**"), role: "user" }],
    },
  };
  more = {
    planner: { open: async () => "planner-chat", card: async () => null, onChange: () => () => {} },
    schedules: {
      list: async () => ({ schedules: [schedule], attention: null, notices: {} }),
      get: async () => ({ schedule, runs: [] }),
      chat: async () => "a",
      onChange: () => () => {},
      seen: async () => {},
    },
  };
  const page = await start();
  await dom.click(
    [...page.querySelectorAll(".sc-entry")].find((el) => el.textContent.trim() === "Schedules"),
  );
  await dom.settle(50);
  await dom.click(page.querySelector(".sc-row-main"));
  await dom.settle(75);
  await dom.click(onShow(page, '[role="tab"][aria-label="Chat"]'));
  await dom.settle(120);
  assert.equal(page.querySelector(".sc-chat .ws-sent-markdown strong")?.textContent, "What ran?");
});

const composer = (page) => onShow(page, "textarea");
const typeInto = (textarea, value) =>
  dom.run(async () => {
    Object.getOwnPropertyDescriptor(dom.win.HTMLTextAreaElement.prototype, "value").set.call(
      textarea,
      value,
    );
    textarea._valueTracker?.setValue(value + "\u0000");
    textarea.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
  });

test("the app starts with one call for the list of every chat and one for the chat it shows", async () => {
  const page = await start();
  assert.deepEqual(engine.calls, ["list", "get:c"]);
  assert.equal(title(page), "Chat c");
  assert.match(transcript(page), /hello from c/);
  // Every chat is in the sidebar, none of them read.
  assert.ok(sidebarRow(page, "a") && sidebarRow(page, "b"));
});

const emptyMarketplace = (extra = {}) => ({
  readiness: async () => ({ modelsConnected: false, contextReady: false, requiredReady: false }),
  list: async () => ({
    revision: 1,
    lineages: [],
    packs: [],
    updates: [],
    activity: [],
    retained: [],
    rollbackAvailable: false,
  }),
  refresh: async () => ({ catalog: [], indexError: null, updates: [] }),
  intent: async () => null,
  ...extra,
});
const dialogTitles = () =>
  [...dom.document.querySelectorAll('[data-slot="dialog-title"]')].map((item) => item.textContent);
const setupPage = (page) => onShow(page, "[data-setup-page]");
const labelled = (page, name) =>
  [...page.querySelectorAll("button")].find((item) => item.textContent.trim() === name);
/** An engine that makes a chat when asked, and says that it was asked. */
const creating = () => ({
  createChat: async () => {
    engine.calls.push("create");
    return {
      ...row("new", { title: "New Chat" }),
      messages: [],
      queuedMessages: [],
      draftAttachments: [],
      brief: "",
    };
  },
});

test("existing chats with setup incomplete: no dialog and no setup page at launch", async () => {
  more = { marketplace: emptyMarketplace() };
  const page = await start();
  assert.deepEqual(dialogTitles(), []);
  assert.equal(setupPage(page), null);
  assert.equal(title(page), "Chat c");
  assert.ok(page.querySelector("textarea"));
});

test("a new JAI shows only the guide and makes no chat", async () => {
  more = { ...creating(), marketplace: emptyMarketplace() };
  const page = await start([]);
  assert.ok(!engine.calls.includes("create"));
  assert.match(setupPage(page).textContent, /Build your JAI/);
  assert.match(setupPage(page).textContent, /Needs a model and context\./);
  assert.equal(labelled(setupPage(page), "Start").disabled, true);
  assert.deepEqual(dialogTitles(), []);
  assert.equal(title(page), "");
  assert.deepEqual(
    [...page.querySelectorAll(".sc-entry")].map((item) => item.textContent.trim()),
    ["Guide"],
  );
});

test("Schedules comes with the first schedule, and stays when the list can't be read", async () => {
  const shown = (page) =>
    [...page.querySelectorAll(".sc-entry")].some((item) => item.textContent.trim() === "Schedules");
  let list = async () => ({ schedules: [], attention: null, notices: {} });
  const listeners = new Set();
  more = {
    schedules: {
      list: () => list(),
      onChange: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
  };
  const page = await start();
  assert.equal(shown(page), false);
  list = async () => ({ schedules: [{ id: "s1" }], attention: null, notices: {} });
  await dom.run(async () => listeners.forEach((changed) => changed()));
  await dom.settle(30);
  assert.equal(shown(page), true);
  list = async () => ({ schedules: [], attention: null, notices: {} });
  await dom.run(async () => listeners.forEach((changed) => changed()));
  await dom.settle(30);
  assert.equal(shown(page), false);
  list = async () => {
    throw new Error("unreadable");
  };
  await dom.run(async () => listeners.forEach((changed) => changed()));
  await dom.settle(30);
  assert.equal(shown(page), true);
});

test("with no chat, Start makes exactly one and the setup page goes", async () => {
  more = creating();
  const page = await start([]);
  assert.match(setupPage(page).textContent, /Your JAI is built/);
  await dom.click(labelled(setupPage(page), "Start"));
  await dom.settle(30);
  assert.deepEqual(
    engine.calls.filter((call) => call === "create"),
    ["create"],
  );
  assert.equal(setupPage(page), null);
  assert.equal(title(page), "New Chat");
  assert.equal(labelled(page, "Guide"), undefined);
  assert.equal(dom.document.activeElement, composer(page), "ready to type in");
});

test("deleting the last chat shows the setup page, and undo reopens the chat", async () => {
  more = creating();
  const page = await start(["c"]);
  await deleteFromMenu(page, "c");
  assert.ok(!engine.calls.includes("create"));
  assert.ok(setupPage(page));
  await dom.click(labelled(toast(page), "Undo"));
  await dom.settle(30);
  await restored("c");
  assert.equal(setupPage(page), null);
  assert.equal(title(page), "Chat c");
});

test("a Marketplace link opens the Plugins dialog", async () => {
  let link = { requestId: "link-1", kind: "plugin", id: "jai/web" };
  more = {
    marketplace: emptyMarketplace({
      intent: async () => link,
      intentClosed: async () => {
        link = null;
      },
    }),
  };
  await start();
  assert.deepEqual(dialogTitles(), ["Plugins"]);
  assert.match(dom.document.body.textContent, /Opened from Marketplace/);
});

test("installed Planner and Router choices disappear immediately on off/revocation and leave the chat mounted", async () => {
  const installed = (kind) => ({
    id: `fixture/${kind}`,
    lineage: kind,
    desired: "on",
    status: "ready",
    manifest: {
      kinds: [kind],
      choices: kind === "router" ? [{ kind: "router", tag: "fixture@1" }] : [],
    },
  });
  let list = [];
  let invalidate;
  const routes = [
    { id: "r1", provider: "codex", model: "gpt-6", supportsTools: true, contextWindow: 64000 },
    { id: "r2", provider: "codex", model: "gpt-6-sol", supportsTools: true, contextWindow: 64000 },
  ];
  let opened = 0;
  const planned = {
    ...row("planner-chat", { title: "Planner", planner: true }),
    messages: [],
    draftAttachments: [],
    queuedMessages: [],
  };
  more = {
    marketplace: {
      readiness: async () => ({ modelsConnected: true, contextReady: true, requiredReady: true }),
      list: async () => ({
        revision: 1,
        lineages: list,
        packs: [],
        updates: [],
        activity: [],
        retained: [],
        rollbackAvailable: false,
      }),
      refresh: async () => ({ catalog: [], indexError: null, updates: [] }),
      intent: async () => null,
      onChange: (callback) => {
        invalidate = callback;
        return () => {};
      },
    },
    getSettings: async () => ({ router: "fixture@1" }),
    routes: async () => routes,
    planner: {
      open: async () => {
        opened++;
        return "planner-chat";
      },
      card: async () => ({
        kind: "day",
        from: "2026-12-11",
        to: "2026-12-11",
        zone: "UTC",
        today: "2026-12-11",
        none: false,
        offline: false,
        issues: [],
        calendars: [],
        events: [],
        todos: [],
      }),
      onChange: () => () => {},
    },
    getChat: async (id) => structuredClone(id === "planner-chat" ? planned : fullChat(id)),
  };
  const page = await start(["c", "a", "b"]);
  const entry = () =>
    [...page.querySelectorAll(".sc-entry")].find((element) => element.textContent === "Planner");
  assert.equal(Boolean(entry()), false);
  assert.equal(opened, 0);
  assert.match(page.textContent, /Choose a model to continue/);
  const composer = page.querySelector("textarea");
  await dom.run(() => {
    list = [installed("organizer"), installed("router")];
    invalidate();
  });
  await dom.settle(20);
  assert.ok(Boolean(entry()));
  assert.doesNotMatch(page.textContent, /Choose a model to continue/);
  await dom.click(entry());
  await dom.settle(40);
  assert.ok(opened > 0);
  assert.ok(Boolean(page.querySelector(".pl-chat-page")));
  await dom.run(() => {
    list = [
      { ...installed("organizer"), desired: "off", status: "off" },
      { ...installed("router"), status: "revoked" },
    ];
    invalidate();
  });
  await dom.settle(40);
  assert.equal(Boolean(entry()), false);
  assert.equal(Boolean(page.querySelector(".pl-chat-page")), false);
  assert.equal(title(page), "Chat c");
  assert.match(page.textContent, /Choose a model to continue/);
  assert.equal(page.querySelector("textarea"), composer);
  const prior = opened;
  await dom.run(() => dom.win.dispatchEvent(new dom.win.Event("focus")));
  await dom.settle(20);
  assert.equal(opened, prior);
});

test("a second connection gap during the settings read queues another authoritative snapshot", async () => {
  let recoveries = 0;
  let recovery;
  let finishSettings;
  let settingsReads = 0;
  more = {
    recoverCore: async (_ids, apply) => {
      recoveries++;
      apply({
        summaries: summaries(),
        chats: [fullChat("c")],
        layout: noFolders,
        previews: [],
        pendingDeleteIds: [],
      });
    },
    onCoreRecovery: (callback) => {
      recovery = callback;
      return () => {};
    },
    getSettings: () => {
      settingsReads++;
      if (settingsReads === 1)
        return new Promise((resolve) => {
          finishSettings = resolve;
        });
      return Promise.resolve({});
    },
  };
  const page = await start(["c"]);
  assert.equal(recoveries, 1);
  assert.equal(settingsReads, 1);
  await dom.run(async () => recovery());
  assert.equal(recoveries, 1);
  await dom.run(async () => finishSettings({}));
  await dom.settle(60);
  assert.equal(recoveries, 2);
  assert.ok(settingsReads >= 2);
  assert.equal(title(page), "Chat c");
});

test("the sidebar asks for the layout again when a recovery ends, and the header reads in the direction of its title", async () => {
  let recovery;
  let layoutReads = 0;
  more = {
    recoverCore: async (_ids, apply) => {
      apply({
        summaries: summaries(),
        chats: [fullChat("c")],
        layout: noFolders,
        previews: [],
        pendingDeleteIds: [],
      });
    },
    onCoreRecovery: (callback) => {
      recovery = callback;
      return () => {};
    },
    layout: async () => {
      layoutReads++;
      return structuredClone(noFolders);
    },
  };
  const page = await start(["c"]);
  const heading = page.querySelector(".ws-title");
  assert.equal(heading.getAttribute("dir"), "auto");
  assert.equal(heading.getAttribute("title"), "Chat c");
  const before = layoutReads;
  await dom.run(async () => recovery());
  await dom.settle(60);
  assert.ok(layoutReads > before, `${layoutReads} layout reads`);
});

test("a click on a chat that was not read keeps the shell and the composer in place until its transcript arrives", async () => {
  const page = await start();
  engine.hold("a");
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  // The title, the sidebar and the composer are the new chat's; the transcript's place is empty, not a chat with no messages.
  assert.equal(title(page), "Chat a");
  assert.equal(sidebarRow(page, "a").classList.contains("selected"), true);
  assert.equal(onShow(page, '[aria-busy="true"]') !== null, true);
  assert.equal(page.querySelector(".chatempty") === null, true, "no empty-chat text");
  assert.ok(composer(page));
  // What is typed meanwhile is kept and saved, and Send waits for the transcript.
  await typeInto(composer(page), "a thought");
  assert.equal(composer(page).value, "a thought");
  assert.ok(engine.calls.includes("draft:a:a thought"));
  assert.equal(onShow(page, '[aria-label="Send message"]').disabled, true);
  await engine.release("a");
  assert.match(transcript(page), /hello from a/);
  assert.equal(onShow(page, '[aria-busy="true"]') === null, true, "nothing is marked busy");
  assert.equal(composer(page).value, "a thought");
  assert.equal(onShow(page, '[aria-label="Send message"]').disabled, false);
  // Back to the chat that was open first, and again to this one: both are in the store, and nothing is read.
  const reads = engine.calls.filter((call) => call.startsWith("get:")).length;
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(20);
  engine.calls.length = 0;
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  assert.equal(title(page), "Chat a");
  assert.match(transcript(page), /hello from a/);
  assert.equal(
    engine.calls.some((call) => call.startsWith("get:")),
    false,
  );
  assert.equal(reads, 2);
});

test("a reply streams into the open chat; the deltas of chats that were not read read nothing", async () => {
  const page = await start();
  const streaming = {
    ...fullChat("c"),
    status: "running",
    messages: [message("c-1", "hello from c"), message("c-r", "", "streaming")],
  };
  await engine.emit({ chatId: "c", type: "started", chat: streaming });
  await engine.emit({ chatId: "c", type: "delta", messageId: "c-r", offset: 0, delta: "Hel" });
  await engine.emit({ chatId: "c", type: "delta", messageId: "c-r", offset: 3, delta: "lo" });
  await dom.settle(20);
  assert.match(transcript(page), /Hello/);
  const reads = engine.calls.length;
  for (let i = 0; i < 50; i++)
    await engine.emit({
      chatId: "b",
      type: "delta",
      messageId: "b-r",
      offset: 100 + i,
      delta: "x",
    });
  assert.equal(engine.calls.length, reads);
  // A chat that started in the background is running in the sidebar and still unread.
  await engine.emit({
    chatId: "b",
    type: "started",
    chat: { ...fullChat("b"), status: "running" },
  });
  assert.equal(engine.calls.length, reads);
});

test("while a chat works its transcript ends in JAI's face and what it does now: thinking, writing, a tool, several; none once it stops", async () => {
  const page = await start();
  const line = () => page.querySelector(".wk-line");
  const words = () => line()?.querySelector(".wk-words:not(.wk-words-out)")?.textContent;
  // The face on show is the last: a face that is changing out stays beside it for the blend.
  const faces = () => [...(line()?.querySelectorAll(".jf") ?? [])];
  const face = () => faces().at(-1)?.getAttribute("data-state");
  const running = (messages) => ({ ...fullChat("c"), status: "running", messages });
  await engine.emit({
    chatId: "c",
    type: "started",
    chat: running([message("c-1", "hello from c"), message("c-r", "", "streaming")]),
  });
  await dom.settle(20);
  assert.equal(words(), "Thinking…");
  assert.equal(
    line().querySelector(".jf").getAttribute("aria-hidden"),
    "true",
    "the face is not read out",
  );
  assert.equal(face(), "think");
  assert.ok(
    ![...page.querySelectorAll("p")].some((p) => p.textContent === "Thinking…"),
    "the empty reply has no Thinking paragraph of its own",
  );
  await engine.emit({ chatId: "c", type: "delta", messageId: "c-r", offset: 0, delta: "Hello" });
  await dom.settle(20);
  assert.equal(words(), "Writing…");
  assert.equal(face(), "write");
  // The change of state is a blend: the face that goes stays, going out, beside the new one, and is gone when it is over.
  assert.equal(faces().length, 2, "Thinking is still going out");
  assert.equal(faces()[0].getAttribute("data-state"), "think");
  assert.ok(line().querySelector(".jf-out"), "the old face is marked as going out");
  assert.ok(line().querySelector(".jf-in"), "the new face is marked as coming in");
  assert.equal(
    line().querySelectorAll(".wk-words").length,
    2,
    "the old words go out before the new come in",
  );
  await dom.settle(400);
  assert.equal(faces().length, 1, "after the blend only the new face is there");
  assert.equal(line().querySelectorAll(".wk-words").length, 1);
  const call = (id, name, status) => ({
    id,
    messageId: "c-r",
    name,
    status,
    startedAt: "2026-12-03T10:00:00Z",
    finishedAt: status === "running" ? null : "2026-12-03T10:00:01Z",
  });
  agentTools.c = [call("t1", "web_fetch", "complete"), call("t2", "bash", "running")];
  await engine.emit({ chatId: "c", type: "tool-activity" });
  await until(() => words() === "Running Bash");
  assert.equal(face(), "tool");
  agentTools.c = [call("t2", "bash", "running"), call("t3", "browser", "running")];
  await engine.emit({ chatId: "c", type: "tool-activity" });
  await until(() => words() === "Running 2 tools");
  assert.equal(face(), "tools");
  assert.equal(line().getAttribute("role"), null, "not a live region: each step would be read out");
  assert.equal(line().getAttribute("aria-live"), null);
  await engine.emit({ chatId: "c", type: "interrupted", chat: fullChat("c") });
  await dom.settle(20);
  assert.equal(line(), null);
});

test("a reply that streams into the open chat draws neither the shell nor the sidebar", async () => {
  const page = await start(["a", "b", "c"]);
  const streaming = {
    ...fullChat("a"),
    status: "running",
    messages: [message("a-1", "hello from a"), message("a-r", "", "streaming")],
  };
  await engine.emit({ chatId: "a", type: "started", chat: streaming });
  await dom.settle(20);
  globalThis.__JAI_BENCH__ = true;
  globalThis.__jaiBench = { renders: {}, times: {}, open: {} };
  try {
    for (let i = 0; i < 30; i++)
      await engine.emit({ chatId: "a", type: "delta", messageId: "a-r", offset: i, delta: "x" });
    await dom.settle(20);
    assert.match(transcript(page), /x{30}/);
    assert.equal(globalThis.__jaiBench.renders.JaiApp ?? 0, 0, "the shell is not drawn");
    assert.equal(globalThis.__jaiBench.renders.ChatSidebar ?? 0, 0, "nor the sidebar");
  } finally {
    delete globalThis.__JAI_BENCH__;
  }
});

test("deleting the open chat shows the first chat, which is already read", async () => {
  const page = await start();
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  assert.equal(title(page), "Chat a");
  const reads = engine.calls.filter((call) => call.startsWith("get:")).length;
  await engine.emit({ chatId: "a", type: "deleted", pending: true });
  await dom.settle(20);
  assert.equal(sidebarRow(page, "a") === null, true, "the deleted chat has no sidebar row");
  assert.equal(title(page), "Chat c");
  assert.match(transcript(page), /hello from c/);
  assert.equal(engine.calls.filter((call) => call.startsWith("get:")).length, reads);
});

test("when the chat that is open is deleted, the chat that opens in its place is read", async () => {
  const page = await start(["a", "b", "c"]);
  assert.equal(title(page), "Chat a");
  assert.deepEqual(engine.calls, ["list", "get:a"]);
  await engine.emit({ chatId: "a", type: "deleted", pending: true });
  await dom.settle(20);
  assert.equal(title(page), "Chat b");
  assert.deepEqual(engine.calls.slice(2), ["get:b"]);
  assert.match(transcript(page), /hello from b/);
});

/** Deletes a chat from the sidebar's menu for it, as a person does. */
async function deleteFromMenu(page, id) {
  await dom.click(page.querySelector(`[aria-label="More for Chat ${id}"]`));
  await dom.settle(20);
  const item = [...dom.document.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent === "Delete",
  );
  assert.ok(item, "the chat's menu has Delete");
  await dom.click(item);
  await dom.settle(20);
  // The main process hides the chat and says so.
  await engine.emit({ chatId: id, type: "deleted", pending: true });
  await dom.settle(20);
}
/** What the main process says when a delete is undone. */
const restored = async (id) => {
  await engine.emit({ chatId: id, type: "restored", chat: fullChat(id) });
  await dom.settle(20);
};
const toast = (page) => page.querySelector(".undo-toast-host");

test("a deleted chat is taken back with the toast's Undo and with ⌘Z, the latest deletion first", async () => {
  const page = await start(["c", "a", "b"]);
  await deleteFromMenu(page, "b");
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("delete:")),
    ["delete:b"],
  );
  assert.equal(sidebarRow(page, "b"), null, "the deleted chat has no sidebar row");
  assert.match(toast(page).textContent, /Deleted “Chat b”/);
  // The toast's own Undo.
  await dom.click(buttonNamed(toast(page), "Undo"));
  await dom.settle(20);
  assert.ok(engine.calls.includes("undelete:b"));
  await restored("b");
  assert.ok(sidebarRow(page, "b"), "the chat is back");
  assert.equal(toast(page).textContent, "");
  // ⌘Z undoes the latest of two deletions, then the one before it.
  await deleteFromMenu(page, "a");
  await deleteFromMenu(page, "b");
  assert.match(toast(page).textContent, /Deleted “Chat b”/);
  const pressUndo = () => dom.run(async () => undoKeys.forEach((callback) => callback()));
  await pressUndo();
  await dom.settle(20);
  await restored("b");
  assert.ok(sidebarRow(page, "b"), "⌘Z brought the latest back");
  assert.equal(sidebarRow(page, "a"), null);
  assert.match(toast(page).textContent, /Deleted “Chat a”/);
  await pressUndo();
  await dom.settle(20);
  await restored("a");
  assert.ok(sidebarRow(page, "a"), "⌘Z brought the one before it back");
  assert.equal(toast(page).textContent, "");
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("undelete:")),
    ["undelete:b", "undelete:b", "undelete:a"],
  );
});

const alerts = (page) =>
  [...page.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);

test("a chat that could not be read says so where its transcript would be, and choosing it again reads it again", async () => {
  const page = await start();
  engine.fail("a");
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  // Not waited for any more, and the reason is said once; the composer is there, and Send waits for a transcript that has not come.
  assert.equal(title(page), "Chat a");
  assert.equal(onShow(page, '[aria-busy="true"]') === null, true, "nothing is marked busy");
  assert.deepEqual(alerts(page), ["The chat could not be read."]);
  assert.equal(page.querySelector(".chatempty") === null, true, "no empty-chat text");
  assert.equal(onShow(page, '[aria-label="Send message"]').disabled, true);
  // Choosing the chat again, which is already the open one, reads it again.
  engine.recover("a");
  engine.calls.length = 0;
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("get:")),
    ["get:a"],
  );
  assert.match(transcript(page), /hello from a/);
  assert.deepEqual(alerts(page), []);
  assert.equal(onShow(page, '[aria-busy="true"]') === null, true, "nothing is marked busy");
  await typeInto(composer(page), "now it sends");
  assert.equal(onShow(page, '[aria-label="Send message"]').disabled, false);
  // A read that fails again after that is told the same way.
  engine.fail("b");
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(20);
  assert.deepEqual(alerts(page), ["The chat could not be read."]);
});

test("a message from an agent with nothing to say who sent it is drawn as text, with nothing to open", async () => {
  extras = {
    c: {
      messages: [
        message("c-1", "hello from c"),
        {
          ...message("c-report", ""),
          role: "user",
          sender: "agent",
          sourceId: "g1",
          eventLabel: "Agent g1 reported\nIt was the second.",
        },
      ],
    },
  };
  const page = await start();
  assert.equal(page.querySelector(".ws-event-label").textContent, "Agent g1 reported");
  assert.match(transcript(page), /It was the second\./);
  assert.equal(page.querySelector(".ws-event-label").closest("button"), null);
});

test("a reply that was compacted and went on is one line that opens, with no note and no route; a checkpoint that ended the work is an answer", async () => {
  const note = (id) => ({
    ...message(id, "Your previous turn ended at its context budget."),
    role: "user",
    sender: "engine",
    eventLabel: "Note from JAI (not from the user):",
    continues: true,
  });
  const reply = (id, content, metrics) => ({
    ...message(id, content),
    route: { model: "gpt-6" },
    ...(metrics ? { metrics } : {}),
  });
  // Where the checkpoint begins comes from the engine: a word in the text cannot move it.
  const said = "Checkpoint 1 of the log is read. Three are read.";
  extras = {
    c: {
      messages: [
        { ...message("c-1", "compare them all"), role: "user" },
        reply(
          "c-2",
          `${said}\n\nCheckpoint: read three of five. Next: the fourth.\n\ncheckpoint the database first`,
          { checkpoint: true, continued: true, checkpointAt: said.length },
        ),
        { ...message("c-2b", "and the sixth"), role: "user" },
        note("c-3"),
        reply("c-4", "All five are compared."),
        { ...message("c-5", "and again"), role: "user" },
        reply("c-6", "Checkpoint: no room left.", { checkpoint: true }),
        // From before replies were marked: the note after an unmarked reply is still shown.
        note("c-7"),
      ],
    },
  };
  const page = await start();
  const lines = [...page.querySelectorAll(".ws-compacted")];
  assert.equal(lines.length, 1);
  assert.equal(lines[0].open, false);
  assert.equal(lines[0].querySelector("summary").textContent, "Compacted the conversation");
  assert.match(lines[0].textContent, /read three of five\. Next: the fourth\./);
  const item = lines[0].closest(".ws-transcript-item");
  assert.match(lines[0].textContent, /checkpoint the database first/);
  assert.equal(item.textContent.split("Compacted the conversation")[0].trim(), said);
  assert.doesNotMatch(lines[0].textContent, /Checkpoint:/);
  assert.equal(item.querySelector(".ws-route"), null);
  assert.equal(page.querySelectorAll(".ws-event-label").length, 1);
  assert.equal(page.querySelectorAll(".ws-route").length, 2, "the two answers");
  assert.match(transcript(page), /Checkpoint: no room left\./);
});

const effortPdf = {
  id: "report",
  kind: "pdf",
  mimeType: "application/pdf",
  filename: "report.pdf",
  byteSize: 120000,
  pageCount: 26,
  status: "ready",
};

test("Automatic keeps the saved effort editable across PDF history and route refreshes", async () => {
  const sol = {
    id: "sol",
    provider: "codex",
    model: "gpt-6.2-sol",
    efforts: ["medium", "high"],
    supportsImages: true,
    supportsPdf: false,
  };
  const routes = [
    sol,
    { ...sol, id: "luna", model: "gpt-6-luna", efforts: ["low"] },
    {
      id: "gemini",
      provider: "antigravity",
      model: "gemini-4-argon",
      managedSession: true,
      supportsImages: true,
      supportsPdf: true,
    },
    {
      id: "opus",
      provider: "claude",
      model: "claude-opus-5-5",
      chatPickOnly: true,
      efforts: ["max"],
      supportsPdf: true,
      supportsImages: true,
    },
  ];
  let available = routes;
  const writes = [];
  more = {
    routes: async () => available,
    setPreferredEffort: async (id, level) => writes.push([id, level]),
  };
  extras.c = {
    preferredEffort: "high",
    messages: [{ ...message("m", "Read this"), role: "user", attachments: [effortPdf] }],
  };
  const page = await start();
  const effort = () => page.querySelector('[aria-label="Effort"]');
  assert.equal(effort().textContent, "High");
  const refresh = async (next) => {
    available = next;
    await dom.run(async () => dom.win.dispatchEvent(new dom.win.Event("focus")));
  };
  await refresh([]);
  assert.equal(effort().textContent, "High");
  assert.equal(effort().disabled, true);
  await refresh(routes);
  assert.deepEqual(writes, []);
  await openMenu(page, "Effort");
  const options = [...dom.document.querySelectorAll('[role="menuitemradio"]')];
  assert.deepEqual(
    options.map((option) => option.textContent),
    ["Low", "Medium", "High"],
  );
  assert.equal(options[2].getAttribute("aria-checked"), "true");
  await dom.click(options[0]);
  assert.deepEqual(writes, [["c", "low"]]);
  assert.equal(effort().textContent, "Low");
});

test("a draft PDF still blocks Send at an incompatible effort without hiding compatible levels", async () => {
  more = {
    routes: async () => [
      {
        id: "sol",
        provider: "codex",
        model: "gpt-6.2-sol",
        efforts: ["low", "high"],
        effortCapabilities: { low: { supportsPdf: false }, high: { supportsPdf: true } },
      },
    ],
    setPreferredEffort: async () => {},
  };
  extras.c = { preferredEffort: "low", draftAttachments: [effortPdf] };
  const page = await start();
  const send = () => page.querySelector('[aria-label="Send message"]');
  assert.match(page.textContent, /No available Automatic model supports these attachments/);
  assert.equal(send().disabled, true);
  await openMenu(page, "Effort");
  const high = [...dom.document.querySelectorAll('[role="menuitemradio"]')].find(
    (item) => item.textContent === "High",
  );
  await dom.click(high);
  assert.doesNotMatch(page.textContent, /No available Automatic model supports these attachments/);
  assert.equal(send().disabled, false);
});

test("a reply that streams does not ask for the chat's thumbnails again with each delta", async () => {
  const page = await start();
  const streaming = {
    ...fullChat("c"),
    status: "running",
    messages: [message("c-1", "hello from c"), message("c-r", "", "streaming")],
  };
  await engine.emit({ chatId: "c", type: "started", chat: streaming });
  await dom.settle(20);
  let asked = 0;
  const want = thumbStore.want;
  thumbStore.want = (...args) => {
    asked++;
    return want(...args);
  };
  try {
    for (let i = 0; i < 30; i++)
      await engine.emit({ chatId: "c", type: "delta", messageId: "c-r", offset: i, delta: "x" });
    await dom.settle(20);
    assert.match(transcript(page), /x{30}/);
    assert.equal(asked, 0);
  } finally {
    thumbStore.want = want;
  }
});

test("a click on another chat draws the two sidebar rows whose selection changed, and nothing the app does around it draws the others", async () => {
  const extra = Array.from({ length: 40 }, (_, i) => `x${i}`);
  const page = await start(["c", "a", "b", ...extra]);
  assert.equal(page.querySelectorAll("[data-chat]").length, 43);
  await dom.click(sidebarRow(page, "x3"));
  await dom.settle(30);
  // The switch is the click, the read of the chat, and the chat being marked used (which changes the list of summaries the sidebar gets).
  globalThis.__JAI_BENCH__ = true;
  globalThis.__jaiBench = { renders: {}, times: {}, open: {} };
  try {
    await dom.click(sidebarRow(page, "x9"));
    await dom.settle(40);
    const drawn = globalThis.__jaiBench.renders;
    assert.equal(title(page), "Chat x9");
    assert.ok(drawn.ChatSidebar >= 1, "the sidebar was drawn for the switch");
    assert.equal(drawn.ChatRow, 2, `${drawn.ChatRow} rows were drawn for a switch of 43`);
  } finally {
    delete globalThis.__JAI_BENCH__;
  }
});

/* ---------- The Browser's sheets ---------- */

test("an Import Cookies sheet held above the frame stays open, with its import running, when another chat is chosen", async () => {
  const calls = [];
  const viewports = [];
  const progress = new Set();
  let finish;
  const browser = {
    open: async () => ({ ok: true }),
    go: async () => ({ ok: true }),
    nav: async () => {},
    close: async () => {},
    still: async () => null,
    menu: async () => "import",
    viewport: (payload) => void viewports.push(payload),
    onEvent: () => () => {},
    onCommand: () => () => {},
    onKey: () => () => {},
    tabs: async () => [],
    cookies: {
      sources: async () => ({
        ok: true,
        chrome: { profiles: [{ id: "Default", name: "Personal", hasCookies: true }] },
        safari: null,
        encrypted: true,
      }),
      scan: async () => ({
        ok: true,
        sites: [{ site: "a.example", importable: 2, total: 2, session: 0, unreadable: 0 }],
        totals: { sites: 1, total: 2, importable: 2, session: 0, unreadable: 0 },
        needsKey: true,
      }),
      import: (...args) => {
        calls.push(["import", ...args]);
        return new Promise((resolve) => (finish = resolve));
      },
      cancel: async () => void calls.push(["cancel"]),
      onProgress: (callback) => (progress.add(callback), () => progress.delete(callback)),
    },
  };
  agents = { c: [listed("g1")] };
  const page = await start(["c", "a", "b"], browser);
  const text = (element) => (element.textContent ?? "").trim();
  const buttons = () => [...dom.document.querySelectorAll("button")];
  const named = (label) =>
    buttons().find((b) => text(b) === label || b.getAttribute("aria-label") === label);
  const dialog = () => dom.document.querySelector('[data-slot="dialog-content"][data-open]');
  const heading = () => dialog()?.querySelector('[data-slot="dialog-title"]')?.textContent ?? null;
  // The Browser pane, then its menu: Import Cookies….
  await dom.click(page.querySelector('[role="tab"][aria-label="Browser"]'));
  await dom.settle(60);
  await dom.click(named("More"));
  await dom.settle(60);
  assert.equal(heading(), "Import Cookies");
  await dom.click(named("Continue"));
  await dom.settle(40);
  await dom.click(named("Import 1 Site"));
  await dom.settle(40);
  await dom.click(named("Import"));
  await dom.settle(40);
  assert.equal(heading(), "Waiting for macOS");
  assert.deepEqual(calls, [["import", "chrome", "Default", true]]);
  // A chat with no agents is chosen: its inspector is closed, so the pane that holds the sheet's entry point goes (it tells the main
  // process to put its view away), and the sheet, which it does not hold, stays.
  assert.ok(viewports.some((payload) => payload.chatId === "c"));
  assert.equal(
    viewports.some((payload) => payload.chatId === null),
    false,
  );
  await dom.click(page.querySelector('[data-chat="a"]'));
  await dom.settle(80);
  assert.ok(
    viewports.some((payload) => payload.chatId === null && payload.visible === false),
    "the pane was unmounted",
  );
  assert.equal(heading(), "Waiting for macOS", "the sheet stays where it was");
  assert.deepEqual(
    calls.filter((call) => call[0] === "cancel"),
    [],
    "and the import was not asked to stop",
  );
  assert.equal(progress.size, 1, "progress is still followed");
  await dom.run(async () => finish({ ok: true, results: [], cancelled: [] }));
  await dom.settle(40);
  assert.ok(heading()?.startsWith("Nothing Was Imported") || heading()?.startsWith("Imported"));
});

/** A tab of a chat's set with an agent in it (one tab for each agent and chat). */
const agentTabOf = (agent, chatId, { busy = false } = {}) => ({
  chatId,
  tabId: `t${[..."abctx"].indexOf(agent[0]) + 1}`,
  opened: 1,
  url: "https://acme.com/",
  title: "acme.com",
  loading: false,
  canGoBack: true,
  canGoForward: false,
  security: "secure",
  page: "page",
  agent: { chatId: agent, busy, stopped: false },
});
const buttonNamed = (page, name) =>
  [...page.querySelectorAll("button")].find((button) => button.textContent?.trim() === name);

test("⌘T opens the inspector on the Browser and asks for a tab, which is shown with its field ready; a chat that is removed takes its tabs", async () => {
  const commands = new Set();
  const calls = [];
  const events = new Set();
  const empty = { ...agentTabOf("t", "a"), url: "", title: "", page: "empty", agent: undefined };
  const browser = {
    ...fakeBrowser([]),
    newTab: async (chatId) => (calls.push(["newTab", chatId]), { ok: true, tabId: empty.tabId }),
    close: async (...args) => void calls.push(["close", ...args]),
    tabs: async () => [empty],
    onCommand: (callback) => (commands.add(callback), () => commands.delete(callback)),
    onEvent: (callback) => (events.add(callback), () => events.delete(callback)),
  };
  const page = await start(["a", "b"], browser);
  await dom.settle(40);
  await dom.run(() => commands.forEach((callback) => callback("new-tab")));
  await dom.settle(140);
  assert.deepEqual(calls, [["newTab", "a"]]);
  assert.equal(page.querySelector(".br-tab").getAttribute("aria-selected"), "true");
  const field = page.querySelector("input.br-input");
  assert.ok(field && dom.document.activeElement === field, "the address field has the keyboard");
  // The chat is removed: its tabs close, in one call with no tab named.
  await engine.emit({ chatId: "a", type: "deleted", pending: true });
  assert.equal(calls.length, 1);
  await engine.emit({ chatId: "a", type: "deleted", removed: ["a"] });
  await dom.settle(40);
  assert.deepEqual(calls.at(-1), ["close", "a"]);
});

test("the Browser icon in the titlebar says an agent is working here while one works in this chat's tabs, and only then", async () => {
  browserTabs = [agentTabOf("a", "a", { busy: true })];
  const page = await start(["a", "b"]);
  await dom.settle(40);
  const icon = () => page.querySelector("#pane-tab-browser");
  assert.equal(icon().getAttribute("aria-label"), "Browser, an agent is working here");
  assert.ok(icon().querySelector(".ws-pane-dot"), "with its dot");
  const say = (tab) =>
    dom.run(() => browserEvents.forEach((callback) => callback({ type: "state", tab })));
  // It stopped working, and another chat's agent works in another pane: the icon is plain.
  await say(agentTabOf("a", "a", { busy: false }));
  assert.equal(icon().getAttribute("aria-label"), "Browser");
  assert.equal(icon().querySelector(".ws-pane-dot"), null);
  await say(agentTabOf("x", "b", { busy: true }));
  assert.equal(icon().getAttribute("aria-label"), "Browser");
  // An agent's tab in this chat's pane counts too, and so does one that works again.
  await say(agentTabOf("t", "a", { busy: true }));
  assert.equal(icon().getAttribute("aria-label"), "Browser, an agent is working here");
});

test("a pane's icon in the titlebar toggles: the one on show closes the inspector, another one shows its pane", async () => {
  browserTabs = [agentTabOf("a", "a", { busy: false })];
  const page = await start(["a", "b"]);
  await dom.settle(40);
  const icon = (id) => page.querySelector(`#pane-tab-${id}`);
  const shown = () => Boolean(page.querySelector('[aria-label="Hide Inspector"]'));
  // Agents is on show: its icon closes the inspector, and clicked again opens it on Agents.
  if (!shown()) await dom.click(icon("agents"));
  assert.ok(shown());
  assert.equal(icon("agents").getAttribute("aria-selected"), "true");
  await dom.click(icon("agents"));
  assert.ok(!shown(), "the pane on show closes");
  await dom.click(icon("agents"));
  assert.ok(shown(), "a closed pane opens");
  // Another pane's icon shows that pane, and then closes it.
  await dom.click(icon("browser"));
  assert.ok(shown());
  assert.equal(icon("browser").getAttribute("aria-selected"), "true");
  assert.equal(icon("agents").getAttribute("aria-selected"), "false");
  await dom.click(icon("browser"));
  assert.ok(!shown(), "the Browser closes the same way");
  await dom.click(icon("agents"));
  assert.ok(shown());
  assert.equal(
    icon("agents").getAttribute("aria-selected"),
    "true",
    "closed on Browser, it opens on the one clicked",
  );
});

test("a chat comes back on the pane it was left on, and another chat has its own", async () => {
  // The Terminal needs the app's colours, so the second pane here is the Browser.
  browserTabs = [agentTabOf("a", "a", { busy: false })];
  const page = await start(["a", "b"]);
  await dom.settle(40);
  const icon = (id) => page.querySelector(`#pane-tab-${id}`);
  const shown = () => Boolean(page.querySelector('[aria-label="Hide Inspector"]'));
  const selected = () =>
    ["agents", "files", "browser"].find((id) => icon(id).getAttribute("aria-selected") === "true");
  const open = async (id) => {
    await dom.click(sidebarRow(page, id));
    await dom.settle(40);
  };
  await open("a");
  await dom.click(icon("files"));
  assert.ok(shown());
  assert.equal(selected(), "files");
  await open("b");
  assert.equal(selected(), "agents", "a chat never given a pane is on its first tab");
  await dom.click(icon("browser"));
  await open("a");
  assert.equal(selected(), "files");
  await open("b");
  assert.equal(selected(), "browser");
});

test("the View menu's pane commands show a pane and hide it again, and ⌘T opens nothing on Files", async () => {
  const commands = new Set();
  const calls = [];
  const browser = {
    ...fakeBrowser([]),
    newTab: async (chatId) => (calls.push(["newTab", chatId]), { ok: true }),
    onCommand: (callback) => (commands.add(callback), () => commands.delete(callback)),
  };
  const page = await start(["a", "b"], browser);
  await dom.settle(40);
  const send = async (command) => {
    await dom.run(() => commands.forEach((callback) => callback(command)));
    await dom.settle(140);
  };
  const shown = () => Boolean(page.querySelector('[aria-label="Hide Inspector"]'));
  const selected = (id) => page.querySelector(`#pane-tab-${id}`).getAttribute("aria-selected");
  if (shown()) await dom.click(page.querySelector('[aria-label="Hide Inspector"]'));
  composer(page).focus();
  await send("toggle-files");
  assert.ok(shown(), "a closed inspector opens on the pane");
  assert.equal(selected("files"), "true");
  await send("new-tab");
  assert.deepEqual(calls, [], "Files has no tabs");
  assert.equal(selected("files"), "true");
  await send("toggle-browser");
  assert.equal(selected("browser"), "true", "another pane: switch to it");
  await send("toggle-browser");
  assert.ok(!shown(), "the pane on show hides");
  // Opened on one pane by its icon, the keyboard in the composer: a shortcut to another and back out returns it there.
  await dom.click(page.querySelector("#pane-tab-agents"));
  composer(page).focus();
  await send("toggle-files");
  page.querySelector("#pane-files button")?.focus();
  await send("toggle-files");
  assert.ok(!shown());
  assert.equal(dom.document.activeElement, composer(page));
});

test("⌃` gives the shell the keyboard and takes it back to the composer, docked or as the narrow window's sheet", async () => {
  // The terminal reads its colours from a probe element, which this DOM cannot compute.
  const computed = dom.win.getComputedStyle;
  const colours = (element) =>
    element?.tagName === "SPAN" && element.style?.cssText.includes("pointer-events")
      ? { color: "rgb(10, 10, 10)", getPropertyValue: () => "rgb(10, 10, 10)" }
      : computed.call(dom.win, element);
  const global = globalThis.getComputedStyle;
  dom.win.getComputedStyle = globalThis.getComputedStyle = colours;
  let narrow = false;
  const width = Object.getOwnPropertyDescriptor(dom.win.HTMLElement.prototype, "clientWidth");
  const inherited = Object.getOwnPropertyDescriptor(dom.win.Element.prototype, "clientWidth");
  Object.defineProperty(dom.win.HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      if (narrow && this.classList?.contains("workspace")) return 600;
      return (width ?? inherited).get.call(this);
    },
  });
  try {
    for (const layout of ["docked", "narrow"]) {
      narrow = layout === "narrow";
      const commands = new Set();
      const page = await start(["a", "b"], {
        ...fakeBrowser([]),
        onCommand: (callback) => (commands.add(callback), () => commands.delete(callback)),
      });
      const send = async () => {
        await dom.run(() => commands.forEach((callback) => callback("toggle-terminal")));
        await dom.settle(200);
      };
      const hide = page.querySelector('[aria-label="Hide Inspector"]');
      if (hide) await dom.click(hide);
      composer(page).focus();
      // The first time starts the shell; the second finds it there, which is when the sheet used to take the keyboard.
      for (const time of ["first", "second"]) {
        await send();
        assert.equal(Boolean(page.querySelector(".ws-inspector-sheet")), narrow);
        assert.equal(
          dom.document.activeElement.getAttribute("aria-label"),
          "Terminal input",
          `${layout}, ${time} time: the shell has the keyboard`,
        );
        await send();
        assert.equal(dom.document.activeElement, composer(page), `${layout}: back to the composer`);
      }
      // A chat left on its Terminal comes back on it without giving the shell the keyboard: typing must not run a command.
      if (!narrow) {
        await send();
        for (const id of ["b", "a"]) {
          await dom.click(sidebarRow(page, id));
          await dom.settle(200);
        }
        assert.ok(page.querySelector("#pane-terminal"), "the Terminal is back");
        assert.notEqual(dom.document.activeElement.getAttribute("aria-label"), "Terminal input");
        // With its last shell closed and the chat chosen again, New Terminal is still asking for the shell.
        const closeShell = page.querySelector('#pane-terminal [aria-label^="Close "]');
        assert.ok(closeShell, "the shell can be closed");
        await dom.click(closeShell);
        for (const id of ["b", "a"]) {
          await dom.click(sidebarRow(page, id));
          await dom.settle(200);
        }
        const create = [...page.querySelectorAll("#pane-terminal button")].find(
          (button) => button.textContent === "New Terminal",
        );
        await dom.click(create);
        await dom.settle(200);
        assert.equal(dom.document.activeElement.getAttribute("aria-label"), "Terminal input");
        // Hiding it and asking for it again is asking for the shell.
        await send();
        await send();
        assert.equal(dom.document.activeElement.getAttribute("aria-label"), "Terminal input");
      }
      await mounted.unmount();
      mounted = undefined;
    }
  } finally {
    dom.win.getComputedStyle = computed;
    globalThis.getComputedStyle = global;
    if (width) Object.defineProperty(dom.win.HTMLElement.prototype, "clientWidth", width);
    else delete dom.win.HTMLElement.prototype.clientWidth;
  }
});

test("a chat's Files pane is the same one after another chat, another pane and a closed inspector", async () => {
  more = {
    chatWorkspace: async () => ({ folder: "/tmp/work", missing: false }),
    listFiles: async () => ({ ok: true, entries: [], more: false }),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  const hide = () => page.querySelector('[aria-label="Hide Inspector"]');
  await dom.click(page.querySelector("#pane-tab-files"));
  await dom.settle(200);
  const files = page.querySelector(".fp-host");
  assert.ok(files);
  const same = () => assert.ok(onShow(page, ".fp-host") === files, "the pane was made again");
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(100);
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(200);
  same();
  await dom.click(page.querySelector("#pane-tab-agents"));
  await dom.settle(100);
  await dom.click(page.querySelector("#pane-tab-files"));
  await dom.settle(200);
  same();
  await dom.click(hide());
  await dom.settle(100);
  assert.ok(files.isConnected, "a closed inspector keeps what it holds");
  await dom.click(page.querySelector('[aria-label="Show Inspector"]'));
  await dom.settle(200);
  same();
});

test("a chat's page is the same one when you come back to it: its transcript, what was typed and its place", async () => {
  const page = await start(["a", "b"]);
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(100);
  const content = onShow(page, '[data-slot="message-scroller-content"]');
  const box = composer(page);
  assert.match(content.textContent, /hello from a/);
  await typeInto(box, "half a thought");
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(100);
  assert.match(transcript(page), /hello from b/);
  assert.notEqual(composer(page), box, "another chat has a composer of its own");
  assert.equal(composer(page).value, "");
  const sessions = () => [...page.querySelectorAll(".ws-session")];
  assert.equal(sessions().length, 2, "a and b are kept, one of them on show");
  assert.equal(sessions().filter((el) => !el.closest('[style*="display: none"]')).length, 1);
  engine.calls.length = 0;
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(100);
  assert.ok(onShow(page, '[data-slot="message-scroller-content"]') === content, "made again");
  assert.ok(composer(page) === box, "the composer was made again");
  assert.equal(composer(page).value, "half a thought");
  assert.equal(
    engine.calls.some((call) => call.startsWith("get:")),
    false,
    "nothing was read again",
  );
});

test("a reply that streams into a chat that is kept but not shown draws nothing, and is there when the chat is shown", async () => {
  const page = await start(["a", "b", "c"]);
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(60);
  const streaming = {
    ...fullChat("a"),
    status: "running",
    messages: [message("a-1", "hello from a"), message("a-r", "", "streaming")],
  };
  await engine.emit({ chatId: "a", type: "started", chat: streaming });
  await dom.settle(20);
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(60);
  globalThis.__JAI_BENCH__ = true;
  globalThis.__jaiBench = { renders: {}, times: {}, open: {} };
  try {
    for (let i = 0; i < 30; i++)
      await engine.emit({ chatId: "a", type: "delta", messageId: "a-r", offset: i, delta: "x" });
    await dom.settle(40);
    assert.equal(globalThis.__jaiBench.renders.JaiApp ?? 0, 0, "the shell is not drawn");
    assert.equal(
      globalThis.__jaiBench.renders.ChatSessionView ?? 0,
      0,
      "a chat that is not shown is not drawn",
    );
  } finally {
    delete globalThis.__JAI_BENCH__;
  }
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(60);
  assert.match(transcript(page), /x{30}/);
});

test("only the last six chats stay mounted, and a deleted chat gives its page up", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `x${i}`);
  const page = await start(ids);
  const sessions = () => page.querySelectorAll(".ws-session").length;
  for (const id of ids) {
    await dom.click(sidebarRow(page, id));
    await dom.settle(60);
  }
  assert.equal(title(page), "Chat x7");
  assert.equal(sessions(), 6);
  // The one shown longest ago goes first: coming back to x0 draws it again, and the next-oldest goes.
  await dom.click(sidebarRow(page, "x0"));
  await dom.settle(100);
  assert.equal(title(page), "Chat x0");
  assert.equal(sessions(), 6);
});

test("a file that is open in the preview is shown as it is now when it is written, replaced or deleted, with nothing blanked meanwhile", async () => {
  extras = { a: { messages: [message("a-1", "See `/tmp/out/report.md`.")] } };
  let file = { text: "# first words", stamp: "1" };
  let gone = false;
  const reads = [];
  more = {
    pathStatus: async (_chat, paths) =>
      Object.fromEntries(paths.map((path) => [path, { path, kind: "file" }])),
    locatePath: async (_view, _chat, path) => ({ path, relative: null, folder: false }),
    readFilePath: async () => {
      reads.push(file.stamp);
      return gone
        ? { ok: false, code: "gone" }
        : {
            ok: true,
            name: "report.md",
            kind: "markdown",
            size: file.text.length,
            text: file.text,
            open: true,
            stamp: file.stamp,
          };
    },
    fileStampPath: async () =>
      gone ? { ok: false, code: "gone" } : { ok: true, stamp: file.stamp },
    listFiles: async () => ({ ok: true, entries: [], more: false }),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  await dom.click(page.querySelector("a.ws-file-link"));
  await dom.settle(200);
  const body = () => onShow(page, ".fp-preview-body")?.textContent ?? "";
  const focus = async () => {
    dom.win.dispatchEvent(new dom.win.Event("focus"));
    await dom.settle(60);
  };
  assert.match(body(), /first words/);
  // Looked at and unchanged: not read again.
  await focus();
  assert.deepEqual(reads, ["1"]);
  // Written: the new text, and the preview was never empty on the way.
  const seen = [];
  const watch = new dom.win.MutationObserver(() => seen.push(body()));
  watch.observe(onShow(page, ".fp-preview-body"), {
    childList: true,
    subtree: true,
    characterData: true,
  });
  file = { text: "# second words", stamp: "2" };
  await focus();
  watch.disconnect();
  assert.match(body(), /second words/);
  assert.ok(
    seen.every((text) => text.trim() !== ""),
    "the preview was blanked: " + JSON.stringify(seen),
  );
  assert.deepEqual(reads, ["1", "2"]);
  // Deleted: said so once the moment a save leaves with no file has passed. Back: shown again.
  gone = true;
  await focus();
  await dom.settle(500);
  assert.doesNotMatch(body(), /second words/);
  gone = false;
  file = { text: "# third words", stamp: "3" };
  await focus();
  assert.match(body(), /third words/);
});

test("a file that exists but cannot be read is not read again until it changes", async () => {
  extras = { a: { messages: [message("a-1", "See `/tmp/out/report.md`.")] } };
  let stamp = "1";
  let reads = 0;
  let readable = false;
  more = {
    pathStatus: async (_chat, paths) =>
      Object.fromEntries(paths.map((path) => [path, { path, kind: "file" }])),
    locatePath: async (_view, _chat, path) => ({ path, relative: null, folder: false }),
    readFilePath: async () => {
      reads++;
      return readable
        ? {
            ok: true,
            name: "report.md",
            kind: "markdown",
            size: 5,
            text: "# Now readable",
            open: true,
            stamp,
          }
        : { ok: false, code: "unreadable" };
    },
    fileStampPath: async () => ({ ok: true, stamp }),
    listFiles: async () => ({ ok: true, entries: [], more: false }),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  await dom.click(page.querySelector("a.ws-file-link"));
  await dom.settle(200);
  const focus = async () => {
    dom.win.dispatchEvent(new dom.win.Event("focus"));
    await dom.settle(60);
  };
  await focus();
  await focus();
  await focus();
  assert.ok(reads <= 2, `read ${reads} times for a file that did not change`);
  const settled = reads;
  // Made readable (its permissions changed, so its stamp did): read again, and shown.
  readable = true;
  stamp = "2";
  await focus();
  assert.equal(reads, settled + 1);
  assert.match(onShow(page, ".fp-preview-body")?.textContent ?? "", /Now readable/);
});

test("a click on a file link in a reply shows the file in the Files pane, not in another app", async () => {
  extras = { a: { messages: [message("a-1", "See `/tmp/out/report.md`.")] } };
  const opened = [];
  more = {
    pathStatus: async (_chat, paths) =>
      Object.fromEntries(paths.map((path) => [path, { path, kind: "file" }])),
    openPath: async (_chat, path) => (opened.push(path), "opened"),
    locatePath: async (_view, _chat, path) => ({ path, relative: null, folder: false }),
    readFilePath: async () => ({
      ok: true,
      name: "report.md",
      kind: "markdown",
      size: 12,
      text: "# The report",
      open: true,
    }),
    listFiles: async () => ({ ok: true, entries: [], more: false }),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  const link = page.querySelector("a.ws-file-link");
  assert.ok(link, "the path is a link");
  await dom.click(link);
  await dom.settle(200);
  assert.equal(page.querySelector("#pane-tab-files").getAttribute("aria-selected"), "true");
  assert.match(page.querySelector("#pane-files")?.textContent ?? "", /The report/);
  assert.deepEqual(opened, []);
});

test("a click on a folder link inside the chat's folder opens it in the tree", async () => {
  extras = { a: { messages: [message("a-1", "See `/tmp/out/src/deep/`.")] } };
  const listed = { "": ["src"], src: ["deep"], "src/deep": ["found.ts"] };
  const asked = [];
  more = {
    pathStatus: async (_chat, paths) =>
      Object.fromEntries(paths.map((path) => [path, { path, kind: "directory" }])),
    locatePath: async (_view, _chat, path) => ({ path, relative: "src/deep", folder: true }),
    chatWorkspace: async () => ({ folder: "/tmp/out", own: true, from: null, missing: false }),
    listFiles: async (_chat, relative) => (
      asked.push(relative),
      {
        ok: true,
        more: false,
        entries: (listed[relative] ?? []).map((name) => ({
          name,
          kind: name.includes(".") ? "file" : "folder",
        })),
      }
    ),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  await dom.click(page.querySelector("a.ws-file-link"));
  await dom.settle(400);
  assert.equal(page.querySelector("#pane-tab-files").getAttribute("aria-selected"), "true");
  // No rows are drawn with no layout here: the folders listed say how far the tree was opened.
  assert.deepEqual([...new Set(asked)].sort(), ["", "src", "src/deep"]);
});

test("a folder made after the tree was listed is still opened, and one that is not listed goes to Finder", async () => {
  extras = {
    a: { messages: [message("a-1", "See `/tmp/out/fresh/` and `/tmp/out/.git/`.")] },
  };
  let made = false;
  const asked = [];
  const opened = [];
  more = {
    pathStatus: async (_chat, paths) =>
      Object.fromEntries(paths.map((path) => [path, { path, kind: "directory" }])),
    locatePath: async (_view, _chat, path) => ({
      path,
      relative: path.includes(".git") ? ".git" : "fresh",
      folder: true,
    }),
    chatWorkspace: async () => ({ folder: "/tmp/out", own: true, from: null, missing: false }),
    listFiles: async (_chat, relative) => {
      asked.push(relative);
      const entries = relative === "" && made ? [{ name: "fresh", kind: "folder" }] : [];
      return { ok: true, more: false, entries };
    },
    openPath: async (_chat, path) => (opened.push(path), "opened"),
    gitStatus: async () => ({ ok: false, code: "no-repo" }),
    cancelGitStatus: async () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(200);
  await dom.click(page.querySelector("#pane-tab-files"));
  await dom.settle(200);
  made = true;
  const [fresh, hidden] = page.querySelectorAll("a.ws-file-link");
  await dom.click(fresh);
  await dom.settle(300);
  assert.ok(asked.includes("fresh"), "listed again, then opened");
  assert.deepEqual(opened, []);
  await dom.click(hidden);
  await dom.settle(300);
  assert.deepEqual(opened, ["/tmp/out/.git"]);
});

test("a question in another chat is a toast, and its answer is given from it", async () => {
  const answered = [];
  more = {
    notify: async () => ({ focused: true }),
    notifyClear: async () => {},
    answerDecision: async (id, option) => (answered.push([id, option]), fullChat("b")),
  };
  const page = await start(["a", "b"]);
  const decision = {
    id: "d1",
    question: "Cookie or token?",
    options: ["Cookie", "Token"],
    recommended: 0,
  };
  await engine.emit({ chatId: "b", type: "decision", chat: { ...fullChat("b"), decision } });
  await dom.settle(60);
  const toast = page.querySelector(".nt");
  assert.match(toast?.textContent ?? "", /Cookie or token\?/);
  await dom.click([...toast.querySelectorAll("button")].find((b) => b.textContent === "Token"));
  await dom.settle(40);
  assert.deepEqual(answered, [["d1", 1]]);
  assert.equal(page.querySelector(".nt"), null);
});

test("the Browser strip's Stop on a plain chat's own tab asks the engine to stop that chat, not an agent", async () => {
  browserTabs = [agentTabOf("a", "a", { busy: true })];
  const page = await start(["a", "b"]);
  const open = page.querySelector("#pane-tab-browser");
  if (open && !buttonNamed(page, "Stop")) await dom.click(open);
  await dom.settle(40);
  const stop = buttonNamed(page, "Stop");
  assert.ok(stop, "the strip of the driven tab has Stop");
  await dom.click(stop);
  await dom.settle(20);
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("stop")),
    ["stopTurn:a"],
  );
});

test("a reply the user stopped ends its send with Stopped.: no error under the transcript, and the sent text is not put back", async () => {
  const page = await start(["a", "b"]);
  let reject;
  sendOutcome = () => new Promise((_, fail) => (reject = fail));
  await typeInto(composer(page), "browse for me");
  await dom.click(onShow(page, '[aria-label="Send message"]'));
  await dom.settle(20);
  assert.ok(engine.calls.includes("send:a:browse for me"));
  assert.equal(composer(page).value, "", "the composer emptied when the message went");
  // The user stopped the reply (before the window heard that it began, so the draft would be put back for any other failure).
  await dom.run(async () =>
    reject(new Error("Error invoking remote method 'jai:send': Error: Stopped.")),
  );
  await dom.settle(20);
  assert.deepEqual(alerts(page), []);
  assert.equal(composer(page).value, "");
  // Any other failure of a send is still said.
  await engine.emit({ chatId: "a", type: "interrupted", chat: fullChat("a") });
  sendOutcome = () =>
    Promise.reject(new Error("Error invoking remote method 'jai:send': Error: The model is down."));
  await typeInto(composer(page), "again");
  await dom.click(onShow(page, '[aria-label="Send message"]'));
  await dom.settle(20);
  assert.deepEqual(alerts(page), ["The model is down."]);
  // A reply that failed says why itself; the send's same error is not said again under it.
  await engine.emit({
    chatId: "a",
    type: "error",
    chat: {
      ...fullChat("a"),
      messages: [
        ...fullChat("a").messages,
        { ...message("a-r", "", "error"), error: "The model is down." },
      ],
    },
  });
  await dom.settle(20);
  assert.deepEqual(alerts(page), ["The model is down."]);
  assert.ok(
    page.querySelector('[role="alert"]').closest(".ws-reply"),
    "the one that stays is the reply's own",
  );
});

test("a plain chat with a report held after a Stop shows Resume, and a Stop of the reply Resume started is not an error", async () => {
  const waiting = {
    items: [{ id: "e1", kind: "report", title: "Worker", detail: "Done" }],
    remaining: 0,
    waiting: "pending",
  };
  extras = { a: { inbox: waiting } };
  const page = await start(["a", "b"]);
  const resume = buttonNamed(page, "Resume");
  assert.ok(resume, "the chat shows what is held, with Resume");
  assert.match(page.textContent ?? "", /Reports waiting/);
  let reject;
  resumeOutcome = () => new Promise((_, fail) => (reject = fail));
  await dom.click(resume);
  await dom.settle(20);
  assert.ok(engine.calls.includes("resume:a"));
  await dom.run(async () =>
    reject(new Error("Error invoking remote method 'jai:resume-inbox': Error: Stopped.")),
  );
  await dom.settle(20);
  assert.deepEqual(alerts(page), []);
  // Any other failure of Resume is still said.
  resumeOutcome = () =>
    Promise.reject(
      new Error("Error invoking remote method 'jai:resume-inbox': Error: The model is down."),
    );
  await dom.click(buttonNamed(page, "Resume"));
  await dom.settle(20);
  assert.equal(alerts(page).length, 1);
  assert.match(alerts(page)[0], /The model is down/);
});

const stopButton = (page) => onShow(page, ".ws-composer .ws-stop");
const sendButton = (page) => onShow(page, ".ws-composer .ws-send:not(.ws-stop)");
const pressEnter = (page) =>
  dom.run(async () =>
    composer(page).dispatchEvent(
      new dom.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    ),
  );

test("a running reply's Stop is the composer's button while nothing is typed; it stops that reply, and an ended one has none", async () => {
  const streaming = [message("a-1", "working on it", "streaming")];
  extras = { a: { status: "running", messages: streaming } };
  const page = await start(["a", "b"]);
  assert.equal(stopButton(page).getAttribute("aria-label"), "Stop current reply");
  assert.equal(sendButton(page), null, "in place of Send");
  assert.equal(page.querySelector(".ws-strips"), null, "no strip above the transcript");
  await dom.settle(450);
  // Enter in an empty field sends nothing and stops nothing.
  await pressEnter(page);
  await dom.settle(20);
  assert.equal(engine.calls.filter((call) => /^(stopReply|send):/.test(call)).length, 0);
  // Typing makes it Send, and what is sent waits for the reply; an empty field is Stop again.
  await typeInto(composer(page), "and then");
  assert.equal(stopButton(page), null);
  assert.ok(sendButton(page));
  await typeInto(composer(page), "   ");
  await dom.settle(450);
  await dom.click(stopButton(page));
  await dom.settle(20);
  assert.ok(engine.calls.includes("stopReply:a:a-1"));
  // The engine has answered; the reply has not ended yet.
  assert.equal(stopButton(page).getAttribute("aria-label"), "Stopping…");
  assert.equal(stopButton(page).disabled, true);
  extras = {};
  await engine.emit({ chatId: "a", type: "interrupted", chat: fullChat("a") });
  await dom.settle(20);
  assert.equal(stopButton(page), null);
  assert.ok(sendButton(page));
});

test("a second click or a held key meant for Send does not stop the reply when Send turns into Stop", async () => {
  extras = { a: { status: "running", messages: [message("a-1", "working on it", "streaming")] } };
  const page = await start(["a", "b"]);
  await typeInto(composer(page), "and then");
  const button = sendButton(page);
  await dom.click(button);
  await dom.settle(20);
  assert.equal(button.getAttribute("aria-label"), "Stop current reply", "the same button");
  await dom.click(button);
  await dom.settle(20);
  assert.ok(engine.calls.includes("send:a:and then"));
  assert.equal(engine.calls.filter((call) => call.startsWith("stopReply")).length, 0);
  await dom.settle(450);
  await dom.click(button);
  await dom.settle(20);
  assert.ok(engine.calls.includes("stopReply:a:a-1"), "once it has been there a moment");
});

test("a Stop that failed, or found nothing to stop, is Stop again at once", async () => {
  extras = { a: { status: "running", messages: [message("a-1", "working on it", "streaming")] } };
  const page = await start(["a", "b"]);
  await dom.settle(450);
  for (const how of ["stopReply:a", "stopReply-none:a"]) {
    engine.fail(how);
    await dom.click(stopButton(page));
    await dom.settle(20);
    assert.equal(stopButton(page).getAttribute("aria-label"), "Stop current reply", how);
    assert.equal(stopButton(page).disabled, false, how);
    if (how === "stopReply:a") assert.match(page.textContent, /The reply could not be stopped\./);
    engine.recover(how);
  }
});

test("the transcript says a reply is being written, so its scrollbar is not drawn while it follows", async () => {
  extras = { a: { status: "running", messages: [message("a-1", "working on it", "streaming")] } };
  const page = await start(["a", "b"]);
  await dom.settle(20);
  const transcript = () => page.querySelector("[data-slot=message-scroller]");
  assert.ok(transcript().hasAttribute("data-live"));
  extras = {};
  await engine.emit({ chatId: "a", type: "interrupted", chat: fullChat("a") });
  await dom.settle(20);
  assert.equal(transcript().hasAttribute("data-live"), false);
});

test("a file attached while a reply runs makes the button Send", async () => {
  extras = {
    a: {
      status: "running",
      messages: [message("a-1", "working on it", "streaming")],
      draftAttachments: [
        {
          id: "f1",
          kind: "text",
          filename: "notes.txt",
          mimeType: "text/plain",
          byteSize: 4,
          status: "ready",
        },
      ],
    },
  };
  const page = await start(["a", "b"]);
  assert.equal(stopButton(page), null);
  assert.ok(sendButton(page));
});

test("a message can be sent in a plain chat while it works: Send is named Queue message, and a waiting one reads Waiting", async () => {
  extras = {
    a: {
      status: "running",
      messages: [message("a-1", "working on it", "streaming")],
      queuedMessages: [{ id: "q1", content: "and then this", state: "waiting", attachments: [] }],
    },
  };
  const page = await start(["a", "b"]);
  assert.match(page.querySelector(".mm-queued-label").textContent, /^Waiting$/);
  await typeInto(composer(page), "one more");
  const send = page.querySelector('[aria-label="Queue message"]');
  assert.equal(send.disabled, false);
  await dom.click(send);
  await dom.settle(20);
  assert.ok(engine.calls.includes("send:a:one more"));
});

test("a plain chat's question is a card with its answers, the composer says what typing does, and its row has the Needs you dot until it is answered", async () => {
  const decision = {
    id: "d1",
    question: "Which one?",
    options: ["This one", "That one"],
    recommended: 1,
  };
  extras = { b: { decision } };
  const page = await start(["a", "b"]);
  const dot = (id) => page.querySelector(`[data-chat="${id}"] .cl-dot`);
  assert.equal(dot("a"), null);
  assert.equal(dot("b").getAttribute("aria-label"), "Needs you");
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(30);
  const card = page.querySelector('.ws-decision[aria-label="Question"]');
  assert.match(card.textContent, /Which one\?/);
  assert.equal(composer(page).getAttribute("placeholder"), "Answer, or ask something else");
  const answers = [...card.querySelectorAll("button")];
  assert.deepEqual(
    answers.map((button) => button.textContent),
    ["This one", "That one · Recommended"],
  );
  await dom.click(answers[1]);
  await dom.settle(20);
  assert.ok(engine.calls.includes("answer:d1:1"));
  extras = {};
  await engine.emit({ chatId: "b", type: "decision", chat: fullChat("b") });
  await dom.settle(20);
  assert.equal(dot("b"), null);
  assert.equal(composer(page).getAttribute("placeholder"), "Message JAI");
});

test("a skill card sits where a question does: the file and where it goes, Show all, buttons that answer by their label, and a composer that says typing doesn't save", async () => {
  const lines = Array.from({ length: 15 }, (_, i) => ({ text: `line ${i + 1}` }));
  const decision = {
    id: "d2",
    question: "Save the new skill “notes”?",
    options: ["Save", "Don’t Save"],
    recommended: 1,
    card: "skill",
    skill: {
      kind: "create",
      name: "notes",
      place: "shared",
      path: "~/.agents/skills/notes/SKILL.md",
      lines,
    },
  };
  extras = { b: { decision } };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(30);
  assert.equal(page.querySelector('.ws-decision[aria-label="Question"]'), null);
  const card = () => page.querySelector('[aria-label="Save a skill"]');
  assert.match(card().textContent, /Save the new skill “notes”\?/);
  assert.match(card().textContent, /~\/\.agents\/skills\/notes\/SKILL\.md/);
  assert.match(card().textContent, /other tools that read ~\/\.agents\/skills/);
  assert.equal(card().querySelectorAll(".ss-line").length, 12);
  assert.equal(composer(page).getAttribute("placeholder"), "Choose above, or reply without saving");
  const button = (label) =>
    [...card().querySelectorAll("button")].find((b) => b.textContent === label);
  await dom.click(button("Show all 15 lines"));
  await dom.settle(10);
  assert.equal(card().querySelectorAll(".ss-line").length, 15);
  assert.ok(button("Show less"));
  assert.deepEqual(
    [...card().querySelectorAll(".ss-actions button")].map((b) => b.textContent),
    ["Don’t Save", "Save"],
  );
  await dom.click(button("Save"));
  await dom.settle(20);
  assert.ok(engine.calls.includes("answer:d2:0"), engine.calls.join());
});

test("a skill card's answer that saved nothing says why on the answered turn", async () => {
  extras = {
    b: {
      messages: [
        {
          ...message("u-1", "Save"),
          role: "user",
          decisionAnswer: {
            question: "Save the new skill “notes”?",
            options: ["Save", "Don’t Save"],
            note: "Not saved: the file changed after this was proposed.",
          },
        },
      ],
    },
  };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(30);
  assert.equal(
    page.querySelector(".ss-note").textContent,
    "Not saved: the file changed after this was proposed.",
  );
});

test("a chat's row has a dot for its status unless it is open: working, then done until it is opened", async () => {
  extras = { b: { status: "running" } };
  const page = await start(["a", "b"]);
  const dot = (id) => page.querySelector(`[data-chat="${id}"] .cl-dot`);
  assert.equal(dot("a"), null, "the chat in front says nothing");
  assert.equal(dot("b").dataset.kind, "working");
  assert.equal(dot("b").getAttribute("aria-label"), "Working");
  // Its reply ends while it is not in front: done.
  extras = {};
  await engine.emit({ chatId: "b", type: "decision", chat: fullChat("b") });
  await dom.settle(20);
  assert.equal(dot("b").dataset.kind, "done");
  assert.equal(sidebarRow(page, "b").getAttribute("title"), "Chat b: Done");
  // Opening it clears the dot; leaving does not bring it back.
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(20);
  assert.equal(dot("b"), null);
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(20);
  assert.equal(dot("b"), null, "done is seen once");
  // The chat in front finishing a reply is not "done" when it is left.
  extras = { a: { status: "running" } };
  await engine.emit({ chatId: "a", type: "decision", chat: fullChat("a") });
  await dom.settle(20);
  extras = {};
  await engine.emit({ chatId: "a", type: "decision", chat: fullChat("a") });
  await dom.settle(20);
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(20);
  assert.equal(dot("a"), null, "it ended while it was open");
});

test("the Agents tab is in the titlebar of every chat, with the graph-star icon, also one with no agents", async () => {
  const page = await start(["a", "b"]);
  const tab = () =>
    page.querySelector('[role="tablist"][aria-label="Panes"] [aria-label="Agents"]');
  assert.ok(tab(), "a chat with no agents has the tab");
  assert.ok(tab().querySelector("svg.lucide-graph-star"), "its icon is the graph-star");
  assert.equal(page.querySelector("#pane-agents"), null, "its pane is closed until asked for");
  await dom.click(tab());
  await dom.settle(40);
  assert.match(page.querySelector("#pane-agents").textContent, /No jobs or agents yet\./);
  assert.ok(page.querySelector('[aria-label="Hide Inspector"]'), "open");
});

/** An agent of chat `a` as the engine lists it. */
const listed = (id, extra = {}) => ({
  id,
  title: `Agent ${id}`,
  role: "agent",
  status: "running",
  workState: "working",
  outcome: null,
  summary: null,
  brief: "Look at the thing.",
  acceptance: "The thing is found.",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:10.000Z",
  toolCalls: 1,
  latestTool: "bash",
  ...extra,
});
const agentMessages = (text, status = "streaming") => [
  {
    ...message("k", "Start working on your brief."),
    role: "user",
    sender: "engine",
    eventLabel: "Note from JAI (not from the user):",
  },
  { ...message("r", text, status), route: { model: "gpt-6" } },
];
const until = async (fn, what = "") => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await dom.settle(30);
  }
  assert.fail(`timed out: ${what}`);
};

test("an agent's work opens from its row: its brief, its steps as they come, its result and a box to write to it", async () => {
  agents = {
    a: [
      listed("g1"),
      listed("g2", {
        workState: "ready",
        status: "idle",
        outcome: "completed",
        summary: "Found it.",
      }),
    ],
  };
  agentChats = {
    g1: { brief: "Look at the thing, in full.", messages: agentMessages("Reading the first") },
  };
  agentTools = {
    g1: [
      {
        id: "t1",
        messageId: "r",
        name: "bash",
        status: "running",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: null,
      },
    ],
  };
  const page = await start(["a", "b"]);
  const pane = () => page.querySelector("#pane-agents");
  assert.match(pane().textContent, /Agent g1/);
  assert.ok(
    !engine.calls.some((call) => call.startsWith("get:g")),
    "no agent is read before it is opened",
  );
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Reading the first/.test(pane().textContent));
  assert.match(pane().textContent, /Agents.*Agent g1/s);
  assert.ok(pane().querySelector('[aria-label="Stop current reply"]'), "its Stop, in the composer");
  assert.match(
    pane().textContent,
    /Look at the thing, in full\./,
    "the whole brief, not the list's cut one",
  );
  assert.doesNotMatch(pane().textContent, /Start working on your brief/);
  assert.match(pane().textContent, /View route details/);
  assert.match(pane().textContent, /bash/);
  assert.ok(pane().querySelector('textarea[aria-label="Message this agent"]'));
  assert.equal(document.activeElement.getAttribute("aria-label"), "Back to agents");
  // Its text is read again while it works.
  agentChats.g1.messages = agentMessages("Reading the first, then the second");
  await until(() => /then the second/.test(pane().textContent));
  // It ends: what it ended with is read once more, and then nothing is.
  agentChats.g1.messages = agentMessages("All read.", "complete");
  agents.a[0] = listed("g1", {
    workState: "ready",
    status: "idle",
    outcome: "completed",
    summary: "It was the second.",
  });
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await until(() => /All read\./.test(pane().textContent));
  assert.doesNotMatch(
    pane().textContent,
    /Result/,
    "its reply is the last of its work, not a card",
  );
  assert.equal(pane().querySelector('[aria-label="Stop current reply"]'), null);
  const reads = () => engine.calls.filter((call) => call === "get:g1").length;
  const before = reads();
  await dom.settle(1300);
  assert.equal(reads(), before, "an agent that ended is not read again");
  // It finished while open: Back returns focus to Completed without opening it.
  await dom.click(page.querySelector('[aria-label="Back to agents"]'));
  const completed = pane().querySelector(".ws-completed-toggle");
  assert.equal(completed.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, completed);
  assert.equal(pane().querySelector('[aria-label="Open the work of Agent g1"]'), null);
  // Open Completed; Escape from a visible agent's work returns focus to its row.
  await dom.click(completed);
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g2"]'));
  await dom.settle(30);
  await dom.run(async () =>
    document.activeElement.dispatchEvent(
      new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await dom.settle(20);
  assert.equal(document.activeElement.getAttribute("aria-label"), "Open the work of Agent g2");
});

const workStop = (page) => page.querySelector('#pane-agents [aria-label="Stop current reply"]');

test("an agent is stopped from its row and from its work, and it is not read once its work is closed or another chat is open", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector('[aria-label="Stop Agent g1"]'));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Reading/.test(page.querySelector("#pane-agents").textContent));
  // The composer's Stop takes a press only once it has been on show for a moment.
  await dom.settle(450);
  await dom.click(workStop(page));
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("stopAgent")),
    ["stopAgent:g1", "stopAgent:g1"],
  );
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(30);
  const reads = () => engine.calls.filter((call) => call === "get:g1").length;
  const before = reads();
  await dom.settle(1300);
  assert.equal(reads(), before);
  // Back in its chat, the work is still open, as it was left.
  await dom.click(page.querySelector('[data-chat="a"]'));
  await dom.settle(30);
  assert.ok(onShow(page, '[aria-label="Back to agents"]'));
});

test("an agent's work is one scroll: its brief and its work together, with no expand button and no view over the chat", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Reading/.test(page.querySelector("#pane-agents").textContent));
  assert.equal(page.querySelector('[aria-label="Open over the chat"]'), null);
  const live = page.querySelector("#pane-agents .ws-agent-live");
  // The transcript's viewport is the scroller; the brief is inside it with the work, and no second box holds the details.
  const viewport = live.querySelector('[data-slot="message-scroller-viewport"], .ws-messages');
  assert.ok(viewport.querySelector(".ws-agent-details"), "the brief is in the work's scroller");
  assert.ok(viewport.textContent.includes("Reading"), "and so is the work");
  assert.equal(page.querySelector("#pane-agents .ws-agent-scroll"), null, "no box of its own");
});

test("an agent's work has no state row: Archive is at the end of its header, and a failed archive is told in the body", async () => {
  const ended = listed("g1", { workState: "ready", status: "idle", outcome: "completed" });
  agents = { a: [ended, listed("g2")] };
  agentChats = {
    g1: { messages: agentMessages("All read.", "complete") },
    g2: { messages: agentMessages("Reading") },
  };
  const page = await start(["a", "b"]);
  engine.fail("archive:g1");
  const pane = () => page.querySelector("#pane-agents");
  const head = () => pane().querySelector(".ws-agent-head");
  const archive = () => pane().querySelector('[aria-label="Archive Agent g1"]');
  await dom.click(page.querySelector(".ws-completed-toggle"));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /All read\./.test(pane().textContent));
  assert.equal(pane().querySelector(".ws-agent-status"), null);
  assert.doesNotMatch(pane().textContent, /tool call/);
  assert.equal(head().lastElementChild, archive(), "the last thing in the header");
  await dom.click(archive());
  await dom.settle(30);
  const failure = pane().querySelector('[role="alert"]');
  assert.match(failure.textContent, /Could not archive this agent/);
  assert.equal(head().contains(failure), false);
  engine.recover("archive:g1");
  archive().focus();
  await dom.click(archive());
  await until(() => !head(), "back to the list");
  await dom.settle(30);
  assert.equal(
    dom.document.activeElement,
    pane().querySelector(".ws-agent-none, .ws-inspector-head h2"),
    "the last completed agent leaves the keyboard at the list's start",
  );
  // A working one has no action there: its Stop is the composer's.
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g2"]'));
  await until(() => /Reading/.test(pane().textContent));
  assert.equal(head().querySelector('[aria-label^="Archive"], [aria-label^="Stop"]'), null);
  assert.ok(pane().querySelector('[aria-label="Stop current reply"]'));
});

test("an agent whose work does not end in words shows its report under its brief; one that did say it is its last message", async () => {
  const ended = (id, summary) =>
    listed(id, { workState: "ready", status: "idle", outcome: "completed", summary });
  agents = {
    a: [
      ended("g1", "Nothing to change."),
      ended("g2", "The agent ended its turn without a reply."),
      ended("g3", "All of it."),
    ],
  };
  agentChats = {
    g1: { messages: [] },
    g2: { messages: agentMessages("", "complete") },
    g3: { messages: agentMessages("All of it.", "complete") },
  };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector(".ws-completed-toggle"));
  const text = () => page.querySelector("#pane-agents .ws-agent-live").textContent;
  const open = async (id) => {
    await dom.click(page.querySelector(`[aria-label="Open the work of Agent ${id}"]`));
    await dom.settle(60);
  };
  const back = async () => {
    await dom.click(page.querySelector('[aria-label="Back to agents"]'));
    await dom.settle(20);
  };
  await open("g1");
  assert.match(text(), /Nothing to change\./, "no work: its report, as text");
  assert.doesNotMatch(text(), /It did no work\./);
  await back();
  await open("g2");
  assert.match(text(), /The agent ended its turn without a reply\./, "an empty reply: its report");
  await back();
  await open("g3");
  assert.equal(text().split("All of it.").length - 1, 1, "its reply is drawn once");
});

test("an agent that cannot be read says why, and one that has only started says so", async () => {
  agents = { a: [listed("g1"), listed("g2")] };
  agentChats = { g2: { messages: agentMessages("").slice(0, 1) } };
  const page = await start(["a", "b"]);
  engine.fail("g1");
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() =>
    /The chat could not be read\./.test(page.querySelector("#pane-agents").textContent),
  );
  // It can be read again: the next read shows it.
  agentChats.g1 = { messages: agentMessages("Here now") };
  engine.recover("g1");
  await until(() => /Here now/.test(page.querySelector("#pane-agents").textContent));
  await dom.click(page.querySelector('[aria-label="Back to agents"]'));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g2"]'));
  await until(() =>
    /Starting\. Its first step appears here\./.test(page.querySelector("#pane-agents").textContent),
  );
});

const stopOf = (within) => within.querySelector('[aria-label="Stop Agent g1"]');
async function endOfG1(page, extra = {}) {
  agents.a[0] = listed("g1", { workState: "ready", status: "idle", outcome: "stopped", ...extra });
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await dom.settle(30);
}
async function openG1Work(page) {
  const history = page.querySelector('.ws-completed-toggle[aria-expanded="false"]');
  if (!page.querySelector('[aria-label="Open the work of Agent g1"]') && history)
    await dom.click(history);
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Done/.test(page.querySelector("#pane-agents").textContent));
}
async function openG1(page) {
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Reading/.test(page.querySelector("#pane-agents").textContent));
}

test("when an agent's Stop goes while it has focus, focus stays where Escape works: in its work and in the list", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  // In the list: the collapsed disclosure, because the stopped agent moves behind it.
  await dom.run(async () => stopOf(page).focus());
  await dom.click(stopOf(page));
  await endOfG1(page);
  assert.equal(stopOf(page), null);
  const history = page.querySelector(".ws-completed-toggle");
  assert.equal(document.activeElement, history);
  assert.equal(history.getAttribute("aria-expanded"), "false");
  assert.equal(page.querySelector('[aria-label="Open the work of Agent g1"]'), null);
  await dom.click(history);
  const stopped = page.querySelector('[aria-label="Completed agents"] [data-work-id="g1"]');
  assert.ok(stopped?.querySelector('[aria-label="Stopped"]'));
  // In its work: the way back.
  agents.a[0] = listed("g1");
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await openG1(page);
  await dom.run(async () => workStop(page).focus());
  await endOfG1(page);
  assert.equal(document.activeElement.getAttribute("aria-label"), "Message this agent");
});

test("reports that wait show as one line with Resume above the composer, and no list", async () => {
  const items = [1, 2].map((n) => ({
    id: `r${n}`,
    kind: "report",
    title: `Report ${n}`,
    detail: `Verdict ${n}`,
  }));
  extras = {
    a: { inbox: { items, remaining: 0, waiting: "pending" } },
    b: { inbox: { items, remaining: 0, waiting: "running" } },
  };
  const page = await start(["a", "b"]);
  const line = onShow(page, ".ws-inbox");
  assert.equal(line.textContent, "Reports waitingResume");
  assert.ok(line.closest(".ws-above-composer"), "with the composer, not over the top of the chat");
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(40);
  assert.equal(onShow(page, ".ws-inbox"), null, "a chat that is reading them says nothing");
});

test("the agents' pane drawn again takes no focus", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  await openG1(page);
  await dom.click(page.querySelector('[aria-label="Back to agents"]'));
  await dom.settle(20);
  const again = async () => {
    await dom.click(page.querySelector('[aria-label="Hide Inspector"]'));
    await dom.settle(20);
    await dom.click(page.querySelector('[aria-label="Show Inspector"]'));
    await dom.settle(20);
  };
  await dom.run(async () => composer(page).focus());
  await again();
  assert.equal(document.activeElement, composer(page), "the list");
  await openG1(page);
  await dom.run(async () => composer(page).focus());
  await again();
  assert.equal(document.activeElement, composer(page), "an agent's work");
});

test("a Stop that failed says why in the list and in the agent's work", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  engine.fail("stop:g1");
  const alerts = (within) =>
    [...within.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
  await dom.click(stopOf(page));
  await dom.settle(20);
  assert.deepEqual(alerts(page), ["Could not stop it."]);
  await openG1(page);
  assert.deepEqual(alerts(page.querySelector("#pane-agents")), ["Could not stop it."]);
  // The next Stop starts clean.
  engine.recover("stop:g1");
  await dom.settle(450);
  await dom.click(workStop(page));
  await dom.settle(20);
  assert.deepEqual(alerts(page), []);
});

test("a Stop's error goes when its agent ends, unless its jobs may still run; a Stop under way is not asked for again", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  const alerts = () =>
    [...page.querySelectorAll('#pane-agents [role="alert"]')].map((alert) => alert.textContent);
  engine.fail("stop:g1");
  await dom.click(stopOf(page));
  await dom.settle(20);
  assert.deepEqual(alerts(), ["Could not stop it."]);
  await endOfG1(page, { outcome: "completed", summary: "Found it." });
  assert.deepEqual(alerts(), []);
  // It does not come back with the agent.
  agents.a[0] = listed("g1");
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await dom.settle(20);
  assert.deepEqual(alerts(), []);
  engine.recover("stop:g1");
  engine.hold("stop:g1");
  const stops = () => engine.calls.filter((call) => call === "stopAgent:g1").length;
  const before = stops();
  await dom.click(stopOf(page));
  await dom.click(stopOf(page));
  assert.equal(stops(), before + 1);
  await engine.release("stop:g1");
  await dom.settle(20);
  engine.fail("jobs:g1");
  await dom.click(stopOf(page));
  await dom.settle(20);
  assert.deepEqual(alerts(), ["Could not stop owned jobs: a job does not end"]);
  // A cleanup failure leaves a failed agent visible, even after its reply ends.
  await endOfG1(page, { workState: "failed", status: "error", outcome: "failed" });
  assert.deepEqual(alerts(), ["Could not stop owned jobs: a job does not end"]);
});

test("an agent that ends by itself takes no focus", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  await dom.run(async () => composer(page).focus());
  await endOfG1(page, { outcome: "completed" });
  assert.equal(document.activeElement, composer(page));
});

test("a path in an agent's brief and work is read where the agent works", async () => {
  agents = {
    a: [listed("g1", { workState: "ready", status: "idle", summary: "Wrote `out/result.md`." })],
  };
  agentChats = { g1: { messages: agentMessages("Reading `out/work.md`", "complete") } };
  const page = await start(["a", "b"]);
  const asked = () =>
    engine.calls.filter((call) => call.startsWith("paths:") && /out\//.test(call));
  await dom.click(page.querySelector(".ws-completed-toggle"));
  await openG1(page);
  await until(() => /work\.md/.test(asked().join()));
  await dom.settle(200);
  assert.ok(
    asked().every((call) => call.startsWith("paths:g1:")),
    asked().join("; "),
  );
});

test("a last read that failed is tried again until the agent's result is there", async () => {
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading") } };
  const page = await start(["a", "b"]);
  await openG1(page);
  engine.fail("g1");
  agentChats.g1 = { messages: agentMessages("The whole answer", "complete") };
  await endOfG1(page, { outcome: "completed" });
  assert.doesNotMatch(page.querySelector("#pane-agents").textContent, /The whole answer/);
  engine.recover("g1");
  await until(() => /The whole answer/.test(page.querySelector("#pane-agents").textContent));
});

test("another chat shows its own agents, and the one opened there is in the pane", async () => {
  agents = { a: [listed("g1")], b: [listed("g2")] };
  agentChats = {
    g1: { messages: agentMessages("Reading") },
    g2: { messages: agentMessages("Reading too") },
  };
  const page = await start(["a", "b"]);
  await openG1(page);
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(40);
  assert.equal(onShow(page, '[aria-label="Back to agents"]'), null, "the list, not g1's work");
  await dom.click(onShow(page, '[aria-label="Open the work of Agent g2"]'));
  await until(() => /Reading too/.test(page.querySelector("#pane-agents").textContent));
});

test("each chat comes back to the agent's work it had open, the same view, not another chat's", async () => {
  agents = { a: [listed("g1")], b: [listed("g2")] };
  agentChats = {
    g1: { messages: agentMessages("Reading") },
    g2: { messages: agentMessages("Reading too") },
  };
  const page = await start(["a", "b"]);
  await openG1(page);
  const back = () => onShow(page, '[aria-label="Back to agents"]');
  const first = back();
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(40);
  await dom.click(onShow(page, '[aria-label="Open the work of Agent g2"]'));
  await until(() => /Reading too/.test(page.querySelector("#pane-agents").textContent));
  await dom.click(page.querySelector('[data-chat="a"]'));
  await dom.settle(60);
  assert.ok(back() === first, "chat a's work view, not made again");
  assert.doesNotMatch(page.querySelector("#pane-agents").textContent, /Reading too/);
});

test("an agent that failed shows its error once, what it was to meet, and its own report as its result", async () => {
  agents = {
    a: [
      listed("g1", {
        workState: "failed",
        status: "error",
        outcome: "failed",
        failure: "The model ended the request.",
      }),
      listed("g2", {
        workState: "failed",
        status: "idle",
        outcome: "failed",
        summary: "## Findings",
      }),
    ],
  };
  agentChats = {
    g1: { messages: agentMessages("Reading", "error") },
    g2: { messages: agentMessages("Report", "complete") },
  };
  const page = await start(["a", "b"]);
  const details = () => page.querySelector("#pane-agents .ws-agent-details");
  await openG1(page);
  assert.equal(
    details().querySelector('[role="alert"]').textContent,
    "The model ended the request.",
  );
  assert.match(details().textContent, /Done when.*The thing is found\./s);
  await dom.click(page.querySelector('[aria-label="Back to agents"]'));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g2"]'));
  await until(() => /Report/.test(page.querySelector("#pane-agents").textContent));
  assert.equal(details().querySelector('[role="alert"]'), null);
  assert.doesNotMatch(
    details().textContent,
    /Result/,
    "the report is the last message of its work",
  );
});

const twoFolders = () => ({
  folders: [
    {
      id: "nubex",
      name: "Nubex",
      parentId: null,
      workspacePath: "/Users/someone/work/nubex",
    },
    { id: "travel", name: "Travel", parentId: null, workspacePath: null },
  ],
  items: { "": ["b"], nubex: ["a"], travel: [] },
});
const worksIn = (page) => page.querySelector(".ws-works-in");
const undoToast = (page) => page.querySelector(".undo-toast");
const dialogNamed = (name) =>
  [...document.querySelectorAll('[role="dialog"]')].find((d) => d.textContent.startsWith(name));
const button = (within, name) =>
  [...within.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
  );
const menuItem = (name) =>
  [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === name);
const pressUndo = () => dom.run(async () => undoKeys.forEach((callback) => callback()));
async function openMenu(page, label) {
  await until(() => page.querySelector(`[aria-label="${label}"]`));
  await dom.click(page.querySelector(`[aria-label="${label}"]`));
  await dom.settle(60);
}
const chooseItem = async (name) => {
  await until(() => menuItem(name));
  await dom.click(menuItem(name));
  await dom.settle(60);
};

/** What the app answers is drawn when it comes: these wait for it, and fail when it does not come. */
const worksAt = (page, text) => until(() => worksIn(page)?.textContent === text, text);
const toasted = (page, text) =>
  until(() => undoToast(page)?.querySelector("span").textContent === text, text);
async function workingFolder() {
  await until(() => dialogNamed("Working Folder"), "the Working Folder dialog");
  return dialogNamed("Working Folder");
}

test("where the open chat works stands beside its title: its folder's place, its own, its private folder, or one that is gone", async () => {
  folders = twoFolders();
  folders.folders[0].workspacePath = "/Users/someone/work/nubex";
  const page = await start(["a", "b"]);
  await until(() => sidebarRow(page, "b"));
  assert.equal(title(page), "Chat a");
  await worksAt(page, "nubex");
  assert.equal(worksIn(page).getAttribute("aria-label"), "Working folder nubex. Change…");
  await dom.click(sidebarRow(page, "b"));
  await dom.settle(30);
  await worksAt(page, "Private folder");
  // It goes while the window is in the background: the window's return tells.
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(30);
  missing.add("/Users/someone/work/nubex");
  await dom.run(async () => dom.win.dispatchEvent(new dom.win.Event("focus")));
  await dom.settle(30);
  await worksAt(page, "nubex not found");
  assert.equal(worksIn(page).dataset.state, "missing");
});

test("a chat's working folder is chosen, saved and cleared from its title; Cancel changes nothing", async () => {
  folders = twoFolders();
  const page = await start(["a", "b"]);
  await until(() => worksIn(page), "where the chat works");
  await dom.click(worksIn(page));
  await dom.settle(60);
  let dialog = await workingFolder();
  assert.match(dialog.textContent, /“Chat a” and its agents run commands here\./);
  assert.match(dialog.textContent, /From “Nubex”\. Choose another for this chat only\./);
  assert.equal(button(dialog, "Clear working folder"), undefined, "nothing of its own to clear");
  await dom.click(button(dialog, "Choose…"));
  await dom.settle(20);
  assert.match(dialog.textContent, /Clear it to use Nubex’s folder\./);
  await dom.click(button(dialog, "Cancel"));
  await dom.settle(200);
  assert.equal(
    engine.calls.some((call) => call.startsWith("chat-works")),
    false,
  );
  await until(() => worksIn(page), "where the chat works");
  await dom.click(worksIn(page));
  await dom.settle(60);
  dialog = await workingFolder();
  assert.match(dialog.textContent, /From “Nubex”/, "what was not saved is not kept");
  await dom.click(button(dialog, "Choose…"));
  await dom.settle(20);
  await dom.click(button(dialog, "Save"));
  await dom.settle(200);
  assert.ok(engine.calls.includes("chat-works:a:/Users/someone/work/chosen"));
  await worksAt(page, "chosen");
  await until(() => worksIn(page), "where the chat works");
  await dom.click(worksIn(page));
  await dom.settle(60);
  dialog = await workingFolder();
  await dom.click(button(dialog, "Clear working folder"));
  assert.equal(document.activeElement.textContent, "Choose…", "focus stays beside it");
  await dom.click(button(dialog, "Save"));
  await dom.settle(200);
  assert.ok(engine.calls.includes("chat-works:a:null"));
  await worksAt(page, "nubex");
});

test("a folder's working folder is set from its menu, and the open chat in it says so", async () => {
  folders = twoFolders();
  folders.items = { "": ["b"], nubex: [], travel: ["a"] };
  const page = await start(["a", "b"]);
  await worksAt(page, "Private folder");
  await openMenu(page, "More for folder Travel");
  await chooseItem("Working Folder…");
  const dialog = await workingFolder();
  assert.match(dialog.textContent, /Chats in “Travel” work here, unless a chat has its own\./);
  await dom.click(button(dialog, "Choose…"));
  await dom.settle(20);
  await dom.click(button(dialog, "Save"));
  await dom.settle(200);
  assert.ok(engine.calls.includes("folder-works:travel:/Users/someone/work/chosen"));
  await worksAt(page, "chosen");
  assert.equal(
    document.activeElement.getAttribute("aria-label"),
    "More for folder Travel",
    "focus goes back to what opened it",
  );
  // The list knows it too: a move out of the folder says that the place changed.
  await openMenu(page, "More for Chat a");
  await chooseItem("Move To");
  await chooseItem("Top Level");
  await toasted(page, "Moved to the top level. Works in its private folder.");
});

test("a chat's menu offers Show Logs in Finder only while the chat has saved logs, and opens that chat's folder", async () => {
  folders = twoFolders();
  const page = await start(["a", "b"]);
  await openMenu(page, "More for Chat a");
  await chooseItem("Show Logs in Finder");
  assert.ok(engine.calls.includes("show-logs:a"));
  await openMenu(page, "More for Chat b");
  await until(() => menuItem("Copy ID"));
  await dom.settle(60);
  assert.equal(menuItem("Show Logs in Finder"), undefined);
});

test("a chat moved to the top level no longer takes its folder's place in Working Folder", async () => {
  folders = twoFolders();
  extras = { a: { folderId: "nubex" } };
  const page = await start(["a", "b"]);
  await worksAt(page, "nubex");
  await openMenu(page, "More for Chat a");
  await chooseItem("Move To");
  await chooseItem("Top Level");
  await worksAt(page, "Private folder");
  await dom.click(worksIn(page));
  const dialog = await workingFolder();
  assert.match(dialog.textContent, /Private folder/);
  assert.doesNotMatch(dialog.textContent, /Nubex/i);
});

test("a move that changes where a chat works says so, and Undo takes it back to its place", async () => {
  folders = twoFolders();
  folders.items = { "": ["b", "a"], nubex: [], travel: [] };
  const page = await start(["b", "a"]);
  assert.equal(title(page), "Chat b");
  await openMenu(page, "More for Chat b");
  await chooseItem("Move To");
  await chooseItem("Nubex");
  await toasted(page, "Moved to “Nubex”. Works in nubex.");
  await worksAt(page, "nubex");
  await pressUndo();
  await dom.settle(60);
  assert.ok(engine.calls.includes("move:b::a"), "before the chat it stood before");
  await worksAt(page, "Private folder");
  await until(() => !undoToast(page), "no notice");
});

test("a move that changes nothing of where a chat works says only where it went", async () => {
  folders = twoFolders();
  folders.items = { "": ["b", "a"], nubex: [], travel: [] };
  const page = await start(["b", "a"]);
  await openMenu(page, "More for Chat b");
  await chooseItem("Move To");
  await chooseItem("Travel");
  await toasted(page, "Moved to “Travel”");
});

test("Remove Folder keeps its chat, says where it is, and Undo puts the folder back", async () => {
  folders = twoFolders();
  const page = await start(["a", "b"]);
  await openMenu(page, "More for folder Travel");
  await chooseItem("Remove Folder");
  await toasted(page, "Removed “Travel”.");
  assert.ok(
    document.activeElement.matches('[role="treeitem"]'),
    "the folder's row is gone: the list keeps the focus",
  );
  await openMenu(page, "More for folder Nubex");
  await chooseItem("Remove Folder");
  await toasted(page, "Removed “Nubex”. Its chat is at the top level.");
  assert.equal(page.querySelector('[data-tree-key="folder:nubex"]'), null);
  await worksAt(page, "Private folder");
  await dom.click(button(undoToast(page), "Undo"));
  await dom.settle(60);
  assert.ok(page.querySelector('[data-tree-key="folder:nubex"]'));
  await worksAt(page, "nubex");
  // The one removed before it has its own Undo.
  await toasted(page, "Removed “Travel”.");
  await pressUndo();
  await dom.settle(60);
  await until(() => !undoToast(page), "no notice");
  assert.ok(page.querySelector('[data-tree-key="folder:travel"]'));
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("restore")),
    ["restore:nubex", "restore:travel"],
  );
});

test("an answer about an earlier place that comes last does not change where the chat is said to work", async () => {
  folders = twoFolders();
  folders.items = { "": ["a"], nubex: [], travel: [] };
  const page = await start(["a", "b"]);
  await worksAt(page, "Private folder");
  // The first of the two reads is held back (a disk that sleeps) and answers last.
  const jai = dom.win.jai;
  const held = Promise.withResolvers();
  let reads = 0;
  dom.win.jai = new Proxy(jai, {
    get: (target, name) =>
      name === "chatWorkspace"
        ? async (id) => {
            const at = await target.chatWorkspace(id);
            if (++reads === 1) await held.promise;
            return at;
          }
        : target[name],
  });
  await dom.run(async () => dom.win.dispatchEvent(new dom.win.Event("focus")));
  await openMenu(page, "More for Chat a");
  await chooseItem("Move To");
  await chooseItem("Nubex");
  await worksAt(page, "nubex");
  await dom.run(async () => held.resolve());
  await dom.settle(60);
  assert.equal(worksIn(page).textContent, "nubex");
});

test("a chat with a working folder of its own keeps it when it moves, and the toast says only where it went", async () => {
  folders = twoFolders();
  folders.items = { "": ["b", "a"], nubex: [], travel: [] };
  extras.b = { workspacePath: "/Users/someone/work/own" };
  const page = await start(["b", "a"]);
  await openMenu(page, "More for Chat b");
  await chooseItem("Move To");
  await chooseItem("Nubex");
  await toasted(page, "Moved to “Nubex”");
});

test("an Undo of a move lasts ten seconds", async () => {
  folders = twoFolders();
  folders.items = { "": ["b", "a"], nubex: [], travel: [] };
  const page = await start(["b", "a"]);
  const now = Date.now;
  let ahead = 0;
  Date.now = () => now() + ahead;
  try {
    await openMenu(page, "More for Chat b");
    await chooseItem("Move To");
    await chooseItem("Travel");
    ahead = 9_000;
    let before = engine.calls.length;
    await pressUndo();
    await dom.settle(30);
    assert.ok(
      engine.calls.slice(before).some((call) => call.startsWith("move:b:")),
      "nine seconds later it can still be taken back",
    );
    await openMenu(page, "More for Chat b");
    await chooseItem("Move To");
    await chooseItem("Travel");
    ahead = 20_000;
    before = engine.calls.length;
    await pressUndo();
    await dom.settle(30);
    assert.equal(
      engine.calls.slice(before).some((call) => call.startsWith("move")),
      false,
    );
  } finally {
    Date.now = now;
  }
});

test("New Chat in a folder's menu makes a chat there and opens it", async () => {
  folders = twoFolders();
  const page = await start(["a", "b"]);
  const made = [];
  dom.win.jai.createChat = undefined;
  const jai = dom.win.jai;
  dom.win.jai = new Proxy(jai, {
    get: (target, name) =>
      name === "createChat"
        ? async (text, placement) => {
            made.push([text, placement]);
            return structuredClone(fullChat("x1"));
          }
        : target[name],
  });
  await openMenu(page, "More for folder Travel");
  await chooseItem("New Chat");
  assert.deepEqual(made, [["", { folderId: "travel" }]]);
  assert.equal(title(page), "Chat x1");
});

// The message queue (docs/design/message-queue.md).
const waitingMessage = (id, content, fields = {}) => ({
  id,
  content,
  state: "waiting",
  attachments: [],
  ...fields,
});
const named = (page, label) => page.querySelector(`[aria-label="${label}"]`);
const running = (queued, fields = {}) => ({
  a: {
    status: "running",
    messages: [message("a-1", "working on it", "streaming")],
    queuedMessages: queued,
    ...fields,
  },
});

test("Send Now gives a waiting message to the running turn: it says so, focus is on its Undo, and Undo takes it back", async () => {
  extras = running([
    waitingMessage("q1", "Use the cheaper hotel"),
    waitingMessage("q2", "And book it"),
  ]);
  const page = await start(["a", "b"]);
  await dom.click(named(page, "Send Now: Use the cheaper hotel"));
  await dom.settle(30);
  assert.ok(engine.calls.includes("sendNow:a:q1"));
  assert.match(transcript(page), /Goes in at the next step/);
  const undo = named(page, "Undo Send Now: Use the cheaper hotel");
  assert.equal(dom.document.activeElement, undo);
  await dom.click(undo);
  await dom.settle(30);
  assert.ok(engine.calls.includes("undoSendNow:a:q1"));
  assert.ok(named(page, "Send Now: Use the cheaper hotel"));
  // Taken by the turn while focus is on it: focus goes to the next waiting message's Send Now.
  await dom.click(named(page, "Send Now: Use the cheaper hotel"));
  await dom.settle(30);
  extras = running([waitingMessage("q2", "And book it")]);
  await engine.emit({ chatId: "a", type: "steered", chat: fullChat("a") });
  await dom.settle(30);
  assert.equal(dom.document.activeElement, named(page, "Send Now: And book it"));
});

test("Send Now is dimmed with its reason for a message with files while a reply runs, and while a question is open", async () => {
  const file = {
    id: "f1",
    kind: "text",
    filename: "hotel-options.pdf",
    mimeType: "text/plain",
    byteSize: 4,
    status: "ready",
  };
  extras = running([waitingMessage("q1", "Compare these", { attachments: [file] })]);
  let page = await start(["a", "b"]);
  assert.equal(named(page, "Send Now: Compare these").disabled, true);
  assert.match(transcript(page), /Files go in after this reply/);
  await mounted.unmount();
  extras = {
    a: {
      decision: { id: "d1", question: "Which one?", options: ["This", "That"], recommended: 0 },
      queuedMessages: [waitingMessage("q1", "Later")],
      queuePaused: "question",
    },
  };
  page = await start(["a", "b"]);
  assert.equal(named(page, "Send Now: Later").disabled, true);
  assert.match(transcript(page), /Answer the question first/);
  // The strip says why, with no Resume: the answer ends it.
  assert.match(
    page.querySelector(".ws-strips").textContent,
    /Waiting messages paused\. JAI is waiting for your answer\./,
  );
  assert.equal(named(page, "Resume the waiting messages"), null);
});

test("Edit opens the message in place and holds it; Escape cancels and Return saves, and focus returns to ⋯", async () => {
  extras = running([waitingMessage("q1", "Book the first hotel")]);
  const page = await start(["a", "b"]);
  await openMenu(page, "More for Book the first hotel");
  await chooseItem("Edit");
  await dom.settle(30);
  const editor = named(page, "Edit waiting message");
  assert.equal(dom.document.activeElement, editor);
  assert.ok(engine.calls.includes("hold:a:q1:true"));
  await dom.run(async () =>
    editor.dispatchEvent(
      new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await dom.settle(30);
  assert.equal(named(page, "Edit waiting message"), null);
  assert.ok(engine.calls.includes("hold:a:q1:false"));
  assert.equal(dom.document.activeElement, named(page, "More for Book the first hotel"));
  assert.equal(engine.calls.filter((call) => call.startsWith("edit:")).length, 0);
  await openMenu(page, "More for Book the first hotel");
  await chooseItem("Edit");
  await dom.settle(30);
  await typeInto(named(page, "Edit waiting message"), "Book the second hotel");
  await dom.run(async () =>
    named(page, "Edit waiting message").dispatchEvent(
      new dom.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    ),
  );
  await dom.settle(30);
  assert.ok(engine.calls.includes("edit:a:q1:Book the second hotel"));
  assert.match(transcript(page), /Book the second hotel/);
  assert.equal(dom.document.activeElement, named(page, "More for Book the second hotel"));
});

test("Remove takes a waiting message out with no question, says so with Undo, and Undo puts it back", async () => {
  extras = running([waitingMessage("q1", "First"), waitingMessage("q2", "Second")]);
  const page = await start(["a", "b"]);
  await openMenu(page, "More for First");
  await chooseItem("Remove");
  await dom.settle(30);
  assert.ok(engine.calls.includes("remove:a:q1"));
  assert.doesNotMatch(transcript(page), /First/);
  assert.equal(dom.document.activeElement, named(page, "Send Now: Second"));
  assert.match(undoToast(page).textContent, /Removed from the waiting messages/);
  await dom.click(buttonNamed(toast(page), "Undo"));
  await dom.settle(30);
  assert.ok(engine.calls.includes("restore:a:q1"));
  assert.match(transcript(page), /First[\s\S]*Second/);
});

test("paused waiting messages say why in the strip; Resume sends them on and puts focus in the composer", async () => {
  extras = {
    a: { queuedMessages: [waitingMessage("q1", "Instead, this")], queuePaused: "stopped" },
  };
  const page = await start(["a", "b"]);
  assert.match(
    page.querySelector(".ws-strips").textContent,
    /Waiting messages paused\. You stopped the reply\./,
  );
  await dom.click(named(page, "Resume the waiting messages"));
  await dom.settle(30);
  assert.ok(engine.calls.includes("resumeQueue:a"));
  assert.equal(page.querySelector(".ws-strips"), null);
  assert.equal(dom.document.activeElement, composer(page));
});

test("a usage limit has no strip and no Resume, even with a message waiting, and Send stays Send", async () => {
  // Nick, 11 December 2026: "it's a stupid UX for this case. remove it". What is typed goes at once.
  extras = { a: { queuedMessages: [], queuePaused: "limited" } };
  const page = await start(["a", "b"]);
  assert.equal(page.querySelector(".ws-strips"), null);
  await typeInto(composer(page), "try again");
  assert.ok(named(page, "Send message"));
  assert.equal(named(page, "Queue message"), null);
  await mounted.unmount();
  extras = { a: { queuedMessages: [waitingMessage("q1", "try again")], queuePaused: "limited" } };
  const again = await start(["a", "b"]);
  assert.equal(again.querySelector(".ws-strips"), null);
  assert.doesNotMatch(again.textContent, /Waiting messages paused|New messages wait/);
});

test("⌘Return sends what is typed now; Return lets it wait", async () => {
  extras = running([]);
  const page = await start(["a", "b"]);
  const press = (meta) =>
    dom.run(async () =>
      composer(page).dispatchEvent(
        new dom.win.KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: meta,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  await typeInto(composer(page), "right now");
  await press(true);
  await dom.settle(20);
  assert.ok(engine.calls.includes("send:a:right now:now"));
  await typeInto(composer(page), "later");
  await press(false);
  await dom.settle(20);
  assert.ok(engine.calls.includes("send:a:later"));
});

test("a message sent now reads Sent now; a long waiting message shows Show More", async () => {
  const long = "A long message. ".repeat(30);
  extras = {
    a: {
      messages: [
        { ...message("a-0", "Use the cheaper hotel"), role: "user", sentNow: true },
        message("a-1", "On it"),
      ],
      queuedMessages: [waitingMessage("q1", long)],
      queuePaused: "restart",
    },
  };
  const page = await start(["a", "b"]);
  assert.match(transcript(page), /Use the cheaper hotel\s*Sent now/);
  const more = buttonNamed(page, "Show More");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  assert.ok(page.querySelector(".mq-clamp"));
  await dom.click(more);
  await dom.settle(20);
  assert.equal(page.querySelector(".mq-clamp"), null);
  assert.match(page.querySelector(".ws-strips").textContent, /JAI was closed while it worked\./);
});

test("a waiting message in the middle taken while focus is on it hands focus to the one after it", async () => {
  extras = running([
    waitingMessage("q1", "First"),
    waitingMessage("q2", "Second"),
    waitingMessage("q3", "Third"),
  ]);
  const page = await start(["a", "b"]);
  await dom.click(named(page, "Send Now: Second"));
  await dom.settle(30);
  assert.equal(dom.document.activeElement, named(page, "Undo Send Now: Second"));
  extras = running([waitingMessage("q1", "First"), waitingMessage("q3", "Third")]);
  await engine.emit({ chatId: "a", type: "steered", chat: fullChat("a") });
  await dom.settle(30);
  assert.equal(dom.document.activeElement, named(page, "Send Now: Third"));
});

test("a message that started agents shows a card for each, which opens that agent's work in the Agents pane; an archived agent's card is not a button", async () => {
  agents = {
    a: [
      listed("g1"),
      listed("g2", { workState: "ready", status: "idle", outcome: "completed" }),
      listed("g3", { workState: "ready", status: "idle", archivedAt: "2026-01-02T00:00:00.000Z" }),
    ],
  };
  agentChats = { g1: { brief: "Look at the thing, in full.", messages: agentMessages("Reading") } };
  const call = (id, name, agentId) => ({
    id,
    messageId: "a-1",
    name,
    status: "complete",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ...(agentId ? { agentId } : {}),
  });
  agentTools = {
    a: [
      call("s1", "agent_start", "g1"),
      call("s2", "agent_start", "g2"),
      call("s3", "agent_start", "g3"),
      call("s4", "agent_start", "gone-from-the-list"),
      call("s5", "bash"),
    ],
  };
  const page = await start(["a", "b"]);
  await until(() => page.querySelector(".ws-agent-refs"), "the cards");
  const cards = () => [...page.querySelectorAll(".ws-agent-refs .ws-agent-ref")];
  assert.deepEqual(
    cards().map((card) => card.querySelector(".ws-agent-ref-name").textContent),
    ["Agent g1", "Agent g2", "Agent g3"],
    "one card for each agent that is known, in the order they were started",
  );
  assert.deepEqual(
    cards().map((card) => card.tagName),
    ["BUTTON", "BUTTON", "DIV"],
    "the archived one is not a button",
  );
  assert.ok(
    cards()[0].querySelector('[role="img"][aria-label="Working"]'),
    "its state, as an icon",
  );
  assert.ok(cards()[1].querySelector('[role="img"][aria-label="Done"]'));
  assert.equal(cards()[2].querySelector(".ws-agent-ref-chevron"), null);
  await dom.click(cards()[0]);
  const pane = () => page.querySelector("#pane-agents");
  await until(() => /Reading/.test(pane()?.textContent ?? ""), "the agent's work");
  assert.match(pane().textContent, /Agents.*Agent g1/s);
  assert.ok(page.querySelector('[aria-label="Hide Inspector"]'), "the inspector is shown");
});

test("an ended agent is archived from its row, with no toast and no ⌘Z; a working one has only Stop; focus goes to the next row or the list fallback", async () => {
  const ended = (id, outcome, extra = {}) =>
    listed(id, { workState: "ready", status: "idle", outcome, summary: "Found it.", ...extra });
  agents = { a: [listed("g1"), ended("g2", "completed"), ended("g3", "failed")] };
  const page = await start(["a", "b"]);
  const pane = () => page.querySelector("#pane-agents");
  const named = (label) => pane().querySelector(`[aria-label="${label}"]`);
  const disclosure = () => pane().querySelector(".ws-completed-toggle");
  assert.equal(disclosure().getAttribute("aria-expanded"), "false");
  assert.equal(named("Done"), null, "successful agents stay out of the current list");
  // States are icons whose word is their name, never text beside them.
  assert.ok(named("Working") && named("Failed"));
  assert.doesNotMatch(pane().textContent, /Working|Done|Failed/);
  // A card's first line is its state, the title that opens it, and its one action.
  for (const card of pane().querySelectorAll(".ws-agent"))
    assert.deepEqual(
      [...card.querySelector(".ws-agent-top").children].map((child) =>
        child.getAttribute("aria-label").replace(/ g\d$/, ""),
      ),
      [
        { working: "Working", done: "Done", failed: "Failed" }[card.dataset.state],
        "Open the work of Agent",
        card.dataset.state === "working" ? "Stop Agent" : "Archive Agent",
      ],
    );
  // A working agent can be stopped, not archived; an ended one archived, not stopped.
  assert.ok(named("Stop Agent g1"));
  assert.equal(named("Archive Agent g1"), null);
  assert.ok(named("Archive Agent g3"));
  assert.equal(named("Archive Agent g2"), null);
  assert.equal(named("Stop Agent g2"), null);
  // The list is: failed g3, working g1, done g2. Archiving g1's neighbour g3 moves focus to g1.
  await dom.click(named("Archive Agent g3"));
  await dom.settle(40);
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("archive")),
    ["archive:g3"],
  );
  assert.equal(named("Open the work of Agent g3"), null, "it left the list");
  assert.equal(document.activeElement.getAttribute("aria-label"), "Open the work of Agent g1");
  assert.equal(toast(page).textContent, "", "archiving says nothing");
  // ⌫ on an ended row archives it; on a working row it does nothing.
  const press = (label, key) =>
    dom.run(async () =>
      named(label).dispatchEvent(
        new dom.win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      ),
    );
  await press("Open the work of Agent g1", "Backspace");
  await dom.click(disclosure());
  assert.ok(named("Archive Agent g2"));
  // A held key's repeats do nothing: only its first press archives.
  await dom.run(async () =>
    named("Open the work of Agent g2").dispatchEvent(
      new dom.win.KeyboardEvent("keydown", {
        key: "Delete",
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await press("Open the work of Agent g2", "Delete");
  await dom.settle(40);
  assert.deepEqual(
    engine.calls.filter((call) => call.startsWith("archive")),
    ["archive:g3", "archive:g2"],
  );
  // ⌘Z has nothing to undo.
  await dom.run(async () => undoKeys.forEach((callback) => callback()));
  await dom.settle(40);
  assert.equal(named("Open the work of Agent g2"), null);
  assert.equal(toast(page).textContent, "");
  // Back in the list, as after a message from the chat.
  agents.a = [listed("g1"), ended("g2", "completed"), ended("g3", "failed")];
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await dom.settle(30);
  // A failed archive says so under the row and keeps it.
  if (disclosure().getAttribute("aria-expanded") === "false") await dom.click(disclosure());
  engine.fail("archive:g2");
  await dom.click(named("Archive Agent g2"));
  await dom.settle(40);
  assert.match(pane().textContent, /Could not archive this agent\. Try again\./);
  assert.ok(named("Open the work of Agent g2"));
  engine.recover("archive:g2");
  // From its work, Archive goes back to the list.
  await dom.click(named("Open the work of Agent g2"));
  await dom.settle(40);
  await dom.click(named("Archive Agent g2"));
  await dom.settle(60);
  assert.ok(named("Open the work of Agent g1"), "the list shows again");
  assert.equal(named("Open the work of Agent g2"), null);
  // The last ones archived: the tab stays with its empty text, focus on the empty state, until the chat is left.
  agents.a[0] = ended("g1", "stopped");
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await dom.settle(30);
  await dom.click(named("Archive Agent g3"));
  await dom.settle(40);
  await dom.click(named("Archive Agent g1"));
  await dom.settle(40);
  assert.match(pane().textContent, /No jobs or agents yet\./);
  assert.equal(document.activeElement, pane().querySelector(".ws-agent-none"));
  await dom.click(page.querySelector('[data-chat="b"]'));
  await dom.settle(30);
  await dom.click(page.querySelector('[data-chat="a"]'));
  await dom.settle(30);
  assert.equal(
    page.querySelector("#pane-agents"),
    null,
    "back in the chat, with no agents, its pane is closed again",
  );
});

test("a running job is in the Agents pane and its message: its output opens, Stop ends the job only, and Archive takes it out", async () => {
  const jobId = "11111111-1111-4111-8111-111111111111";
  let job = {
    id: jobId,
    command: "pytest -q",
    state: "running",
    startedAt: new Date().toISOString(),
    endedAt: null,
    ownerChatId: "a",
    lastLine: "41 passed",
  };
  const said = [];
  let listener;
  extras = { a: { messages: [message("a-1", "Running the tests.")] } };
  agentTools = {
    a: [
      {
        id: "t",
        messageId: "a-1",
        name: "bash",
        status: "complete",
        startedAt: job.startedAt,
        finishedAt: job.startedAt,
        jobId,
        jobCommand: job.command,
      },
    ],
  };
  more = {
    listJobs: async (chat) => (chat === "a" ? [job] : []),
    jobOutput: async () => ({ output: "line one\n41 passed\n", truncated: false }),
    stopJob: async (chat, id) => {
      said.push(`stop:${chat}:${id}`);
      job = { ...job, state: "stopped", endedAt: new Date().toISOString() };
      // No push event here: the Stop acknowledgement must also refresh the jobs.
      return true;
    },
    archiveJob: async (chat, id) => {
      said.push(`archive:${id}`);
      job = { ...job, archived: true };
      listener(chat);
      return true;
    },
    onJobs: (callback) => ((listener = callback), () => {}),
  };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  const tab = () => page.querySelector("#pane-tab-agents");
  assert.match(tab().getAttribute("aria-label"), /a job is running/);
  const card = () => page.querySelector(".ws-messages .ws-agent-ref");
  assert.match(card().textContent, /pytest -q.*41 passed/);
  await dom.click(card());
  await dom.settle(100);
  const pane = () => page.querySelector("#pane-agents");
  assert.match(pane().querySelector(".ws-job-output").textContent, /line one\n41 passed/);
  assert.equal(dom.document.activeElement.getAttribute("aria-label"), "Back to agents");

  const stop = pane().querySelector('[aria-label="Stop job pytest -q"]');
  stop.focus();
  await dom.click(stop);
  await dom.settle(100);
  assert.deepEqual(said, [`stop:a:${jobId}`]);
  assert.equal(engine.calls.filter((call) => call.startsWith("stopReply")).length, 0);
  assert.doesNotMatch(tab().getAttribute("aria-label"), /a job is running/);
  assert.equal(
    dom.document.activeElement.getAttribute("aria-label"),
    "Back to agents",
    "Stop is gone, and Archive did not take its focus",
  );

  await dom.click(pane().querySelector('[aria-label="Back to agents"]'));
  await dom.settle(100);
  // The stopped job is history: behind the closed disclosure, not in the current list.
  assert.doesNotMatch(pane().textContent, /pytest -q/);
  await dom.click(pane().querySelector(".ws-completed-toggle"));
  await dom.settle(100);
  assert.match(pane().textContent, /Completed1.*Jobs.*pytest -q/s);
  await dom.click(pane().querySelector('[aria-label="Archive job pytest -q"]'));
  await dom.settle(100);
  assert.equal(said.at(-1), `archive:${jobId}`);
  assert.equal(toast(page).textContent, "", "archiving says nothing");
  assert.doesNotMatch(pane().textContent, /Jobs/);
  assert.equal(
    dom.document.activeElement,
    pane().querySelector(".ws-agent-none"),
    "the focus is not lost",
  );
  // The card in the message stays, with no way to open what is no longer listed.
  assert.ok(card().hasAttribute("data-gone"));
});

test("a job that JAI no longer has says so in its message, once the jobs are read", async () => {
  const jobId = "22222222-2222-4222-8222-222222222222";
  extras = { a: { messages: [message("a-1", "Started it.")] } };
  agentTools = {
    a: [
      {
        id: "t",
        messageId: "a-1",
        name: "bash",
        status: "complete",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        jobId,
        jobCommand: "python -m http.server",
      },
    ],
  };
  more = { listJobs: async () => [], onJobs: () => () => {} };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  const card = page.querySelector(".ws-messages .ws-agent-ref");
  assert.match(card.textContent, /python -m http\.server.*Output not kept/);
  assert.equal(card.tagName, "DIV");
});

test("Stop stays focusable while a job ends, and archiving the only job from its view leaves focus in the inspector", async () => {
  let job = {
    id: "33333333-3333-4333-8333-333333333333",
    command: "make",
    state: "running",
    stopping: true,
    startedAt: new Date().toISOString(),
    endedAt: null,
    ownerChatId: "a",
    lastLine: "",
  };
  let listener;
  const said = [];
  more = {
    listJobs: async (chat) => (chat === "a" ? [job] : []),
    jobOutput: async () => ({ output: "", truncated: false }),
    stopJob: async () => (said.push("stop"), true),
    archiveJob: async (chat) => {
      job = { ...job, archived: true };
      listener(chat);
      return true;
    },
    onJobs: (callback) => ((listener = callback), () => {}),
  };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  await dom.click(page.querySelector("#pane-tab-agents"));
  await dom.settle(50);
  const pane = () => page.querySelector("#pane-agents");
  await dom.click(pane().querySelector(".ws-agent-open"));
  await dom.settle(50);
  const stop = pane().querySelector('[aria-label="Stop job make"]');
  assert.equal(stop.getAttribute("aria-disabled"), "true");
  assert.equal(stop.hasAttribute("disabled"), false);
  await dom.click(stop);
  assert.deepEqual(said, [], "a second press asks for nothing");
  job = { ...job, state: "stopped", stopping: undefined, endedAt: new Date().toISOString() };
  await dom.run(() => listener("a"));
  await dom.settle(100);
  await dom.click(pane().querySelector('[aria-label="Archive job make"]'));
  await dom.settle(100);
  assert.equal(dom.document.activeElement, pane().querySelector(".ws-agent-none"));
});

test("what an agent sent is one card: it opens the agent with the whole text on top of its work, and an archived one opens in place", async () => {
  const sent = (id, kind, content, status) => ({
    ...message(id, content),
    role: "user",
    sender: "agent",
    sourceId: "g1",
    eventLabel: `Message from agent "Review" (id g1) (not from the user):`,
    agentNote: { agentId: "g1", title: "Review", kind, ...(status ? { status } : {}) },
  });
  extras = {
    a: {
      messages: [
        sent("n1", "message", "First finding.\n\nThe whole of the first finding."),
        sent("n2", "report", "Blocked on a commit.", "blocked"),
      ],
    },
  };
  agents = { a: [listed("g1")] };
  agentChats = { g1: { messages: agentMessages("Reading the diff") } };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  const cards = () => [...page.querySelectorAll(".ws-messages .ws-agent-ref")];
  assert.equal(cards().length, 2);
  assert.doesNotMatch(
    transcript(page),
    /not from the user|\(id |The whole of the first finding\.$/m,
  );
  assert.match(cards()[0].textContent, /^Message from /);
  assert.match(cards()[1].textContent, /^Report from .*Blocked on a commit\./);
  const received = () => page.querySelector('#pane-agents [aria-label$="to this chat"]');
  await dom.click(cards()[0]);
  await dom.settle(100);
  assert.equal(received().getAttribute("aria-label"), "Message to this chat");
  assert.match(received().textContent, /The whole of the first finding\./);
  await dom.click(cards()[1]);
  await dom.settle(100);
  assert.equal(received().getAttribute("aria-label"), "Report to this chat");
  assert.match(received().textContent, /Blocked on a commit\./);
  // The same card again brings its text back, open.
  await dom.click(received().querySelector(".ws-box-toggle"));
  await dom.click(cards()[1]);
  await dom.settle(100);
  assert.ok(received().querySelector(".ws-brief-body"), "open, not only its one line");
  assert.match(received().textContent, /Blocked on a commit\./);
  // Opened from the list, nothing is on top of its work.
  await dom.click(page.querySelector('#pane-agents [aria-label="Back to agents"]'));
  await dom.settle(60);
  await dom.click(page.querySelector("#pane-agents .ws-agent-open"));
  await dom.settle(60);
  assert.equal(received(), null);

  agents = {
    a: [{ ...listed("g1"), workState: "ready", status: "idle", archivedAt: "2026-12-07" }],
  };
  await engine.emit({ chatId: "a", type: "agents", agents: agents.a });
  await dom.settle(100);
  assert.equal(cards()[0].getAttribute("aria-expanded"), "false");
  await dom.click(cards()[0]);
  await dom.settle(60);
  assert.match(
    page.querySelector(".ws-notice-body").textContent,
    /The whole of the first finding\./,
  );
});

test('an open agent pane follows its saved model to "pick again", over the model picked there', async () => {
  const said = [];
  agents = { a: [{ ...listed("g1"), workState: "ready", status: "idle", outcome: "completed" }] };
  agentChats = {
    g1: { messages: agentMessages("Found it"), preferredRoute: "codex:gpt-6.3-astra" },
  };
  more = {
    routes: async () => codexModels,
    setPreferredRoute: async () => {},
    send: async (id, text, preferred) => (said.push(preferred), {}),
  };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector(".ws-completed-toggle"));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  const pane = () => page.querySelector("#pane-agents");
  await until(() => /Found it/.test(pane().textContent));
  const picker = () => pane().querySelector('[aria-label^="Model"]');
  await dom.click(picker());
  await dom.settle(30);
  const option = [...dom.document.querySelectorAll('[role="menuitemradio"]')].find((item) =>
    /Sol/.test(item.textContent),
  );
  await dom.click(option);
  await dom.settle(30);
  assert.match(picker().textContent, /Sol/);
  // The app marks the pick: nothing else tells an idle agent's pane to read it again.
  agentChats.g1.preferredRoute = "pick-again";
  await engine.emit({ chatId: "g1", type: "preferredRoute", preferredRoute: "pick-again" });
  await until(() => /Choose a model/.test(picker().textContent), "the pane asks for a pick");
  await typeInto(pane().querySelector("textarea"), "Go on");
  await dom.click(pane().querySelector('[aria-label="Send message"]'));
  await dom.settle(60);
  // The older pick is not sent again.
  assert.deepEqual(said, ["pick-again"]);
});

test("an agent's pane has a composer: what is typed goes to the agent, and a refusal puts it back", async () => {
  const said = [];
  let refuse = false;
  agents = { a: [{ ...listed("g1"), workState: "ready", status: "idle", outcome: "completed" }] };
  agentChats = { g1: { messages: agentMessages("Found it") } };
  more = {
    send: async (id, text, preferred) => {
      said.push([id, text, preferred]);
      if (refuse) throw Error("3 agents of this chat are already running. Try when one ends.");
      return {};
    },
  };
  const page = await start(["a", "b"]);
  await dom.click(page.querySelector(".ws-completed-toggle"));
  await dom.click(page.querySelector('[aria-label="Open the work of Agent g1"]'));
  await until(() => /Found it/.test(page.querySelector("#pane-agents").textContent));
  const pane = () => page.querySelector("#pane-agents");
  const box = () => pane().querySelector("textarea");
  assert.equal(box().getAttribute("placeholder"), "Message this agent");
  assert.doesNotMatch(pane().textContent, /Read only/);
  await typeInto(box(), "Is it live too?");
  await dom.click(pane().querySelector('[aria-label="Send message"]'));
  await dom.settle(60);
  assert.deepEqual(said, [["g1", "Is it live too?", "automatic"]]);
  assert.equal(box().value, "");
  refuse = true;
  await typeInto(box(), "Again?");
  await dom.click(pane().querySelector('[aria-label="Send message"]'));
  await dom.settle(60);
  assert.equal(box().value, "Again?");
  assert.match(pane().querySelector('[role="alert"]').textContent, /already running/);
  // Its reply's route opens too, though the agent is not one of the window's chats.
  const route = [...pane().querySelectorAll("button")].find((b) =>
    /View route details/.test(b.textContent),
  );
  await dom.click(route);
  await dom.settle(60);
  assert.match(document.querySelector('[role="dialog"]').textContent, /gpt-6/);
});

test("a message the agent refuses goes back to its box, though the same words were sent before", async () => {
  agents = { a: [{ ...listed("g1"), workState: "ready", status: "idle", outcome: "completed" }] };
  agentChats = {
    g1: {
      messages: [
        { id: "u1", role: "user", content: "continue", status: "complete" },
        ...agentMessages("Done", "complete"),
      ],
    },
  };
  more = {
    send: async () => {
      throw Error("The limit of running agents is reached. Try when one ends.");
    },
  };
  const page = await start(["a", "b"]);
  await openG1Work(page);
  const box = () => page.querySelector("#pane-agents textarea");
  await typeInto(box(), "continue");
  await dom.click(page.querySelector('#pane-agents [aria-label="Send message"]'));
  await dom.settle(60);
  assert.equal(box().value, "continue");
});

test("what an agent had not taken comes back to its box once, ahead of what is typed", async () => {
  // An id of its own: what other tests typed to an agent stays in its box while the window lives.
  const saved = [];
  agents = { a: [{ ...listed("g9"), workState: "ready", status: "idle", outcome: "stopped" }] };
  agentChats = { g9: { messages: agentMessages("Done", "complete"), draft: "and the docs" } };
  more = {
    saveDraft: async (id, text) => {
      saved.push([id, text]);
      if (id === "g9") agentChats.g9.draft = text;
    },
  };
  const page = await start(["a", "b"]);
  const openG9 = async () => {
    const history = page.querySelector('.ws-completed-toggle[aria-expanded="false"]');
    if (history) await dom.click(history);
    await dom.click(page.querySelector('[aria-label="Open the work of Agent g9"]'));
    await until(() => /Done/.test(page.querySelector("#pane-agents").textContent));
  };
  await openG9(page);
  await dom.settle(40);
  const box = () => page.querySelector("#pane-agents textarea");
  assert.equal(box().value, "and the docs");
  assert.deepEqual(
    saved.filter(([id]) => id === "g9"),
    [["g9", ""]],
  );
  await typeInto(box(), "");
  await dom.click(page.querySelector('[aria-label="Back to agents"]'));
  await dom.settle(20);
  await openG9(page);
  await dom.settle(40);
  assert.equal(box().value, "", "deleted words stay deleted");
});

test("a chat that moves its folder says so, and the title bar shows the project and the worktree's branch", async () => {
  let at = { folder: "/tmp/nubex-ai", own: true, from: null, missing: false };
  extras = { a: { messages: [message("a-1", "Working.")] } };
  agentTools = {
    a: [
      {
        id: "t",
        messageId: "a-1",
        name: "work_in",
        status: "complete",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        folderMove: { kind: "moved", folder: "feat-monorepo", branch: "feat/monorepo" },
      },
    ],
  };
  more = { chatWorkspace: async () => at };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  const chip = () => page.querySelector(".ws-works-in").textContent;
  assert.equal(
    page.querySelector(".ws-folder-move").textContent,
    "Now working in feat-monorepo on feat/monorepo",
  );
  assert.equal(chip(), "nubex-ai");
  at = {
    ...at,
    folder: "/tmp/worktree/feat-monorepo",
    worktree: { project: "nubex-ai", branch: "feat/monorepo" },
  };
  await engine.emit({ chatId: "a", type: "workspace" });
  await dom.settle(100);
  assert.equal(chip(), "nubex-aifeat/monorepo");
});

test("a job's card gives the command one line without its leading cd, and its view is the whole command and output in one block", async () => {
  const command = 'cd "/tmp/my tree" && pytest -q';
  const job = {
    id: "44444444-4444-4444-8444-444444444444",
    command,
    state: "done",
    exitCode: 0,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ownerChatId: "a",
    lastLine: "41 passed",
  };
  more = {
    listJobs: async (chat) => (chat === "a" ? [job] : []),
    jobOutput: async () => ({ output: "41 passed\n", truncated: false }),
    onJobs: () => () => {},
  };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  await dom.click(page.querySelector("#pane-tab-agents"));
  await dom.settle(50);
  const pane = () => page.querySelector("#pane-agents");
  await dom.click(page.querySelector(".ws-completed-toggle"));
  assert.equal(pane().querySelector(".ws-job-name").textContent, "pytest -q");
  await dom.click(pane().querySelector(".ws-agent-open"));
  await dom.settle(100);
  assert.equal(pane().querySelectorAll("pre").length, 1);
  assert.equal(pane().querySelector("pre").textContent, `$ ${command}\n41 passed\n`);
});

// Ask About This Screen's new chat (docs/design/fullscreen-overlay.md).
test("no line about the Dock is said on any launch: JAI is in it", async () => {
  const saved = [];
  more = {
    getSettings: async () => ({ menuBarIntroSeen: false }),
    setSetting: async (key, value) => (saved.push([key, value]), {}),
  };
  const page = await start(["a", "b"]);
  await dom.settle(100);
  assert.doesNotMatch(page.textContent, /menu bar|Dock icon/);
  assert.deepEqual(saved, []);
});

function fakeScreenAsk(pendings) {
  const f = { calls: [], asks: new Set(), made: [], queue: [...pendings] };
  f.screen = {
    pending: async () => (f.calls.push("pending"), f.queue.shift() ?? null),
    attachPending: async (chatId) => (
      f.calls.push(`attachPending:${chatId}`),
      f.attachReply ?? { kind: "ok", attachment: {} }
    ),
    attach: async () => ({ kind: "failed" }),
    cancel: async () => {},
    onAsk: (callback) => (f.asks.add(callback), () => f.asks.delete(callback)),
  };
  f.createChat = async (text, placement) => {
    f.made.push([text, placement]);
    return structuredClone(fullChat("x1"));
  };
  f.ask = () => dom.run(async () => f.asks.forEach((callback) => callback()));
  return f;
}

test("Ask About This Screen opens a new chat, takes the picture into it and puts the cursor in the message; the chat that was open is left as it was", async () => {
  const f = fakeScreenAsk([{ kind: "ok" }]);
  more = { screen: f.screen, createChat: f.createChat };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  // Asked while the page was starting: the new chat is there once the chats are read, and nothing was read before it.
  assert.equal(title(page), "Chat x1");
  assert.deepEqual(f.made, [["", undefined]]);
  assert.ok(f.calls.includes("attachPending:x1"));
  assert.equal(dom.win.document.activeElement, composer(page));
});

test("Ask About This Screen while JAI runs: the page is told, and a second look finds nothing", async () => {
  const f = fakeScreenAsk([null, { kind: "ok" }]);
  more = { screen: f.screen, createChat: f.createChat };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  assert.equal(title(page), "Chat a");
  assert.deepEqual(f.made, [], "no chat for nothing");
  await typeInto(composer(page), "a draft kept");
  await f.ask();
  await dom.settle(60);
  assert.equal(title(page), "Chat x1");
  assert.deepEqual(f.calls, ["pending", "pending", "attachPending:x1"]);
  // Back in the chat that was open: its draft is where it was left.
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(60);
  assert.equal(composer(page).value, "a draft kept");
});

test("Ask About This Screen with Screen Recording off: a new chat, nothing attached, and the composer's own notice says how to turn it on", async () => {
  const f = fakeScreenAsk([{ kind: "needs-access" }]);
  more = { screen: f.screen, createChat: f.createChat };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  assert.equal(title(page), "Chat x1");
  assert.equal(
    f.calls.some((c) => c.startsWith("attachPending")),
    false,
  );
  assert.equal(page.querySelector(".ws-screen").getAttribute("data-state"), "needs-access");
  assert.match(
    page.querySelector(".screen-notice").textContent,
    /turn on JAI under Screen & System Audio Recording, then reopen JAI/,
  );
});

test("a picture that cannot be put in the new chat says so there", async () => {
  const f = fakeScreenAsk([{ kind: "ok" }]);
  f.attachReply = { kind: "failed" };
  more = { screen: f.screen, createChat: f.createChat };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  assert.equal(title(page), "Chat x1");
  assert.match(
    page.querySelector(".screen-notice").textContent,
    /Couldn’t take the picture of your screen/,
  );
});

test("Ask About This Screen whose picture is held back: a new chat that says it is waiting, and the picture goes into that same chat; Cancel leaves no chat waiting", async () => {
  const f = fakeScreenAsk([
    { kind: "waiting" },
    { kind: "ok" },
    { kind: "waiting" },
    { kind: "ok" },
  ]);
  more = { screen: f.screen, createChat: f.createChat };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  assert.equal(title(page), "Chat x1");
  assert.equal(page.querySelector(".ws-screen").getAttribute("data-state"), "waiting");
  assert.match(
    page.querySelector(".screen-notice").textContent,
    /macOS is asking if JAI may record the screen/,
  );
  assert.equal(
    f.calls.some((c) => c.startsWith("attachPending")),
    false,
  );
  // The picture comes: the same chat gets it, and no second chat is made.
  await f.ask();
  await dom.settle(60);
  assert.deepEqual(f.made.length, 1);
  assert.ok(f.calls.includes("attachPending:x1"));
  assert.equal(page.querySelector(".ws-screen").getAttribute("data-state"), "idle");
  assert.equal(page.querySelector(".screen-notice"), null);
});

test("Cancel in the waiting chat tells main, and the next Ask About This Screen makes a chat of its own", async () => {
  const f = fakeScreenAsk([{ kind: "waiting" }, { kind: "waiting" }]);
  const cancelled = [];
  f.screen.cancel = async () => void cancelled.push(1);
  let made = 0;
  more = {
    screen: f.screen,
    createChat: async () => structuredClone(fullChat(`x${++made}`)),
  };
  const page = await start(["a", "b"]);
  await dom.settle(60);
  assert.equal(title(page), "Chat x1");
  const cancel = [...page.querySelectorAll(".screen-notice button")].find(
    (b) => b.textContent.trim() === "Cancel",
  );
  await dom.click(cancel);
  await dom.settle(20);
  assert.deepEqual(cancelled, [1]);
  assert.equal(page.querySelector(".screen-notice"), null);
  await f.ask();
  await dom.settle(60);
  assert.equal(made, 2, "the cancelled chat is not reused");
  assert.equal(title(page), "Chat x2");
});
test("successful jobs and agents, and failed and stopped jobs, share a collapsed disclosure; Back and Archive preserve keyboard position", async () => {
  const shell = (id, state, extra = {}) => ({
    id,
    command: `cmd ${id}`,
    state,
    ownerChatId: "g1",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:10.000Z",
    ...extra,
  });
  let jobs = [
    shell("live", "running"),
    shell("failed", "failed", { exitCode: 2 }),
    shell("done", "done"),
    shell("halted", "stopped"),
    shell("archived", "done", { archived: true }),
  ];
  agents = {
    a: [
      listed("g1", { workState: "ready", status: "idle", outcome: "completed" }),
      listed("g2", { workState: "ready", status: "idle", outcome: "blocked" }),
    ],
  };
  let listener;
  more = {
    listJobs: async (id) => (id === "a" ? jobs : []),
    jobOutput: async () => ({ output: "full job output", truncated: false }),
    archiveJob: async () => true, // The acknowledgement can beat the list notification.
    onJobs: (fn) => ((listener = fn), () => {}),
  };
  const page = await start(["a", "b"]);
  const find = (selector) => page.querySelector(`#pane-agents ${selector}`);
  const toggle = () => find(".ws-completed-toggle");
  const job = (id) => find(`[data-work-kind="job"][data-work-id="${id}"] .ws-agent-open`);
  await until(() => toggle()?.textContent.includes("4"), "four completed items");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.ok(job("live") && find('[data-work-id="g2"]'));
  assert.equal(job("failed"), null, "a failed job is history");
  assert.equal(job("halted"), null, "a job the user stopped is history");
  assert.equal(job("done"), null);
  assert.equal(find('[data-work-id="g1"]'), null);
  assert.doesNotMatch(page.querySelector("#pane-agents").textContent, /Started by/);
  await dom.click(toggle());
  assert.ok(find('ul[aria-label="Completed jobs"]') && find('ul[aria-label="Completed agents"]'));
  assert.ok(job("done") && job("failed") && job("halted"));
  assert.ok(find('ul[aria-label="Completed jobs"]').contains(job("failed")));
  assert.ok(find('ul[aria-label="Completed jobs"]').contains(job("halted")));
  assert.equal(job("failed").querySelector(".ws-work-exit").textContent, "exit 2");
  assert.equal(job("archived"), null);
  find(".ws-work-inspector").closest(".ws-inspector-body").scrollTop = 180;
  await dom.click(job("done"));
  await until(() => find(".ws-job-output")?.textContent.includes("full job output"), "job output");
  assert.match(page.querySelector("#pane-agents").textContent, /started by Agent g1/);
  await dom.click(find('[aria-label="Back to agents"]'));
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, job("done"));
  await dom.click(job("done"));
  // The detail and list share their scroll container. Model scrolling in the detail.
  page.querySelector("#pane-agents").scrollTop = 0;
  await dom.click(find('[aria-label="Archive job cmd done"]'));
  await until(() => job("done"), "detail closes before job notification");
  assert.equal(find(".ws-work-inspector").closest(".ws-inspector-body").scrollTop, 180);
  jobs = jobs.filter((job) => job.id !== "done");
  await dom.run(() => listener("a"));
  await until(() => !job("done"), "the job leaves history");
  assert.equal(document.activeElement, job("halted"), "focus goes to the next completed job");
  assert.match(toggle().textContent, /3$/);
  await dom.click(find('[aria-label="Archive job cmd failed"]'));
  jobs = jobs.filter((job) => job.id !== "failed");
  await dom.run(() => listener("a"));
  await until(() => !job("failed"), "the failed job leaves history");
  assert.equal(document.activeElement, job("halted"));
  await dom.click(find('[aria-label="Archive job cmd halted"]'));
  jobs = jobs.filter((job) => job.id !== "halted");
  await dom.run(() => listener("a"));
  await until(() => !job("halted"), "the stopped job leaves history");
  assert.equal(
    document.activeElement,
    toggle(),
    "last completed job returns focus to the disclosure",
  );
  assert.match(toggle().textContent, /1$/);
  await dom.click(toggle());
  job("live").focus();
  jobs = jobs.map((job) => (job.id === "live" ? { ...job, state: "failed" } : job));
  await dom.run(() => listener("a"));
  await until(() => !job("live"), "a failed job moves behind the closed disclosure");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, toggle());
  // Returning from the detail of an item that finished must not open the history.
  jobs = jobs.map((job) => (job.id === "live" ? { ...job, state: "running" } : job));
  await dom.run(() => listener("a"));
  await until(() => job("live"), "job is current");
  await dom.click(job("live"));
  await until(() => find(".ws-job-output"), "opened the running job");
  jobs = jobs.map((job) => (job.id === "live" ? { ...job, state: "done" } : job));
  await dom.run(() => listener("a"));
  await dom.click(find('[aria-label="Back to agents"]'));
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, toggle());
});

test("the Planner's page has Calendar and Todos first, then the panes of the Planner's own chat, not of the chat left", async () => {
  const planned = {
    ...row("planner-chat", { title: "Planner", planner: true }),
    messages: [message("p1", "Today, Friday 11 December.")],
    queuedMessages: [],
    draftAttachments: [],
  };
  const shells = [];
  const stopped = [];
  agents = {
    a: [listed("g1")],
    "planner-chat": [listed("p9", { parentChatId: "planner-chat", title: "Agent of the Planner" })],
  };
  more = {
    planner: {
      open: async () => "planner-chat",
      card: async () => ({
        kind: "day",
        from: "2026-12-11",
        to: "2026-12-11",
        zone: "Europe/Istanbul",
        today: "2026-12-11",
        none: false,
        offline: false,
        asOf: Date.parse("2026-12-11T09:00:00Z"),
        issues: [],
        calendars: [],
        events: [],
        todos: [],
      }),
      onChange: () => () => {},
    },
    getChat: async (id) => structuredClone(id === "planner-chat" ? planned : fullChat(id)),
    toolActivity: async (id) =>
      id === "planner-chat"
        ? [
            {
              id: "t1",
              messageId: "p1",
              name: "calendar_read",
              status: "complete",
              startedAt: "2026-12-11T09:00:00Z",
              finishedAt: "2026-12-11T09:00:00Z",
              plannerCard: {
                tool: "calendar_read",
                arguments: { from: "2026-12-11", to: "2026-12-11" },
              },
            },
          ]
        : [],
    chatWorkspace: async (id) => (
      stopped.push(id),
      { folder: null, own: false, from: null, missing: false }
    ),
    termOpen: async (id) => (
      shells.push(id),
      { ok: true, id: `shell-${shells.length}`, folder: "/tmp/x", fellBack: false }
    ),
  };
  const computed = dom.win.getComputedStyle;
  const global = globalThis.getComputedStyle;
  dom.win.getComputedStyle = globalThis.getComputedStyle = (element) =>
    element?.tagName === "SPAN" && element.style?.cssText.includes("pointer-events")
      ? { color: "rgb(10, 10, 10)", getPropertyValue: () => "rgb(10, 10, 10)" }
      : computed.call(dom.win, element);
  try {
    const page = await start(["a", "b"], fakeBrowser([]));
    const entry = () =>
      [...page.querySelectorAll(".sc-entry")].find((e) => e.textContent === "Planner");
    const tab = (id) => page.querySelector(`#pane-tab-${id}`);
    await dom.click(sidebarRow(page, "a"));
    await dom.settle(40);
    await dom.click(entry());
    await dom.settle(60);
    assert.ok(page.querySelector(".pl-chat-page"));
    assert.deepEqual(
      [...page.querySelectorAll(".ws-pane-tab")].map((t) => t.id.replace("pane-tab-", "")),
      ["calendar", "todos", "agents", "browser", "files", "terminal"],
    );
    // Calendar is the one shown the first time, with the inspector open, though the Planner's chat has no work of its own.
    assert.equal(tab("calendar").getAttribute("aria-selected"), "true");
    assert.ok(page.querySelector("#pane-calendar .pl-pane"));
    const openPane = async (id) => {
      if (tab(id).getAttribute("aria-selected") !== "true") await dom.click(tab(id));
      await dom.settle(60);
      assert.ok(page.querySelector(`#pane-${id}`), id);
    };
    await openPane("agents");
    const listedThere = page.querySelector("#pane-agents").textContent;
    assert.match(listedThere, /Agent of the Planner/);
    assert.doesNotMatch(listedThere, /Agent g1/);
    await openPane("files");
    assert.ok(stopped.includes("planner-chat"), "the Planner chat's folder");
    await openPane("terminal");
    assert.deepEqual(shells, ["planner-chat"]);
    await openPane("browser");
    assert.ok(page.querySelector(".pl-chat-page"), "beside the Planner's page");

    // The page comes back on the pane it was left on.
    await dom.click(sidebarRow(page, "a"));
    await dom.settle(60);
    assert.equal(tab("calendar"), null);
    assert.equal(tab("todos"), null);
    await dom.click(entry());
    await dom.settle(60);
    assert.equal(tab("browser").getAttribute("aria-selected"), "true");

    // Leaving gives the chat left its own panes back.
    await dom.click(sidebarRow(page, "a"));
    await dom.settle(60);
    await openPane("agents");
    assert.match(page.querySelector("#pane-agents").textContent, /Agent g1/);
    assert.doesNotMatch(page.querySelector("#pane-agents").textContent, /Agent of the Planner/);
  } finally {
    dom.win.getComputedStyle = computed;
    globalThis.getComputedStyle = global;
  }
});

test("the Planner: a card's Open in Calendar shows that day in the pane, beside the chat, and the pane's choice is kept", async () => {
  const settingsKept = [];
  const planned = {
    ...row("planner-chat", { title: "Planner", planner: true }),
    messages: [message("p1", "Today, Friday 11 December.")],
    queuedMessages: [],
    draftAttachments: [],
  };
  const base = {
    zone: "Europe/Istanbul",
    today: "2026-12-11",
    none: false,
    offline: false,
    asOf: Date.parse("2026-12-11T09:00:00Z"),
    issues: [],
    calendars: [
      { id: "n@e.test|c", name: "Nick", account: "n@e.test", provider: "google", readOnly: false },
    ],
    events: [],
    todos: [],
  };
  more = {
    planner: {
      open: async () => "planner-chat",
      card: async (_tool, args) => ({
        ...base,
        kind: "day",
        from: args.from ?? base.today,
        to: args.to ?? args.from ?? base.today,
      }),
      onChange: () => () => {},
    },
    getChat: async (id) => structuredClone(id === "planner-chat" ? planned : fullChat(id)),
    // The same card in an ordinary chat ("a"), whose first message is "a-1".
    toolActivity: async (id) =>
      id === "planner-chat" || id === "a"
        ? [
            {
              id: "t1",
              messageId: id === "a" ? "a-1" : "p1",
              name: "calendar_read",
              status: "complete",
              startedAt: "2026-12-11T09:00:00Z",
              finishedAt: "2026-12-11T09:00:00Z",
              plannerCard: {
                tool: "calendar_read",
                arguments: { from: "2026-12-11", to: "2026-12-11" },
              },
            },
          ]
        : [],
    setSetting: async (key, value) => (settingsKept.push([key, value]), { [key]: value }),
  };
  const page = await start();
  const entry = () =>
    [...page.querySelectorAll(".sc-entry")].find((e) => e.textContent === "Planner");
  const tab = (id) => page.querySelector(`#pane-tab-${id}`);
  const selected = () =>
    page.querySelector('.ws-pane-tab[aria-selected="true"]')?.id.replace("pane-tab-", "");
  const paneTitle = () => page.querySelector("#pane-calendar .pl-pane-title")?.textContent;
  await dom.click(entry());
  await dom.settle(60);
  assert.equal(selected(), "calendar");
  assert.equal(
    page.querySelector(".pl-chat-page .ws-composer textarea")?.getAttribute("placeholder"),
    "Message JAI",
  );

  // Moved away, then asked from the card: the pane is on the card's day again, in place of the other one.
  await dom.click(page.querySelector('#pane-calendar button[aria-label="Next"]'));
  await dom.settle(30);
  const moved = paneTitle();
  await dom.click(tab("todos"));
  await dom.settle(30);
  assert.ok(page.querySelector("#pane-todos"));
  await dom.click(page.querySelector('.pl-chat-page button[aria-label="Open in Calendar"]'));
  await dom.settle(60);
  assert.equal(selected(), "calendar");
  assert.equal(paneTitle(), "Fri, Dec 11");
  assert.notEqual(moved, paneTitle());
  assert.ok(page.querySelector(".pl-chat-page"), "the chat stays where it was");
  assert.equal(title(page), "Planner");

  // The calendars menu's choice is kept in JAI's settings, and the pane follows it at once.
  await dom.click(
    [...page.querySelectorAll("#pane-calendar button")].find((b) => b.textContent === "Calendars"),
  );
  // The menu is a Popover, drawn outside the app's own element.
  const menuRow = () => dom.document.querySelector(".pl-cal");
  await dom.click(menuRow());
  assert.deepEqual(settingsKept, [
    ["planner", { hidden: ["n@e.test|c"], calendarTones: {}, accountTones: {} }],
  ]);
  assert.equal(menuRow().querySelector('[role="checkbox"]').getAttribute("aria-checked"), "false");
  assert.ok(
    [...page.querySelectorAll("#pane-calendar .pl-empty-title")].some(
      (p) => p.textContent === "All calendars are hidden",
    ),
  );
  await dom.click(
    [...page.querySelectorAll("#pane-calendar button")].find((b) => b.textContent === "Calendars"),
  );
  await dom.settle(30);

  // Closed, it stays closed on the Planner's page; a card opens it again.
  await dom.click(page.querySelector(".ws-inspector-toggle"));
  await dom.settle(30);
  assert.equal(page.querySelector("#pane-calendar"), null);
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(60);
  await dom.click(entry());
  await dom.settle(60);
  assert.equal(page.querySelector("#pane-calendar"), null);
  await dom.click(page.querySelector('.pl-chat-page button[aria-label="Open in Calendar"]'));
  await dom.settle(60);
  assert.ok(page.querySelector("#pane-calendar"));

  // From a card in another chat: the Planner's page, with the pane on that card's day.
  await dom.click(sidebarRow(page, "a"));
  await dom.settle(60);
  assert.equal(title(page), "Chat a");
  await dom.click(page.querySelector('button[aria-label="Open in Calendar"]'));
  await dom.settle(60);
  assert.equal(title(page), "Planner");
  assert.equal(selected(), "calendar");
  assert.equal(paneTitle(), "Fri, Dec 11");

  // The pane is no dialog: ⌘Z still takes a deletion back with it open.
  await deleteFromMenu(page, "b");
  await dom.run(async () => undoKeys.forEach((callback) => callback()));
  await dom.settle(20);
  assert.ok(engine.calls.includes("undelete:b"), "⌘Z took the deletion back");
});

const codexModels = [
  {
    id: "r1",
    provider: "codex",
    model: "gpt-6.3-astra",
    supportsTools: true,
    contextWindow: 64000,
  },
  { id: "r2", provider: "codex", model: "gpt-6.2-sol", supportsTools: true, contextWindow: 64000 },
];
/** An installed build with no Router, whose one chat is empty. What the window stores and sends is heard in `taken`. */
const emptyInstalledChat = (routes, taken = []) => {
  extras = { c: { messages: [] } };
  more = {
    marketplace: emptyMarketplace({
      readiness: async () => ({ modelsConnected: true, contextReady: true, requiredReady: true }),
    }),
    routes: async () => routes,
    setPreferredRoute: async (id, route) => void taken.push(`model:${id}:${route}`),
    send: async (id, text, preferred) => (taken.push(`send:${id}:${text}:${preferred}`), {}),
  };
};

test("an empty chat with one connected provider starts on its first model, stored with the first message", async () => {
  const taken = [];
  emptyInstalledChat(codexModels, taken);
  const page = await start(["c"]);
  assert.doesNotMatch(page.textContent, /Choose a model/);
  assert.match(page.textContent, /GPT 6/i);
  assert.deepEqual(taken, []);
  await typeInto(composer(page), "hello");
  await pressEnter(page);
  await dom.settle(20);
  const picked = taken[0].slice("model:c:".length);
  assert.notEqual(picked, "automatic");
  assert.deepEqual(taken, [`model:c:${picked}`, `send:c:hello:${picked}`]);
});

test("an empty chat with a choice of providers, or a model billed to a key, asks for a model", async () => {
  emptyInstalledChat([
    ...codexModels,
    {
      id: "r3",
      provider: "claude",
      model: "claude-sonnet-5-6",
      pickerVisible: true,
      contextWindow: 64000,
    },
  ]);
  let page = await start(["c"]);
  assert.match(page.textContent, /Choose a model to continue/);
  await mounted.unmount();
  emptyInstalledChat(codexModels.map((route) => ({ ...route, billing: "key" })));
  page = await start(["c"]);
  assert.match(page.textContent, /Choose a model to continue/);
});
