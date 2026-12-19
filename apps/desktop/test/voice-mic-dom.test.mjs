import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The composer's dictation parts (docs/design/voice-mic.md): the optional `dictation` prop of ChatPromptInput, the mic button and its
// notices, rendered into a DOM. Nothing listens here. What is checked: with no `dictation` the composer is the one it was, and with it the
// button, the notice and the dimmed words are in place, Send waits while the last words come.
const { ChatPromptInput } = await load("ChatPromptInput");
const { MicButton, MicNotice, MIC_TIPS, levelSteps } = await load("MicButton");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const doc = dom.document;
const { settle } = dom;

const base = (extra = {}) => ({
  draft: "",
  onDraftChange() {},
  onSend() {},
  canSend: true,
  routes: [],
  modelValue: "automatic",
  onModelChange() {},
  effortLevels: [],
  onEffortChange() {},
  ...extra,
});
const field = () => doc.querySelector("textarea");
const send = () => doc.querySelector(".ws-send");

test("with no dictation prop the composer has no mic, no overlay and a plain field", async () => {
  const view = await dom.mount(h(ChatPromptInput, base({ draft: "hello" })));
  assert.equal(doc.querySelector(".ws-mic"), null);
  assert.equal(doc.querySelector(".ws-draft-overlay"), null);
  assert.equal(doc.querySelector(".mic-notice"), null);
  assert.equal(field().hasAttribute("data-pending"), false);
  assert.equal(field().readOnly, false);
  assert.equal(field().placeholder, "Message JAI");
  assert.equal(send().getAttribute("aria-label"), "Send message");
  assert.equal(send().disabled, false);
  await view.unmount();
});

test("the mic button sits before Send, and the notice above the text", async () => {
  const view = await dom.mount(
    h(
      ChatPromptInput,
      base({
        dictation: {
          button: h(MicButton, { state: "idle" }),
          notice: h(
            MicNotice,
            { tone: "warn", action: "Download" },
            "English dictation is not installed on this Mac.",
          ),
        },
      }),
    ),
  );
  const mic = doc.querySelector(".ws-mic");
  assert.equal(mic.getAttribute("aria-label"), "Dictate");
  assert.equal(mic.getAttribute("title"), MIC_TIPS.idle);
  assert.equal(mic.hasAttribute("aria-pressed"), false);
  // Everything after the mic, in the action row, is Send; the notice comes before the field.
  const row = mic.parentElement;
  assert.ok([...row.children].indexOf(mic) < [...row.children].indexOf(send()));
  const notice = doc.querySelector(".mic-notice");
  assert.ok(notice.compareDocumentPosition(field()) & 4, "the notice is above the field");
  assert.match(notice.textContent, /English dictation is not installed on this Mac\./);
  assert.equal(notice.querySelector("button").textContent, "Download");
  await view.unmount();
});

test("the toggle is pressed while the microphone is on, and one name serves every state", async () => {
  // The hook's states, and nothing else: there is no "preparing" (the helper is built with the app), and "held" and "restricted" are looks.
  const states = {
    idle: [undefined, false],
    asking: [undefined, true],
    installing: [undefined, true],
    listening: ["true", false],
    finishing: [undefined, true],
    denied: [undefined, false],
    "asset-needed": [undefined, false],
    failed: [undefined, false],
    unavailable: [undefined, false],
  };
  for (const [state, [pressed, busy]] of Object.entries(states)) {
    const view = await dom.mount(h(MicButton, { state, level: 0.5 }));
    const button = doc.querySelector(".ws-mic");
    assert.equal(button.getAttribute("aria-label"), "Dictate", state);
    assert.equal(button.getAttribute("aria-pressed") ?? undefined, pressed, state);
    assert.equal(button.getAttribute("aria-busy") === "true", busy, state);
    assert.equal(button.getAttribute("title"), MIC_TIPS[state], state);
    await view.unmount();
  }
  // A Mac that cannot dictate keeps the button reachable for its tooltip, and says so.
  const view = await dom.mount(h(MicButton, { state: "unavailable" }));
  const button = doc.querySelector(".ws-mic");
  assert.equal(button.getAttribute("aria-disabled"), "true");
  assert.equal(button.disabled, false);
  assert.match(doc.querySelector('[role="status"]').textContent, /not available on this Mac/);
  await view.unmount();
  // Held is listening with the pointer down: still pressed, with its own tooltip and line.
  const held = await dom.mount(h(MicButton, { state: "listening", held: true, level: 1 }));
  const down = doc.querySelector(".ws-mic");
  assert.equal(down.getAttribute("aria-pressed"), "true");
  assert.equal(down.hasAttribute("data-held"), true);
  assert.equal(down.getAttribute("title"), "Release to stop");
  assert.match(doc.querySelector('[role="status"]').textContent, /Release to stop/);
  await held.unmount();
  // Held means nothing outside listening.
  const idle = await dom.mount(h(MicButton, { state: "idle", held: true }));
  assert.equal(doc.querySelector(".ws-mic").hasAttribute("data-held"), false);
  await idle.unmount();
  // Restricted is denied by this Mac: reachable for its tooltip, and nothing to turn on.
  const restricted = await dom.mount(h(MicButton, { state: "denied", restricted: true }));
  const blocked = doc.querySelector(".ws-mic");
  assert.equal(blocked.getAttribute("aria-disabled"), "true");
  assert.match(blocked.getAttribute("title"), /does not let JAI use the microphone/);
  await restricted.unmount();
  const off = await dom.mount(h(MicButton, { state: "denied" }));
  assert.equal(doc.querySelector(".ws-mic").hasAttribute("aria-disabled"), false);
  await off.unmount();
});

test("the level moves in four steps, and only while listening or held", async () => {
  assert.deepEqual([0, 0.1, 0.4, 0.6, 0.9, 1, 2, -1].map(levelSteps), [0, 0, 2, 2, 4, 4, 4, 0]);
  const view = await dom.mount(h(MicButton, { state: "listening", level: 0.5 }));
  assert.equal(doc.querySelector(".ws-mic").getAttribute("data-level"), "2");
  assert.ok(doc.querySelector(".ws-mic svg[data-steps='2']"));
  await view.unmount();
  const idle = await dom.mount(h(MicButton, { state: "idle", level: 1 }));
  assert.equal(doc.querySelector(".ws-mic").hasAttribute("data-level"), false);
  await idle.unmount();
});

test("words not final yet are dimmed over the field, which keeps the text", async () => {
  const draft = "When does it open, and is there a queue";
  const view = await dom.mount(
    h(
      ChatPromptInput,
      base({
        draft,
        dictation: {
          button: h(MicButton, { state: "listening", level: 0.5 }),
          placeholder: "Listening… Esc to stop",
          pending: { start: 18, end: draft.length },
        },
      }),
    ),
  );
  assert.equal(field().value, draft, "the pending words are in the field's value");
  assert.equal(field().hasAttribute("data-pending"), true);
  assert.equal(field().getAttribute("aria-label"), "Message JAI", "the name is not the hint");
  const overlay = doc.querySelector(".ws-draft-overlay");
  assert.equal(overlay.getAttribute("aria-hidden"), "true");
  assert.equal(overlay.querySelector(".ws-draft-pending").textContent, " and is there a queue");
  assert.equal(overlay.textContent.replace("​", ""), draft);
  // An empty range, or none, is no overlay: the field draws its own text.
  await view.unmount();
  const none = await dom.mount(
    h(ChatPromptInput, base({ draft, dictation: { button: null, pending: { start: 5, end: 5 } } })),
  );
  assert.equal(doc.querySelector(".ws-draft-overlay"), null);
  assert.equal(field().hasAttribute("data-pending"), false);
  await none.unmount();
});

test("pending words are text: Send stays on while a reply runs, and is not Stop", async () => {
  let stopped = 0;
  const view = await dom.mount(
    h(
      ChatPromptInput,
      base({
        draft: "and is there a queue",
        stop: { onStop: () => stopped++, stopping: false },
        sendLabel: "Queue message",
        dictation: {
          button: h(MicButton, { state: "listening" }),
          pending: { start: 0, end: 20 },
        },
      }),
    ),
  );
  assert.equal(send().getAttribute("aria-label"), "Queue message");
  assert.equal(stopped, 0);
  await view.unmount();
});

test("Send pressed while listening: the field cannot be edited, Send works and is not pressed twice", async () => {
  let sent = 0;
  const view = await dom.mount(
    h(
      ChatPromptInput,
      base({
        draft: "When does it open",
        onSend: () => sent++,
        dictation: { button: h(MicButton, { state: "finishing" }), finishing: true },
      }),
    ),
  );
  assert.equal(field().readOnly, true);
  assert.equal(send().disabled, true);
  assert.equal(send().getAttribute("aria-label"), "Sending…");
  assert.ok(send().querySelector(".mm-spin"));
  await dom.click(send());
  await dom.key(field(), "Enter");
  await settle(5);
  assert.equal(sent, 0, "neither the button nor Return sends while the last words are awaited");
  await view.unmount();
});
