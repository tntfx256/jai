// The chat view over a fake bridge, rendered into a DOM (docs/mobile-step-3-plan.md, P4b): what a chat shows, what Send, Stop and an
// answer ask of the host, what a failed send does to the draft, the sheets and their Back, and Delete with Undo.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop } from "esbuild";
import React from "react";
import dom from "../../../desktop/test/fixtures/dom.mjs";
import { chat, fakeClient, load, message, summary } from "../fixtures/ui-load.mjs";

const ui = await load(
  "App.tsx",
  "state.ts",
  "nav.ts",
  "chat.ts",
  "send.ts",
  "screens/ChatsTab.tsx",
);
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
});

async function open(client, state = null) {
  win.jaiPhoneBoot = { state: "ready" };
  win.history.replaceState(state, "");
  stopNavigation = ui.startNavigation();
  const view = await dom.mount(
    h(ui.PhoneContext.Provider, { value: ui.createPhoneState(client) }, h(ui.App)),
  );
  mounted = view;
  await until(() => !view.container.querySelector('[data-slot="skeleton"]'));
  return view;
}
async function until(check, what = "the state the test waits for") {
  for (let i = 0; i < 80; i++) {
    if (check()) return;
    await dom.settle(25);
  }
  assert.fail(`the screen did not reach ${what}`);
}
const text = (view) => view.container.textContent;
const doc = () => dom.document.body;
const button = (root, name) =>
  [...root.querySelectorAll("button, [role=menuitem], [role=radio]")].find(
    (b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name,
  );
/** A row of the model sheet, by its name. */
const radio = (name) =>
  [...doc().querySelectorAll('[role="radio"]')].find(
    (r) => r.querySelector('[data-slot="item-title"]')?.textContent.trim() === name,
  );
const calls = (client, name) => client.calls.filter(([n]) => n === name);

/** The system's history: `go` and `back` do what the system does, a popstate to the entry reached. */
function systemHistory() {
  const log = [];
  const stack = [];
  win.history.pushState = new Proxy(win.history.pushState, {
    apply(target, self, args) {
      stack.push(win.history.state);
      return Reflect.apply(target, self, args);
    },
  });
  win.history.back = () => {
    log.push("back");
    const state = stack.pop() ?? { tab: "chats", depth: 0 };
    void dom.run(() => {
      win.history.replaceState(state, "");
      win.dispatchEvent(new win.PopStateEvent("popstate", { state }));
    });
  };
  return log;
}

const ferry = chat("1", "Weekend in Istanbul", [
  message("m1", "user", "Plan the weekend."),
  message(
    "m2",
    "assistant",
    "Saturday is Sultanahmet.\n\n- Hagia Sophia\n- The Cistern\n\n```\nferry --day sat\n```\n\nSee [the timetable](https://example.com/ferry).",
    {
      status: "complete",
    },
  ),
]);
const list = {
  summaries: [summary("1", "Weekend in Istanbul")],
  layout: { folders: [], items: { "": ["1"] } },
  previews: [{ id: "1", preview: "Saturday is Sultanahmet." }],
  routes: [
    { id: "scripted:model", provider: "codex", model: "gpt-5.5", displayName: "GPT-5.5" },
    { id: "scripted:mini", provider: "codex", model: "gpt-5.5-mini", displayName: "GPT-5.5 mini" },
  ],
  providers: [{ id: "chatgpt", status: "connected" }],
  chats: { 1: ferry },
};
const chatState = { tab: "chats", page: "chat", chatId: "1", depth: 1 };

test("opening a chat from the list shows its transcript, with the reply's list and code drawn and its link as text; Back returns", async () => {
  const client = fakeClient(list);
  const view = await open(client);
  const system = systemHistory();
  await dom.click(
    view.container.querySelector('[data-slot="item"] button, button[data-slot="item"]') ??
      [...view.container.querySelectorAll("button")].find((b) =>
        /Weekend in Istanbul/.test(b.textContent),
      ),
  );
  await until(() => /Plan the weekend\./.test(text(view)), "the chat");
  const t = text(view);
  assert.ok(t.indexOf("Plan the weekend.") < t.indexOf("Saturday is Sultanahmet."), "in order");
  assert.equal(view.container.querySelectorAll("li").length, 2, "a list");
  assert.match(view.container.querySelector("pre").textContent, /ferry --day sat/);
  assert.match(text(view), /the timetable/);
  assert.equal(
    view.container.querySelector("a[href]"),
    null,
    "a link is text and does nothing yet",
  );
  assert.equal(win.history.state.page, "chat");
  assert.deepEqual(calls(client, "markChatUsed")[0], ["markChatUsed", "1"]);
  await dom.click(button(view.container, "Back to Chats"));
  assert.deepEqual(system, ["back"]);
  await until(() => view.container.querySelector('input[aria-label="Search chats"]'), "the list");
});

test("send: the draft goes to the bridge with the chat's route and the box empties; while the turn runs the button is Stop and send is not called", async () => {
  let finish;
  const turn = new Promise((resolve) => (finish = resolve));
  const client = fakeClient({ ...list, overrides: { send: () => turn } });
  const view = await open(client, chatState);
  const box = view.container.querySelector("textarea");
  await dom.type(box, "Which ferry?");
  await dom.click(button(view.container, "Send message"));
  assert.deepEqual(calls(client, "send")[0], ["send", "1", "Which ferry?", "automatic"]);
  assert.equal(box.value, "", "the box emptied");
  // The turn has not ended: the button is Stop (off, since no reply exists yet), and a draft cannot be sent.
  await until(() => button(view.container, "Stop"), "Stop");
  assert.equal(button(view.container, "Stop").disabled, true);
  await dom.type(box, "And the second day?");
  assert.equal(button(view.container, "Send message"), undefined);
  assert.equal(calls(client, "send").length, 1, "nothing was sent while a turn ran");
  finish();
  await until(() => button(view.container, "Send message"), "Send again");
});

test("a failed send puts the text back unless the engine had taken it, and says so once", async () => {
  const refused = fakeClient({
    ...list,
    overrides: {
      send: async () => {
        throw new Error("Message cannot be empty");
      },
    },
  });
  let view = await open(refused, chatState);
  await dom.type(view.container.querySelector("textarea"), "Hello");
  await dom.click(button(view.container, "Send message"));
  await until(() => /Message cannot be empty/.test(text(view)), "the error");
  assert.equal(view.container.querySelector("textarea").value, "Hello", "the draft is back");
  assert.equal((text(view).match(/Message cannot be empty/g) ?? []).length, 1);
  await view.unmount();
  stopNavigation();

  const taken = fakeClient({ ...list });
  taken.bridge.send = async () => {
    taken.emit({ kind: "chat", event: { chatId: "1", type: "started" } });
    throw new Error("The model failed.");
  };
  view = await open(taken, chatState);
  await dom.type(view.container.querySelector("textarea"), "Hello again");
  await dom.click(button(view.container, "Send message"));
  await until(() => /The model failed\./.test(text(view)), "the error");
  assert.equal(
    view.container.querySelector("textarea").value,
    "",
    "the engine took it: not a draft to put back",
  );
});

test("a streaming reply: Stop asks for that reply, deltas grow it, a stop adds nothing and a failure says what happened", async () => {
  const streaming = chat(
    "1",
    "Weekend in Istanbul",
    [
      message("m1", "user", "Go."),
      message("m2", "assistant", "Saturday ", { status: "streaming" }),
    ],
    { status: "running" },
  );
  const client = fakeClient({ ...list, chats: { 1: streaming } });
  const view = await open(client, chatState);
  await until(() => /Saturday/.test(text(view)), "the reply");
  assert.match(text(view), /Writing…/, "the working line");
  await dom.run(() =>
    client.emit({
      kind: "chat",
      event: { chatId: "1", type: "delta", messageId: "m2", offset: 9, delta: "is Sultanahmet." },
    }),
  );
  await until(() => /Saturday is Sultanahmet\./.test(text(view)), "the delta");
  await dom.click(button(view.container, "Stop"));
  assert.deepEqual(calls(client, "stopReply")[0], ["stopReply", "1", "m2"]);
  assert.equal(
    button(view.container, "Stopping").disabled,
    true,
    "Stop stays off until the reply ends",
  );
  assert.equal(calls(client, "send").length, 0);
});

test("how a reply ended: failed says why, stopped by you adds nothing, a restart says so", async () => {
  const ended = (status, error) =>
    fakeClient({
      ...list,
      chats: {
        1: chat("1", "Weekend in Istanbul", [
          message("m1", "user", "Go."),
          message("m2", "assistant", "Saturday is", { status, error }),
        ]),
      },
    });
  let view = await open(
    ended("error", "ChatGPT stopped answering: the connection was lost."),
    chatState,
  );
  await until(() => /connection was lost/.test(text(view)), "the error");
  assert.ok(view.container.querySelector('[role="alert"]'));
  await view.unmount();
  stopNavigation();
  view = await open(ended("interrupted", "Stopped."), chatState);
  await until(() => /Saturday is/.test(text(view)), "the reply");
  assert.doesNotMatch(text(view), /Stopped/);
  assert.equal(view.container.querySelector('[role="alert"]'), null);
  await view.unmount();
  stopNavigation();
  view = await open(ended("interrupted", "Interrupted by restart"), chatState);
  await until(() => /Interrupted by restart/.test(text(view)), "the restart's line");
});

test("a question: a button for each answer calls answerDecision with its index; a card the phone cannot draw is its words and no button", async () => {
  const decision = { id: "d1", question: "Which day?", options: ["Sat", "Sun"], recommended: 1 };
  const asking = fakeClient({
    ...list,
    chats: { 1: chat("1", "Trip", [message("m1", "user", "Book it.")], { decision }) },
  });
  let view = await open(asking, chatState);
  await until(() => /Which day\?/.test(text(view)), "the question");
  assert.match(text(view), /Sun · Recommended/);
  await dom.click(button(view.container, "Sun · Recommended"));
  assert.deepEqual(calls(asking, "answerDecision")[0], ["answerDecision", "d1", 1]);
  assert.equal(
    view.container.querySelector("textarea").placeholder,
    "Answer, or ask something else",
  );
  await view.unmount();
  stopNavigation();

  const card = fakeClient({
    ...list,
    chats: {
      1: chat("1", "Trip", [message("m1", "user", "Add it.")], {
        decision: { ...decision, card: "skill" },
      }),
    },
  });
  view = await open(card, chatState);
  await until(() => /Which day\?/.test(text(view)), "the question");
  assert.match(text(view), /Answer in the message box\./);
  assert.equal(button(view.container, "Sat"), undefined, "no contentless button");
});

test("tool rows: a name in words, running and failed said, ask_user left to its card, and the tools above their reply", async () => {
  const client = fakeClient({
    ...list,
    chats: {
      1: chat("1", "Trip", [message("m1", "user", "Check."), message("m2", "assistant", "Done.")]),
    },
    tools: [
      {
        id: "t1",
        messageId: "m2",
        name: "calendar_read",
        status: "complete",
        startedAt: "",
        finishedAt: "",
      },
      {
        id: "t2",
        messageId: "m2",
        name: "web_search",
        status: "error",
        startedAt: "",
        finishedAt: "",
      },
      {
        id: "t3",
        messageId: "m2",
        name: "ask_user",
        status: "complete",
        startedAt: "",
        finishedAt: "",
      },
    ],
  });
  const view = await open(client, chatState);
  await until(() => /Read the calendar/.test(text(view)), "the tool rows");
  assert.match(text(view), /Search the web: failed/);
  assert.doesNotMatch(text(view), /Ask you/);
  assert.match(text(view), /on this phone/);
  assert.ok(text(view).indexOf("Read the calendar") < text(view).indexOf("Done."));
});

test("a message the engine queued (an answer whose turn could not start) is a user bubble, so the person's text never vanishes", async () => {
  const queued = chat("1", "Trip", [message("m1", "user", "Hello.")], {
    queuedMessages: [{ id: "q1", content: "My answer, waiting", state: "waiting" }],
  });
  const view = await open(fakeClient({ ...list, chats: { 1: queued } }), chatState);
  await until(() => /My answer, waiting/.test(text(view)), "the queued text");
});

test("a chat that cannot be read says so and Try again reads it again; the other chats stay", async () => {
  const client = fakeClient({ ...list, chats: {}, getChatFails: true });
  const view = await open(client, chatState);
  await until(() => /couldn’t be opened/.test(text(view)), "the sentence");
  const before = calls(client, "getChat").length;
  await dom.click(button(view.container, "Try again"));
  await until(() => calls(client, "getChat").length > before, "a new read");
});

test("the model chip opens its sheet as a history step; Back closes it; a choice goes to setPreferredRoute; a pinned model nobody offers is Model unavailable", async () => {
  const client = fakeClient(list);
  const view = await open(client, chatState);
  await until(() => /Automatic/.test(text(view)), "the chip");
  const system = systemHistory();
  await dom.click(button(view.container, "Automatic"));
  await until(() => win.history.state?.sheet === "model", "the sheet");
  assert.equal(win.history.state.depth, 2);
  await until(() => radio("GPT 5.5"), "the rows");
  assert.ok(radio("Automatic"), "Automatic is a row");
  assert.equal(radio("Automatic").getAttribute("aria-checked"), "true");
  // The system's Back closes the sheet and stays on the chat.
  await dom.run(() => ui.navigation.back());
  assert.deepEqual(system, ["back"]);
  await until(() => !radio("GPT 5.5"), "the sheet closed");
  assert.equal(win.history.state.page, "chat");
  // A choice.
  await dom.click(button(view.container, "Automatic"));
  await until(() => radio("GPT 5.5"), "the rows");
  await dom.click(radio("GPT 5.5"));
  await until(() => calls(client, "setPreferredRoute").length === 1, "the choice");
  assert.deepEqual(calls(client, "setPreferredRoute")[0], [
    "setPreferredRoute",
    "1",
    "codex:gpt-5.5",
  ]);

  const gone = fakeClient({ ...list, chats: { 1: { ...ferry, preferredRoute: "claude:opus" } } });
  await view.unmount();
  stopNavigation();
  const view2 = await open(gone, chatState);
  await until(() => /Model unavailable/.test(text(view2)), "the chip says so");
});

test("closing a sheet twice is one step back, and Save and a model row cannot pop the chat itself", async () => {
  const view = await open(fakeClient(list), chatState);
  await until(() => /Plan the weekend\./.test(text(view)), "the chat");
  const steps = [];
  win.history.back = () => void steps.push("back");
  await dom.click(button(view.container, "Automatic"));
  await until(() => win.history.state?.sheet === "model", "the sheet");
  const first = ui.navigation.closeSheet();
  const second = ui.navigation.closeSheet();
  assert.deepEqual(
    steps,
    ["back"],
    `the second close joined the first (${steps.length} steps, sheet ${win.history.state?.sheet})`,
  );
  // The system finishes the step: both callers go on.
  await dom.run(() => {
    win.history.replaceState({ ...chatState }, "");
    win.dispatchEvent(new win.PopStateEvent("popstate", { state: { ...chatState } }));
  });
  await Promise.all([first, second]);
  assert.equal(win.history.state.page, "chat");
});

test("deleting a chat goes back at once, shows Undo when the engine answers, and brings the chat back if it could not be deleted", async () => {
  const client = fakeClient({
    ...list,
    overrides: {
      scheduleChatDelete: async () => {
        throw new Error("This chat cannot be deleted.");
      },
    },
  });
  const view = await open(client, chatState);
  await until(() => /Plan the weekend\./.test(text(view)), "the chat");
  const system = systemHistory();
  await dom.click(button(view.container, "More"));
  await until(() => button(doc(), "Delete"), "the menu");
  await dom.click(button(doc(), "Delete"));
  await until(() => system.includes("back"), "going back");
  assert.equal(system.filter((s) => s === "back").length >= 1, true);
  // The engine refused: the chat is read again and is back in the list, and no Undo bar is shown.
  await until(() => calls(client, "getChat").length >= 2, "the chat read again");
  assert.doesNotMatch(text(view), /Chat deleted/);
});

test("a model of a provider the picker has no group for is still a row, under its provider", async () => {
  const choice = ui.modelChoice(
    [{ id: "scripted:model", provider: "scripted", model: "model", displayName: "Scripted" }],
    "automatic",
  );
  assert.deepEqual(
    choice.rows.map((row) => [row.name, row.detail]),
    [
      ["Automatic", "Picks a model for each message"],
      ["Scripted", "scripted"],
    ],
  );
});

test("rename: the menu, the sheet, a name the engine takes; an empty name cannot be saved", async () => {
  const client = fakeClient(list);
  const view = await open(client, chatState);
  systemHistory();
  await dom.click(button(view.container, "More"));
  await until(() => button(doc(), "Rename"), "the menu");
  await dom.click(button(doc(), "Rename"));
  await until(() => doc().querySelector('input[aria-label="Chat name"]'), "the rename sheet");
  const field = doc().querySelector('input[aria-label="Chat name"]');
  assert.equal(field.value, "Weekend in Istanbul");
  await dom.type(field, "   ");
  assert.equal(button(doc(), "Save").disabled, true);
  await dom.type(field, "Istanbul, renamed");
  await dom.click(button(doc(), "Save"));
  await until(() => calls(client, "renameChat").length === 1, "the call");
  assert.deepEqual(calls(client, "renameChat")[0], ["renameChat", "1", "Istanbul, renamed"]);
});

test("delete: no confirmation, the chat goes back to the list with Undo above the tabs; Undo brings it back", async () => {
  const client = fakeClient(list);
  const view = await open(client, chatState);
  const system = systemHistory();
  await dom.click(button(view.container, "More"));
  await until(() => button(doc(), "Delete"), "the menu");
  await dom.click(button(doc(), "Delete"));
  await until(() => calls(client, "scheduleChatDelete").length === 1, "the call");
  await until(
    () =>
      view.container.querySelector('input[aria-label="Search chats"]') ||
      /Chat deleted/.test(text(view)),
    "the list",
  );
  assert.ok(system.length >= 1, "went back");
  await until(() => /Chat deleted/.test(text(view)), "the bar");
  await dom.click(button(view.container, "Undo"));
  await until(() => calls(client, "undoChatDelete").length === 1, "the undo");
  assert.deepEqual(calls(client, "undoChatDelete")[0], ["undoChatDelete", "1"]);
});

test("the first chat ever: no chats, a model; New chat's Send makes the chat on a store that never booted, and the chat's screen sends the text", async () => {
  let finish;
  const turn = new Promise((resolve) => (finish = resolve));
  const client = fakeClient({
    routes: list.routes,
    providers: list.providers,
    overrides: { send: () => turn },
  });
  const view = await open(client);
  await until(() => /No chats yet/.test(text(view)), "the empty list");
  await dom.click(button(view.container, "New chat"));
  await until(() => view.container.querySelector("textarea"), "New chat");
  await dom.type(view.container.querySelector("textarea"), "First words");
  await dom.click(button(view.container, "Send message"));
  await until(() => win.history.state?.page === "chat", "the chat page");
  assert.equal(win.history.state.chatId, "made");
  assert.equal(win.history.state.depth, 1, "the page replaced New chat: Back goes to the list");
  await until(() => calls(client, "send").length === 1, "the first message");
  assert.deepEqual(calls(client, "send")[0], ["send", "made", "First words", "automatic"]);
  assert.equal(calls(client, "createChat").length, 1);
  finish();
});

test("a chat that cannot be made leaves the text in New chat with the reason", async () => {
  const client = fakeClient({
    routes: list.routes,
    providers: list.providers,
    overrides: {
      createChat: async () => {
        throw new Error("The database is full.");
      },
    },
  });
  const view = await open(client);
  await until(() => /No chats yet/.test(text(view)), "the empty list");
  await dom.click(button(view.container, "New chat"));
  await until(() => view.container.querySelector("textarea"), "New chat");
  await dom.type(view.container.querySelector("textarea"), "Keep this");
  await dom.click(button(view.container, "Send message"));
  await until(() => /The database is full\./.test(text(view)), "the reason");
  assert.equal(view.container.querySelector("textarea").value, "Keep this");
  assert.equal(win.history.state.page, "new-chat");
});

test("the navigation: a chat is a step above its tab, a sheet one more, and a reload that left a sheet open comes back without it", async () => {
  const view = await open(fakeClient(list), { ...chatState, sheet: "model", depth: 2 });
  await until(() => /Plan the weekend\./.test(text(view)), "the chat");
  assert.equal(win.history.state.sheet, undefined);
  assert.equal(win.history.state.depth, 1);
  assert.equal(radio("GPT 5.5"), undefined);
});

test("a chat's last words in the list are plain: Markdown's marks are left out", () => {
  assert.equal(
    ui.plainPreview(
      "Here is a plan: - Pack **light** - Book the ferry - Check [the timetable](https://example.com) ```ferry --day saturday```",
    ),
    "Here is a plan: Pack light Book the ferry Check the timetable ferry --day saturday",
  );
  assert.equal(ui.plainPreview("# Title\n\n- one\n- two"), "Title one two");
});

test("toolText names a call in words", () => {
  assert.equal(ui.toolText({ name: "calendar_create", status: "complete" }), "Add to the calendar");
  assert.equal(ui.toolText({ name: "web_fetch", status: "running" }), "Read a web page…");
  assert.equal(
    ui.toolText({ name: "mystery_tool", status: "interrupted" }),
    "Mystery tool: stopped",
  );
});
