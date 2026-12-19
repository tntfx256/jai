import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Attach screen in the composer as a person uses it (docs/design/fullscreen-overlay.md): the real ChatPromptInput with useComposerScreen over
// a fake of main's screen API. The button beside Attach files, the picture's wide chip, what each outcome shows, Cancel, another chat, and the
// problems the menu bar item leaves in the new chat it made. Nothing here touches the screen.
const { ChatPromptInput } = await load("ChatPromptInput");
const { useComposerScreen, setScreenProblem } = await load("ComposerScreen");
const { toComposerAttachment, toTranscriptAttachment, screenPicture } =
  await load("attachmentHelpers");
const { SCREEN_WORDS } = await load("ScreenCapture");
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;
const doc = dom.document;
const { settle, run, click } = dom;

function fakeScreen() {
  const f = { calls: [], replies: [], pending: null };
  f.api = {
    attach: (chatId) => {
      f.calls.push(["attach", chatId]);
      return new Promise((resolve) => (f.pending = resolve));
    },
    cancel: async () => void f.calls.push(["cancel"]),
    pending: async () => null,
    attachPending: async () => ({ kind: "failed" }),
    onAsk: () => () => {},
  };
  f.permissions = {
    open: async (row) => (f.calls.push(["open", row]), "opened"),
    reopen: async () => (f.calls.push(["reopen"]), f.reopenAnswer ?? "ok"),
  };
  f.answer = (reply) => run(() => f.pending(reply));
  return f;
}

function Harness({ f, chatId = "c1", api = f.api, picture = false, working }) {
  const screen = useComposerScreen({
    chatId,
    api,
    permissions: f.permissions,
    working: working ?? (() => ({ chats: 0, agents: 0 })),
    hasPicture: picture,
    waitingAfterMs: 30,
  });
  return h(ChatPromptInput, {
    chatId,
    draft: "",
    onDraftChange() {},
    onSend() {},
    canSend: false,
    routes: [],
    modelValue: "automatic",
    onModelChange() {},
    effortLevels: [],
    onEffortChange() {},
    onAttachClick() {},
    screen,
  });
}

const mounted = [];
afterEach(async () => {
  while (mounted.length) await mounted.pop().unmount();
  doc.body.replaceChildren();
});
async function setup(props = {}) {
  const f = fakeScreen();
  const view = await dom.mount(h(Harness, { f, ...props }));
  mounted.push(view);
  return { f, view, rerender: (extra) => view.rerender(h(Harness, { f, ...props, ...extra })) };
}
const button = () => doc.querySelector(".ws-screen");
const field = () => doc.querySelector("textarea");
const notice = () => doc.querySelector(".screen-notice");
const noticeText = () => notice()?.textContent ?? "";
const status = () => doc.querySelector('.ws-screen + [role="status"]').textContent;
const noticeButton = (name) =>
  [...(notice()?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === name);

test("with no screen bridge there is no button and nothing else changes", async () => {
  const { view } = await setup({ api: null });
  assert.equal(button(), null);
  assert.ok(doc.querySelector(".ws-attach"), "Attach files is where it was");
  assert.equal(notice(), null);
  assert.equal(field().getAttribute("placeholder"), "Message JAI");
  await view.unmount();
  mounted.pop();
});

test("the button is beside Attach files, named Attach screen, and says nothing is sent until Send", async () => {
  await setup();
  const b = button();
  assert.equal(b.getAttribute("aria-label"), "Attach screen");
  assert.equal(b.getAttribute("data-state"), "idle");
  assert.match(b.getAttribute("title"), /Nothing is sent until you press Send\./);
  assert.equal(b.previousElementSibling, doc.querySelector(".ws-attach"));
  assert.equal(notice(), null);
});

test("a press asks main for the chat it was made in, shows the picture is being taken, and puts the cursor in the message when it is in", async () => {
  const { f } = await setup();
  await click(button());
  assert.deepEqual(f.calls, [["attach", "c1"]]);
  assert.equal(button().getAttribute("data-state"), "capturing");
  assert.equal(button().getAttribute("aria-busy"), "true");
  assert.equal(status(), "Taking the picture of your screen");
  await click(button());
  assert.equal(f.calls.length, 1, "a second press while it is being taken does nothing");
  await f.answer({ kind: "ok", attachment: { id: "a1" } });
  await settle(30);
  assert.equal(button().getAttribute("data-state"), "idle");
  assert.equal(status(), "Screen attached");
  assert.equal(doc.activeElement, field(), "the cursor is in the message field");
  assert.equal(notice(), null);
});

test("the field's hint asks about the screen while a picture is in; its name stays Message JAI", async () => {
  const { rerender } = await setup({ picture: false });
  assert.equal(field().getAttribute("placeholder"), "Message JAI");
  await rerender({ picture: true });
  assert.equal(field().getAttribute("placeholder"), "Ask about this screen");
  assert.equal(field().getAttribute("aria-label"), "Message JAI");
});

test("still waiting after a moment it says macOS may be asking, with Cancel; Cancel gives the button back and drops what arrives", async () => {
  const { f } = await setup();
  await click(button());
  await settle(80);
  assert.equal(button().getAttribute("data-state"), "waiting");
  assert.equal(noticeText().includes(SCREEN_WORDS.waiting), true);
  await click(noticeButton("Cancel"));
  assert.equal(button().getAttribute("data-state"), "idle");
  assert.equal(notice(), null);
  assert.deepEqual(f.calls.at(-1), ["cancel"]);
  // The picture that was taken meanwhile is not heard: no state, no focus change, no problem.
  await f.answer({ kind: "ok", attachment: { id: "late" } });
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "idle");
  assert.equal(status(), "");
  assert.equal(notice(), null);
});

test("needs access: the button says so, the notice has one action that opens System Settings, and × keeps the button's state", async () => {
  const { f } = await setup();
  await click(button());
  await f.answer({ kind: "needs-access" });
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "needs-access");
  assert.equal(noticeText().includes(SCREEN_WORDS.needsAccess), true);
  assert.deepEqual(
    [...notice().querySelectorAll("button")].map(
      (b) => b.textContent.trim() || b.getAttribute("aria-label"),
    ),
    ["Open System Settings", "Dismiss screen message"],
  );
  await click(noticeButton("Open System Settings"));
  assert.deepEqual(f.calls.at(-1), ["open", "screen"]);
  await click(notice().querySelector('[aria-label="Dismiss screen message"]'));
  assert.equal(notice(), null);
  assert.equal(button().getAttribute("data-state"), "needs-access", "the button keeps showing it");
  // A press afterwards is a fresh try.
  await click(button());
  assert.equal(f.calls.filter((c) => c[0] === "attach").length, 2);
});

test("needs reopen: Reopen JAI… asks first, in the Permissions page's words, and only then reopens", async () => {
  const { f } = await setup({ working: () => ({ chats: 1, agents: 2 }) });
  await click(button());
  await f.answer({ kind: "needs-reopen" });
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "needs-reopen");
  assert.equal(noticeText().includes(SCREEN_WORDS.needsReopen), true);
  await click(noticeButton("Reopen JAI…"));
  const ask = doc.querySelector('[role="group"][aria-label="Reopen JAI"]');
  assert.ok(ask, "the question");
  assert.equal(ask.textContent.includes("Reopening stops the 1 chat and 2 agents at work."), true);
  assert.equal(
    f.calls.some((c) => c[0] === "reopen"),
    false,
    "nothing yet",
  );
  await click([...ask.querySelectorAll("button")].find((b) => b.textContent === "Cancel"));
  assert.equal(doc.querySelector('[role="group"][aria-label="Reopen JAI"]'), null);
  assert.equal(noticeText().includes(SCREEN_WORDS.needsReopen), true, "the notice is back");
  await click(noticeButton("Reopen JAI…"));
  await click(
    [...doc.querySelectorAll('[aria-label="Reopen JAI"] button')].find(
      (b) => b.textContent === "Reopen JAI",
    ),
  );
  await settle(10);
  assert.deepEqual(
    f.calls.filter((c) => c[0] === "reopen"),
    [["reopen"]],
  );
});

test("a reopen that did not happen says so", async () => {
  const { f } = await setup();
  f.reopenAnswer = "failed";
  await click(button());
  await f.answer({ kind: "needs-reopen" });
  await settle(10);
  await click(noticeButton("Reopen JAI…"));
  await click(
    [...doc.querySelectorAll('[aria-label="Reopen JAI"] button')].find(
      (b) => b.textContent === "Reopen JAI",
    ),
  );
  await settle(10);
  assert.equal(noticeText().includes("JAI didn’t reopen."), true);
});

test("failed: nothing was attached, and Try Again takes the picture again", async () => {
  const { f } = await setup();
  await click(button());
  await f.answer({ kind: "failed" });
  await settle(10);
  assert.equal(noticeText().includes(SCREEN_WORDS.failed), true);
  assert.equal(notice().getAttribute("role"), "alert");
  await click(noticeButton("Try Again"));
  assert.equal(f.calls.filter((c) => c[0] === "attach").length, 2);
  assert.equal(button().getAttribute("data-state"), "capturing");
  assert.equal(notice(), null, "the old notice is gone while it tries");
  await f.answer({ kind: "ok", attachment: { id: "a" } });
  await settle(10);
  assert.equal(notice(), null);
});

test("a call that throws is a failure, not a stuck button", async () => {
  const { f } = await setup();
  f.api.attach = async () => {
    throw new Error("no");
  };
  await click(button());
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "idle");
  assert.equal(noticeText().includes(SCREEN_WORDS.failed), true);
});

test("another chat on show while it waits: the press is dropped, and the other chat starts clean", async () => {
  const { f, rerender } = await setup();
  await click(button());
  await rerender({ chatId: "c2" });
  await settle(10);
  assert.deepEqual(f.calls.at(-1), ["cancel"]);
  assert.equal(button().getAttribute("data-state"), "idle");
  await f.answer({ kind: "needs-access" });
  await settle(10);
  assert.equal(notice(), null, "c1's late answer is not shown in c2");
  assert.equal(button().getAttribute("data-state"), "idle");
});

test("what the menu bar item left in the new chat shows as the composer's own notice, for that chat only", async () => {
  const { rerender } = await setup({ chatId: "new" });
  await run(() => setScreenProblem("new", "needs-access"));
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "needs-access");
  assert.equal(noticeText().includes(SCREEN_WORDS.needsAccess), true);
  await rerender({ chatId: "other" });
  assert.equal(notice(), null);
  assert.equal(button().getAttribute("data-state"), "idle");
  await run(() => setScreenProblem("new", null));
});

test("what the menu bar item is still waiting for shows as the waiting notice in its new chat, with Cancel, which ends it in main and here", async () => {
  const { f } = await setup({ chatId: "new" });
  await run(() => setScreenProblem("new", "waiting"));
  await settle(10);
  assert.equal(button().getAttribute("data-state"), "waiting");
  assert.equal(noticeText().includes(SCREEN_WORDS.waiting), true);
  await click(button());
  assert.equal(
    f.calls.some((c) => c[0] === "attach"),
    false,
    "a press does not start another",
  );
  await click(noticeButton("Cancel"));
  await settle(10);
  assert.deepEqual(f.calls.at(-1), ["cancel"]);
  assert.equal(button().getAttribute("data-state"), "idle");
  assert.equal(notice(), null);
});

test("a screen picture is told by its name: wide chip with 'Screen · 14:02', and a name a person reads", () => {
  const summary = {
    id: "a",
    kind: "image",
    filename: "Screen 14.02.png",
    byteSize: 1400000,
    status: "ready",
    mimeType: "image/png",
  };
  const composer = toComposerAttachment(summary, "blob:x");
  assert.equal(composer.source, "screen");
  assert.equal(composer.label, "Screen · 14:02");
  assert.equal(composer.name, "Screen 14:02");
  assert.equal(toTranscriptAttachment(summary).name, "Screen 14:02");
  assert.equal(toComposerAttachment({ ...summary, filename: "Screen 14.02.jpg" }).source, "screen");
  // Anything else is an ordinary attachment.
  for (const filename of [
    "photo.png",
    "Screen 14.02.pdf",
    "Screen 1402.png",
    "My Screen 14.02.png",
  ]) {
    assert.equal(toComposerAttachment({ ...summary, filename }).source, undefined, filename);
  }
  assert.equal(screenPicture("Screen 14.02.png", "pdf"), undefined);
});
