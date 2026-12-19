import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { desktopRoot, load } from "./fixtures/renderer-load.mjs";

// The Planner's page (PlannerHost.tsx): it opens the Planner's chat through the main process, reads it into the app's store, shows the chat
// view, and draws a completed calendar_read of the transcript as a live card.
// One bundle, so the page and the test share the app's store and its shell's context.
const { PlannerHost, shownPlannerChat, SessionShellContext, chatStore } = await load(
  "PlannerHost",
  "SessionShell",
  "chatStore",
);
await stopEsbuild();
after(() => dom.close());
const { settle } = dom;
const doc = dom.document;

const at = "2026-12-11T10:00:00.000Z";
const chat = {
  id: "planner-chat",
  title: "Planner",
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
  createdAt: at,
  updatedAt: at,
  lastUsedAt: at,
  outcome: null,
  resultSummary: null,
  decision: null,
  inbox: { items: [], remaining: 0, waiting: null },
  messages: [
    {
      id: "m1",
      role: "assistant",
      status: "complete",
      content: "Today, Friday 11 December.",
      createdAt: at,
      metrics: { plannerToday: "2026-12-11" },
    },
  ],
};
const shell = {
  routes: [],
  cooldowns: [],
  settings: undefined,
  error: "",
  stoppingReply: null,
  resumingInbox: null,
  answering: null,
  pendingIngests: {},
  validationErrors: {},
  activeRef: { current: "planner-chat" },
  acked: { current: new Set() },
  returnFocus: { current: null },
  setError() {},
  setAnswering() {},
  setChatValidationError() {},
  stopReply: async () => {},
  resumeInbox: async () => {},
  queue: {
    sendNow: async () => {},
    undoSendNow: async () => {},
    edit: async () => true,
    hold() {},
    remove: async () => {},
    resume: async () => {},
  },
  resumingQueue: null,
  openRouteDetails() {},
  openAttachmentPreview() {},
  pickAttachments: async () => {},
  removeAttachment: async () => {},
  addFiles: async () => {},
  openChat() {},
};

function install({ open }) {
  const calls = [];
  const never = () => new Promise(() => {});
  dom.win.jai = new Proxy(
    {
      planner: {
        open: async () => (calls.push("open"), open()),
        card: async (tool, args) => (
          calls.push(["card", tool, args]),
          {
            kind: "day",
            from: "2026-12-11",
            to: "2026-12-11",
            zone: "Europe/Istanbul",
            today: "2026-12-11",
            none: false,
            offline: false,
            asOf: Date.parse(at),
            issues: [],
            calendars: [],
            events: [],
            todos: [],
          }
        ),
        onChange: () => () => {},
      },
      getChat: async (id) => (calls.push(["getChat", id]), structuredClone(chat)),
      toolActivity: async () => [
        {
          id: "t1",
          messageId: "m1",
          name: "calendar_read",
          status: "complete",
          startedAt: at,
          finishedAt: at,
          plannerCard: {
            tool: "calendar_read",
            arguments: { from: "2026-12-11", to: "2026-12-11", timeZone: "Europe/Istanbul" },
          },
        },
      ],
      onChange: () => () => {},
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key === "symbol" || key === "then") return undefined;
        return async () => (typeof key === "string" && /^on[A-Z]/.test(key) ? () => {} : never());
      },
    },
  );
  return calls;
}

test("the page opens the Planner's chat, reads it into the store, and draws today's card from the store", async () => {
  const calls = install({ open: () => "planner-chat" });
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.map(String).join(" "));
  const view = await dom.mount(
    React.createElement(
      SessionShellContext.Provider,
      { value: shell },
      React.createElement(PlannerHost, {}),
    ),
  );
  await settle(60);
  console.error = original;
  assert.equal(calls[0], "open");
  assert.deepEqual(
    calls.find((c) => c[0] === "getChat"),
    ["getChat", "planner-chat"],
  );
  assert.ok(chatStore.getSummary("planner-chat"));
  assert.equal(shownPlannerChat(), "planner-chat");
  assert.ok(doc.querySelector(".pl-chat-page"));
  assert.equal(
    doc.querySelector(".pl-chat-page .ws-composer textarea")?.getAttribute("placeholder"),
    "Message JAI",
  );
  assert.ok(
    calls.some((c) => c[0] === "card" && c[1] === "calendar_read"),
    JSON.stringify(calls),
  );
  assert.equal(doc.querySelector(".sc-card-title")?.textContent, "Today");
  assert.deepEqual(
    errors.filter((e) => !/act\(/.test(e)),
    [],
  );
  // Coming back to the window reads the cards again.
  const before = calls.filter((c) => c[0] === "card").length;
  await dom.run(() => dom.win.dispatchEvent(new dom.win.Event("focus")));
  await settle(20);
  assert.ok(calls.filter((c) => c[0] === "card").length > before);
  assert.equal(calls.filter((c) => c === "open").length, 2);
  await view.unmount();
  assert.equal(shownPlannerChat(), null);
});

test("a build without the Planner says so, and an open that fails shows the reason", async () => {
  install({ open: () => Promise.reject(new Error("The database is locked.")) });
  let view = await dom.mount(
    React.createElement(
      SessionShellContext.Provider,
      { value: shell },
      React.createElement(PlannerHost, {}),
    ),
  );
  await settle(30);
  assert.match(doc.querySelector('[role="alert"]').textContent, /database is locked/);
  await view.unmount();
  dom.win.jai = {};
  view = await dom.mount(
    React.createElement(
      SessionShellContext.Provider,
      { value: shell },
      React.createElement(PlannerHost, {}),
    ),
  );
  await settle(10);
  assert.match(doc.querySelector('[role="alert"]').textContent, /isn’t available in this build/);
  await view.unmount();
});

test("the Planner's chat in the store is marked, so the sidebar's list, the fallback chat and the @ picker leave it out", () => {
  chatStore.addChat({ ...structuredClone(chat), id: "planner-2", planner: true });
  chatStore.addChat({ ...structuredClone(chat), id: "plain-1", title: "Plain" });
  assert.equal(chatStore.getSummary("planner-2").planner, true);
  assert.ok(!("planner" in chatStore.getSummary("plain-1")));
  // The rule JaiApp filters its sidebar list by (and useRefPicker its @ list).
  const listed = chatStore
    .getSummaries()
    .filter((s) => !s.scheduleId && !s.planner)
    .map((s) => s.id);
  assert.ok(listed.includes("plain-1") && !listed.includes("planner-2"));
  assert.notEqual(chatStore.fallbackChat(), "planner-2");
});

// Nick: the Planner's chat is laid out exactly like other chats, which are the chat view straight in its place.
const narrowed = ".sc-chat, .ws-agent-pane, .pl-chat-body";

test("the Planner's chat is laid out as any chat is, with any chat's placeholder", async () => {
  install({ open: () => "planner-chat" });
  const view = await dom.mount(
    React.createElement(
      SessionShellContext.Provider,
      { value: shell },
      React.createElement(PlannerHost),
    ),
  );
  await settle(60);
  const session = doc.querySelector(".pl-chat-page > section.ws-session");
  assert.ok(session);
  assert.equal(session.closest(narrowed), null);
  assert.equal(session.querySelector("textarea").getAttribute("placeholder"), "Message JAI");
  await view.unmount();
});

test("no style of the Planner's chat narrows or centres it", async () => {
  const css = await readFile(
    join(desktopRoot, "renderer", "src", "mac", "styles", "08b-planner-chat.css"),
    "utf8",
  );
  const rules = [...css.matchAll(/([^{}]*\.pl-chat[^{}]*)\{([^}]*)\}/g)];
  assert.ok(rules.length, "the page's rule");
  for (const [, selector, body] of rules)
    assert.doesNotMatch(body, /max-width|margin|padding|font-size/, selector.trim());
});
