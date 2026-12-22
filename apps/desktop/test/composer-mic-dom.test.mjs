import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The composer's mic as a person uses it (docs/design/voice-mic.md, accepted as drawn): the real ChatPromptInput with useComposerMic,
// over a fake of main's dictation API and a fake microphone. Click and hold, words in the draft, Esc, an edit, Send while listening,
// the notices (denied, restricted, the model's download, failure, silence, no sound) and switching chats.
const { ChatPromptInput } = await load("ChatPromptInput");
const { useComposerMic, OpenPermissionsContext, dictatedDraft, joinWords } =
  await load("ComposerMic");
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;
const doc = dom.document;
const { settle, run, key } = dom;

function fakeApi({ microphone = "on", start = "started", install = "installed" } = {}) {
  const calls = [];
  let listener = null;
  let sessions = 0;
  let status = microphone;
  const api = {
    calls,
    emit: (event) => run(() => listener?.(event)),
    session: () => `s${sessions}`,
    dictation: {
      start: async () => {
        calls.push("start");
        if (start !== "started") return { status: start };
        sessions++;
        return { status: "started", sessionId: `s${sessions}` };
      },
      stop: async (id) => (calls.push(`stop:${id}`), "stopping"),
      install: async () => (
        calls.push("install"),
        install === "installed" && (start = "started"),
        install
      ),
      cancelInstall: async () => calls.push("cancelInstall"),
      audio: (id, chunk) => calls.push(`audio:${id}:${chunk.byteLength}`),
      onEvent: (callback) => {
        listener = callback;
        return () => (listener = null);
      },
    },
    permissions: {
      status: async () => ({ microphone: status }),
      request: async () => {
        calls.push("request");
        status = "on";
        return "answered";
      },
    },
  };
  return api;
}

function fakeCapture(level = 0.2) {
  const mic = { started: 0, stopped: 0, block: null };
  return {
    mic,
    make: () => ({
      start: async (onBlock) => {
        mic.started++;
        mic.block = onBlock;
        onBlock(new Uint8Array(3200), level);
      },
      stop: async () => {
        mic.stopped++;
      },
    }),
  };
}

function Harness({ api, capture, chatId = "c1", initial = "", sent, timing }) {
  const [draft, setDraft] = React.useState(initial);
  const mic = useComposerMic({
    chatId,
    draft,
    onDraftChange: setDraft,
    onSend: (options) => sent.push({ draft, ...options }),
    api,
    capture,
    timing,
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
  const capture = fakeCapture(options.level);
  const sent = [];
  const opened = [];
  const props = {
    api,
    capture: capture.make,
    sent,
    initial: options.initial,
    timing: options.timing,
  };
  const tree = (extra = {}) =>
    h(
      OpenPermissionsContext.Provider,
      { value: () => opened.push(1) },
      // Kept mounted, hidden while another chat is shown (KeptPanes).
      h(
        React.Activity,
        { mode: extra.hidden ? "hidden" : "visible" },
        h(Harness, { ...props, ...extra }),
      ),
    );
  const view = await dom.mount(tree());
  mounted.push(view);
  return {
    api,
    mic: capture.mic,
    sent,
    opened,
    view,
    rerender: (extra) => view.rerender(tree(extra)),
  };
}
const button = () => doc.querySelector(".ws-mic");
const field = () => doc.querySelector("textarea");
const sendButton = () => doc.querySelector(".ws-send");
const notice = () => doc.querySelector(".mic-notice")?.textContent ?? "";
const pointer = (type) =>
  run(() => button().dispatchEvent(new dom.win.PointerEvent(type, { bubbles: true, button: 0 })));
/** Types into the composer's textarea as a person does (dom.type is for inputs): React sees an input event. */
const typeText = (textarea, value) =>
  run(() => {
    Object.getOwnPropertyDescriptor(dom.win.HTMLTextAreaElement.prototype, "value").set.call(
      textarea,
      value,
    );
    textarea._valueTracker?.setValue(value + "\u0000");
    textarea.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
  });
/** A keyboard press on the focused button: a click with no pointer. */
const keyPress = () => run(() => button().click());

test("dictatedDraft puts the words after what was typed, and marks the words not final yet", () => {
  assert.equal(joinWords("Also:", "when"), "Also: when");
  assert.equal(joinWords("Also: ", "when"), "Also: when");
  assert.deepEqual(dictatedDraft("", { final: "", partial: "" }), { text: "", pending: undefined });
  assert.deepEqual(dictatedDraft("Also:", { final: "When does it", partial: "open" }), {
    text: "Also: When does it open",
    pending: { start: 19, end: 23 },
  });
  assert.deepEqual(dictatedDraft("", { final: "When does it open", partial: "" }), {
    text: "When does it open",
    pending: undefined,
  });
});

test("a click starts, words land after the draft with the not-final ones marked, and a second click stops", async () => {
  const { api, mic } = await setup({ initial: "Also:" });
  await keyPress();
  await settle();
  assert.deepEqual(api.calls.slice(0, 2), ["start", "audio:s1:3200"]);
  assert.equal(button().getAttribute("aria-pressed"), "true");
  assert.equal(field().placeholder, "Listening… Esc to stop");
  await api.emit({ sessionId: "s1", type: "text", final: "", partial: "When does" });
  assert.equal(field().value, "Also: When does");
  assert.equal(doc.querySelector(".ws-draft-pending")?.textContent, "When does");
  // The field and the words drawn over it choose their direction the same way.
  assert.equal(field().getAttribute("dir"), "auto");
  assert.equal(doc.querySelector(".ws-draft-overlay").getAttribute("dir"), "auto");
  await api.emit({ sessionId: "s1", type: "text", final: "When does it open", partial: "" });
  assert.equal(field().value, "Also: When does it open");
  assert.equal(doc.querySelector(".ws-draft-pending"), null);
  await keyPress();
  await settle();
  assert.ok(api.calls.includes("stop:s1"));
  assert.equal(mic.stopped, 1, "the microphone is released");
  await api.emit({ sessionId: "s1", type: "done" });
  assert.equal(button().getAttribute("aria-pressed"), null);
  assert.equal(field().value, "Also: When does it open");
});

test("a short press toggles on; a press held past 300 ms is push to talk and release stops", async () => {
  const short = await setup();
  await pointer("pointerdown");
  await pointer("pointerup");
  await settle();
  assert.equal(button().getAttribute("aria-pressed"), "true", "a click leaves it on");
  assert.equal(short.api.calls.filter((c) => c.startsWith("stop")).length, 0);
  await pointer("pointerdown");
  await pointer("pointerup");
  await settle();
  assert.ok(short.api.calls.includes("stop:s1"), "a click while on turns it off");
  await mounted.pop().unmount();

  const held = await setup();
  await pointer("pointerdown");
  await settle(350);
  assert.equal(button().dataset.held, "true");
  assert.equal(field().placeholder, "Listening… release to stop");
  await pointer("pointerup");
  await settle();
  assert.ok(held.api.calls.includes("stop:s1"), "release stops");
});

test("Esc stops and keeps the words, unless a menu has the key", async () => {
  const { api } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Book a room", partial: "" });
  const menu = doc.createElement("div");
  menu.setAttribute("data-slot", "dropdown-menu-content");
  doc.body.appendChild(menu);
  await key(field(), "Escape");
  await settle();
  assert.equal(api.calls.includes("stop:s1"), false, "a menu has Esc");
  menu.remove();
  await key(field(), "Escape");
  await settle();
  assert.ok(api.calls.includes("stop:s1"));
  assert.equal(field().value, "Book a room");
});

test("an edit while listening stops dictation, and words that arrive after it do not overwrite the edit", async () => {
  const { api } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Book a", partial: "room" });
  await typeText(field(), "Book a table");
  await settle();
  assert.ok(api.calls.includes("stop:s1"));
  await api.emit({ sessionId: "s1", type: "text", final: "Book a room", partial: "" });
  assert.equal(field().value, "Book a table");
  assert.equal(doc.querySelector(".ws-draft-pending"), null);
});

test("Send while listening locks the field, waits for the last words, then sends them; the mic goes off", async () => {
  const { api, mic, sent } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "When does the", partial: "Cistern" });
  await run(() => sendButton().click());
  await settle();
  assert.equal(field().readOnly, true);
  assert.equal(sendButton().getAttribute("aria-label"), "Sending…");
  assert.equal(sent.length, 0, "nothing is sent before the last words");
  assert.ok(api.calls.includes("stop:s1"));
  assert.equal(mic.stopped, 1);
  await api.emit({
    sessionId: "s1",
    type: "text",
    final: "When does the Cistern open",
    partial: "",
  });
  await api.emit({ sessionId: "s1", type: "done" });
  await settle();
  assert.deepEqual(sent, [{ draft: "When does the Cistern open" }]);
  assert.equal(field().readOnly, false);
});

test("Send while listening sends what is there after 1 s when the last words never come", async () => {
  const { api, sent } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Hello", partial: "" });
  await run(() => sendButton().click());
  await settle(1100);
  assert.deepEqual(sent, [{ draft: "Hello" }]);
});

test("macOS asks first; a denied microphone points to Permissions, a restricted one does not", async () => {
  const asked = await setup({ microphone: "not-determined" });
  await keyPress();
  await settle();
  assert.deepEqual(asked.api.calls.slice(0, 2), ["request", "start"]);
  assert.equal(notice(), "", "the macOS question's notice goes once it is answered");
  await mounted.pop().unmount();

  const denied = await setup({ microphone: "denied" });
  await keyPress();
  await settle();
  assert.equal(button().dataset.state, "denied");
  assert.match(notice(), /off for JAI/);
  await run(() =>
    [...doc.querySelectorAll(".mic-notice button")]
      .find((b) => /Permissions/.test(b.textContent))
      .click(),
  );
  assert.deepEqual(denied.opened, [1]);
  assert.equal(denied.api.calls.includes("start"), false);
  await mounted.pop().unmount();

  await setup({ microphone: "restricted" });
  await keyPress();
  await settle();
  assert.match(notice(), /does not let JAI use the microphone/);
  assert.equal(
    [...doc.querySelectorAll(".mic-notice button")].some((b) => /Permissions/.test(b.textContent)),
    false,
  );
  assert.equal(button().getAttribute("aria-disabled"), "true");
});

test("no English model: Download shows progress, then listening starts by itself; a failed download says so", async () => {
  const { api } = await setup({ start: "asset-needed" });
  await keyPress();
  await settle();
  assert.match(notice(), /not installed/);
  await run(() =>
    [...doc.querySelectorAll(".mic-notice button")]
      .find((b) => b.textContent === "Download")
      .click(),
  );
  await api.emit({ sessionId: "install", type: "progress", fraction: 0.4 });
  await settle();
  assert.ok(api.calls.includes("install"));
  assert.equal(button().getAttribute("aria-pressed"), "true", "listening after the download");
  await mounted.pop().unmount();

  await setup({ start: "asset-needed", install: "failed" });
  await keyPress();
  await settle();
  await run(() =>
    [...doc.querySelectorAll(".mic-notice button")]
      .find((b) => b.textContent === "Download")
      .click(),
  );
  await settle();
  assert.match(notice(), /did not download/);
});

test("a helper that fails keeps the words and offers Try again; unavailable says why", async () => {
  const { api } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "Keep these", partial: "" });
  await api.emit({ sessionId: "s1", type: "error", code: "failed" });
  assert.equal(field().value, "Keep these");
  assert.match(notice(), /stopped working/);
  await mounted.pop().unmount();

  await setup({ start: "unavailable" });
  await keyPress();
  await settle();
  assert.match(notice(), /not available on this Mac/);
  assert.equal(button().getAttribute("aria-disabled"), "true");
});

test("silence stops it with a note, and hearing nothing says so while it keeps listening", async () => {
  const quiet = await setup({ level: 0, timing: { noSoundMs: 50, silenceMs: 5000 } });
  await keyPress();
  await settle(80);
  assert.match(notice(), /Cannot hear you/);
  assert.equal(button().getAttribute("aria-pressed"), "true");
  assert.equal(quiet.api.calls.includes("stop:s1"), false);
  await mounted.pop().unmount();

  const silent = await setup({ timing: { silenceMs: 60 } });
  await keyPress();
  await settle(100);
  assert.ok(silent.api.calls.includes("stop:s1"));
  assert.match(notice(), /no speech for 30 seconds/);
});

test("a composer kept mounted and hidden while listening stops, and is idle when it is shown again", async () => {
  const { api, mic, rerender } = await setup({ initial: "Also:" });
  await keyPress();
  await settle();
  assert.equal(button().getAttribute("aria-pressed"), "true");
  await rerender({ hidden: true });
  await settle();
  assert.ok(api.calls.includes("stop:s1"), "the helper is stopped");
  assert.equal(mic.stopped, 1, "the microphone is released");
  await rerender({ hidden: false });
  await settle();
  assert.equal(button().getAttribute("aria-pressed"), null, "nothing is listening");
  assert.notEqual(field().placeholder, "Listening… Esc to stop");
  // A click starts a new one.
  await keyPress();
  await settle();
  assert.equal(button().getAttribute("aria-pressed"), "true");
  assert.equal(api.calls.filter((call) => call === "start").length, 2);
});

test("a Send that waited for the last words is not carried out when the hidden chat is shown again", async () => {
  const { api, sent, rerender } = await setup({ initial: "Also:" });
  await keyPress();
  await settle();
  // Send while listening: it waits for the helper's last words.
  await dom.click(sendButton());
  await rerender({ hidden: true });
  await settle(1100);
  await rerender({ hidden: false });
  await settle(100);
  assert.deepEqual(sent, [], "nothing was sent");
  assert.ok(api.calls.includes("stop:s1"));
});

test("switching chats stops dictation, and its last words do not reach the new chat's draft", async () => {
  const { api, rerender } = await setup();
  await keyPress();
  await settle();
  await api.emit({ sessionId: "s1", type: "text", final: "First chat", partial: "" });
  await rerender({ chatId: "c2" });
  await settle();
  assert.ok(api.calls.includes("stop:s1"));
  const before = field().value;
  await api.emit({ sessionId: "s1", type: "text", final: "First chat words", partial: "" });
  assert.equal(field().value, before);
});
