import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The composer's mic against the races a review found (2026-12-03): a draft per chat and a send that clears it, as useComposer has.
// A download that ends after a chat switch or an unmount, Send and a chat switch within the wait, words after the 1 s wait, a chat
// switch while a start is under way, and a stop main answers "none".
const { ChatPromptInput } = await load("ChatPromptInput");
const { useComposerMic } = await load("ComposerMic");
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;
const doc = dom.document;
const { settle, run, key } = dom;
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

function fakeApi({ start = "started", stopAnswer = "stopping" } = {}) {
  const calls = [];
  let listener = null;
  let sessions = 0;
  const api = {
    calls,
    startGate: null,
    installGate: null,
    setStart: (s) => (start = s),
    emit: (event) => run(() => listener?.(event)),
    dictation: {
      start: async () => {
        calls.push("start");
        if (api.startGate) await api.startGate.promise;
        if (start !== "started") return { status: start };
        sessions++;
        return { status: "started", sessionId: "s" + sessions };
      },
      stop: async (id) => (calls.push("stop:" + id), stopAnswer),
      install: async () => {
        calls.push("install");
        if (api.installGate) await api.installGate.promise;
        start = "started";
        return "installed";
      },
      cancelInstall: async () => {},
      audio: () => {},
      onEvent: (cb) => {
        listener = cb;
        return () => (listener = null);
      },
    },
    permissions: { status: async () => ({ microphone: "on" }), request: async () => "answered" },
  };
  return api;
}
function fakeCapture() {
  const mic = { started: 0, stopped: 0 };
  return {
    mic,
    make: () => ({
      start: async (onBlock) => {
        mic.started++;
        onBlock(new Uint8Array(3200), 0.2);
      },
      stop: async () => {
        mic.stopped++;
      },
    }),
  };
}
// Like the app: a draft per chat, and send clears that chat's draft.
function Harness({ api, capture, chatId = "c1", drafts, sent }) {
  const [, bump] = React.useState(0);
  const draft = drafts[chatId] ?? "";
  const mic = useComposerMic({
    chatId,
    draft,
    onDraftChange: (t) => {
      drafts[chatId] = t;
      bump((n) => n + 1);
    },
    onSend: () => {
      sent.push({ chatId, draft });
      drafts[chatId] = "";
      bump((n) => n + 1);
    },
    api,
    capture,
  });
  return h(ChatPromptInput, {
    chatId,
    draft,
    onDraftChange: mic.changeDraft,
    onSend: () => mic.send(),
    onSendNow: () => mic.send({ now: true }),
    canSend: Boolean(draft.trim()),
    routes: [],
    modelValue: "automatic",
    onModelChange() {},
    effortLevels: [],
    onEffortChange() {},
    dictation: mic.dictation,
  });
}
const mounted = [];
afterEach(async () => {
  while (mounted.length) await mounted.pop().unmount();
  doc.body.replaceChildren();
});
async function setup(options = {}) {
  const api = fakeApi(options);
  const capture = fakeCapture();
  const sent = [];
  const drafts = { c1: options.initial ?? "", c2: options.c2 ?? "" };
  const props = { api, capture: capture.make, sent, drafts };
  const view = await dom.mount(h(Harness, props));
  mounted.push(view);
  return {
    api,
    mic: capture.mic,
    sent,
    drafts,
    view,
    rerender: (extra) => view.rerender(h(Harness, { ...props, ...extra })),
  };
}
const button = () => doc.querySelector(".ws-mic");
const field = () => doc.querySelector("textarea");
const sendButton = () => doc.querySelector(".ws-send");
const keyPress = () => run(() => button().click());
const typeText = (textarea, value) =>
  run(() => {
    Object.getOwnPropertyDescriptor(dom.win.HTMLTextAreaElement.prototype, "value").set.call(
      textarea,
      value,
    );
    textarea._valueTracker?.setValue(value + "\u0000");
    textarea.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
  });
const download = () =>
  run(() =>
    [...doc.querySelectorAll(".mic-notice button")]
      .find((b) => b.textContent === "Download")
      .click(),
  );

test("text typed during the model download survives the auto-start", async () => {
  const { api } = await setup({ start: "asset-needed" });
  await keyPress();
  await settle();
  api.installGate = deferred();
  await download();
  await settle();
  await typeText(field(), "typed while downloading");
  api.installGate.resolve();
  await settle();
  assert.equal(button().getAttribute("aria-pressed"), "true");
  await api.emit({ sessionId: "s1", type: "text", final: "hello", partial: "" });
  assert.equal(field().value, "typed while downloading hello");
});

test("words that arrive after the 1 s Send wait do not refill the sent draft", async () => {
  const { api, sent } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Hello", partial: "" });
  await run(() => sendButton().click());
  await settle(1100);
  assert.deepEqual(sent, [{ chatId: "c1", draft: "Hello" }]);
  assert.equal(field().value, "");
  await api.emit({ sessionId: "s1", type: "text", final: "Hello world", partial: "" });
  assert.equal(field().value, "", "late words must not put the sent message back");
});

test("Send in c1 then a chat switch during the wait does not send c2's draft", async () => {
  const { api, sent, rerender } = await setup({ c2: "unsent draft of chat two" });
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Hello", partial: "" });
  await run(() => sendButton().click());
  await settle();
  await rerender({ chatId: "c2" });
  await settle();
  await api.emit({ sessionId: "s1", type: "done" });
  await settle(1200);
  assert.deepEqual(
    sent.filter((s) => s.chatId === "c2"),
    [],
    "c2 was never sent by the person",
  );
});

test("a chat switch while start is in flight does not listen into the new chat with the old draft", async () => {
  const { api, drafts, mic, rerender } = await setup({ initial: "private draft of chat one" });
  api.startGate = deferred();
  await keyPress();
  await settle();
  await rerender({ chatId: "c2" });
  await settle();
  api.startGate.resolve();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "words", partial: "" });
  assert.equal(drafts.c2, "", "mic started=" + mic.started + " stopped=" + mic.stopped);
});

test("a stop that main answers 'none' does not leave the mic stuck in finishing", async () => {
  const { api } = await setup({ stopAnswer: "none" });
  await keyPress();
  await settle();
  await keyPress();
  await settle(1500);
  const label = button().getAttribute("title") ?? button().outerHTML.slice(0, 300);
  await keyPress();
  await settle();
  assert.equal(
    api.calls.filter((c) => c === "start").length,
    2,
    "second start refused; button: " + label,
  );
});

test("the download finishing after the composer unmounted does not open the microphone", async () => {
  const { api, mic } = await setup({ start: "asset-needed" });
  await keyPress();
  await settle();
  api.installGate = deferred();
  await download();
  await settle();
  await mounted.pop().unmount();
  api.installGate.resolve();
  await settle();
  assert.equal(
    mic.started - mic.stopped,
    0,
    "microphone left open: started=" + mic.started + " stopped=" + mic.stopped,
  );
});

test("chat switch during the download does not start listening in the new chat with the old draft", async () => {
  const { api, drafts, rerender } = await setup({
    start: "asset-needed",
    initial: "chat one draft",
  });
  await keyPress();
  await settle();
  api.installGate = deferred();
  await download();
  await settle();
  await rerender({ chatId: "c2" });
  await settle();
  api.installGate.resolve();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "words", partial: "" });
  assert.equal(drafts.c2, "");
});

test("a hold released while the microphone is still opening ends normally, not stuck finishing", async () => {
  const { api, mic } = await setup();
  let openMic;
  const slowCapture = () => ({
    start: () =>
      new Promise((resolve) => {
        mic.started++;
        openMic = resolve;
      }),
    stop: async () => {
      mic.stopped++;
    },
  });
  await mounted.pop().unmount();
  const drafts = { c1: "", c2: "" };
  const view = await dom.mount(h(Harness, { api, capture: slowCapture, sent: [], drafts }));
  mounted.push(view);
  const press = (type) =>
    run(() => button().dispatchEvent(new dom.win.PointerEvent(type, { bubbles: true, button: 0 })));
  await press("pointerdown");
  await settle(350);
  await press("pointerup");
  await settle();
  openMic();
  await settle();
  await api.emit({ sessionId: "s1", type: "done" });
  await settle();
  assert.doesNotMatch(button().getAttribute("title") ?? "", /Finishing/);
  assert.equal(
    api.calls.filter((call) => call === "stop:s1").length,
    1,
    "main is asked to stop once",
  );
  assert.equal(mic.started - mic.stopped <= 0, true, "the microphone is closed");
  await keyPress();
  await settle();
  assert.equal(api.calls.filter((call) => call === "start").length, 2, "the button works again");
});

/* ---------- Codex review (2026-12-03) ---------- */

test("Send while a start is still under way sends the draft and the microphone never opens", async () => {
  const { api, mic, sent } = await setup({ initial: "Typed already" });
  api.startGate = deferred();
  await keyPress();
  await settle();
  await run(() => sendButton().click());
  await settle();
  api.startGate.resolve();
  await settle();
  assert.deepEqual(sent, [{ chatId: "c1", draft: "Typed already" }]);
  assert.equal(mic.started, 0, "the microphone did not open into the cleared composer");
  assert.ok(api.calls.includes("stop:s1"), "the session main started is stopped");
});

test("a hold released with the pointer outside the button still stops", async () => {
  const { api } = await setup();
  await run(() =>
    button().dispatchEvent(new dom.win.PointerEvent("pointerdown", { bubbles: true, button: 0 })),
  );
  await settle(350);
  assert.equal(button().dataset.held, "true");
  await run(() =>
    doc.body.dispatchEvent(new dom.win.PointerEvent("pointerup", { bubbles: true, button: 0 })),
  );
  await settle();
  assert.ok(api.calls.includes("stop:s1"));
  assert.equal(button().dataset.held, undefined);
});

test("Send right after a manual stop waits for the last words, and they do not come back after", async () => {
  const { api, sent } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "", partial: "Hello wor" });
  await key(field(), "Escape");
  await settle();
  assert.equal(button().dataset.state, "finishing");
  await run(() => sendButton().click());
  await settle();
  assert.deepEqual(sent, [], "not sent before the last words");
  await api.emit({ sessionId: "s1", type: "text", final: "Hello world.", partial: "" });
  await api.emit({ sessionId: "s1", type: "done" });
  await settle();
  assert.deepEqual(sent, [{ chatId: "c1", draft: "Hello world." }]);
  assert.equal(field().value, "");
});

test("an edit right after a manual stop is kept when the last words arrive", async () => {
  const { api } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Book a", partial: "room" });
  await key(field(), "Escape");
  await settle();
  await typeText(field(), "Book a table");
  await api.emit({ sessionId: "s1", type: "text", final: "Book a room", partial: "" });
  await api.emit({ sessionId: "s1", type: "done" });
  await settle();
  assert.equal(field().value, "Book a table");
});
