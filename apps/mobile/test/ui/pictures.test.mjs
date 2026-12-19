// A picture's way into a message over a fake bridge, rendered into a DOM (docs/mobile-step-3-plan.md, P4c-b): the Add menu and its two
// inputs, what a picked file asks of the host, the strip (adding, made smaller, removed, refused with the engine's sentence), Send with
// pictures alone and with words, a sent message's pictures, and Add off on a new chat.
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
  "pictures.tsx",
  "screens/ChatScreen.tsx",
  "screens/ChatsTab.tsx",
);
await stop();
const h = React.createElement;
const win = dom.win;
let stopNavigation;
let mounted;
after(() => dom.close());
afterEach(async () => {
  await dom.settle(100);
  stopNavigation?.();
  await mounted?.unmount().catch(() => {});
  mounted = undefined;
  dom.document.body.replaceChildren();
});

function systemHistory() {
  const stack = [];
  win.history.pushState = new Proxy(win.history.pushState, {
    apply(target, self, args) {
      stack.push(win.history.state);
      return Reflect.apply(target, self, args);
    },
  });
  win.history.back = () => {
    const state = stack.pop() ?? { tab: "chats", depth: 0 };
    setTimeout(() => {
      win.history.replaceState(state, "");
      win.dispatchEvent(new win.PopStateEvent("popstate", { state }));
    }, 0);
  };
}
async function open(client, state) {
  win.jaiPhoneBoot = { state: "ready" };
  win.history.replaceState(state, "");
  stopNavigation = ui.startNavigation();
  systemHistory();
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
  assert.fail(`the screen did not reach ${what}: ${dom.document.body.textContent.slice(0, 240)}`);
}
const text = () => dom.document.body.textContent;
const doc = () => dom.document.body;
const button = (name) =>
  [...doc().querySelectorAll("button")].find(
    (b) =>
      b.textContent.trim() === name ||
      b.getAttribute("aria-label") === name ||
      b.querySelector('[data-slot="item-title"]')?.textContent.trim() === name,
  );
const calls = (client, name) => client.calls.filter(([n]) => n === name);

const CHAT = { tab: "chats", page: "chat", chatId: "1", depth: 1 };
const routes = [
  { id: "codex:gpt-6.3-astra", provider: "codex", model: "gpt-6.3-astra", displayName: "GPT 6.3" },
];

/** A chat whose draft pictures are the test's own: add and remove change them, as the engine would. */
function world(extra = {}) {
  const state = { drafts: [], sent: [] };
  const holder = {};
  const base = chat("1", "Weekend in Istanbul", [message("m1", "user", "Plan the weekend.")]);
  const client = fakeClient({
    summaries: [summary("1", "Weekend in Istanbul")],
    layout: { folders: [], items: { "": ["1"] } },
    routes,
    providers: [{ id: "chatgpt", status: "connected" }],
    chats: { 1: base },
    overrides: {
      getChat: async () => ({
        ...base,
        messages: [...base.messages, ...state.sent],
        draftAttachments: state.drafts,
      }),
      addAttachmentBytes: async (_id, payload) => {
        if (state.refuse) throw new Error(state.refuse);
        const summary = {
          id: `a${state.drafts.length + 1}`,
          kind: "image",
          filename: payload.filename,
          mimeType: payload.mimeTypeHint ?? "image/jpeg",
          byteSize: state.stored ?? payload.bytes.byteLength,
          estimatedTokens: 10,
          status: "ready",
        };
        state.drafts = [...state.drafts, summary];
        return summary;
      },
      removeAttachment: async (_id, attachmentId) => {
        state.drafts = state.drafts.filter((a) => a.id !== attachmentId);
        return { ...base, draftAttachments: state.drafts };
      },
      send: async (_id, words, _route, options) => {
        state.sent = [
          message("m2", "user", words, {
            attachments: state.drafts.filter((a) => options?.attachmentIds?.includes(a.id)),
          }),
        ];
        state.drafts = [];
        // The engine tells the screens the message was taken, with the chat as it now is.
        holder.client.emit({
          kind: "chat",
          event: {
            chatId: "1",
            type: "started",
            chat: {
              ...base,
              messages: [...base.messages, ...state.sent],
              draftAttachments: [],
            },
          },
        });
      },
      previewAttachment: async () => ({
        mimeType: "image/jpeg",
        bytes: Uint8Array.of(1, 2, 3),
      }),
      ...extra,
    },
  });
  holder.client = client;
  return { client, state };
}

/** Picks files the way the web view's chooser hands them over: through the input's `files`, then a change event. */
async function pick(input, ...files) {
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await dom.run(() => input.dispatchEvent(new win.Event("change", { bubbles: true })));
}
const file = (name, size, type = "image/jpeg") => {
  const bytes = new Uint8Array(size).fill(7);
  return new win.File([bytes], name, { type });
};
const inputs = () => [...doc().querySelectorAll('input[type="file"]')];

test("Add opens the menu; Photo library opens the chooser, Take a photo the camera's (an input with capture)", async () => {
  const { client } = world();
  const view = await open(client, CHAT);
  const [library, camera] = inputs();
  assert.equal(library.accept, "image/*");
  assert.equal(library.multiple, true);
  assert.equal(camera.getAttribute("capture"), "environment");
  const opened = [];
  library.click = () => opened.push("library");
  camera.click = () => opened.push("camera");
  await dom.click(button("Add"));
  await until(() => button("Photo library"), "the menu");
  assert.equal(win.history.state.sheet, "add");
  await dom.click(button("Photo library"));
  assert.deepEqual(opened, ["library"]);
  await until(() => win.history.state.sheet === undefined, "the sheet closed");
  await dom.click(button("Add"));
  await until(() => button("Take a photo"));
  await dom.click(button("Take a photo"));
  assert.deepEqual(opened, ["library", "camera"]);
  assert.ok(view);
});

test("a picked picture is read, added to the draft with its name and type, and shown with its size; Send is on without words and sends its id", async () => {
  const { client, state } = world();
  await open(client, CHAT);
  assert.equal(button("Send message").disabled, true, "nothing to send yet");
  await pick(inputs()[0], file("IMG_2041.jpg", 1200));
  await until(
    () => /IMG_2041\.jpg/.test(text()) && /1\.2 KB|1 KB|1200 B/.test(text()),
    "the strip",
  );
  const added = calls(client, "addAttachmentBytes")[0];
  assert.equal(added[1], "1");
  assert.equal(added[2].filename, "IMG_2041.jpg");
  assert.equal(added[2].mimeTypeHint, "image/jpeg");
  assert.ok(added[2].bytes instanceof Uint8Array);
  assert.equal(added[2].bytes.byteLength, 1200);
  assert.equal(button("Send message").disabled, false, "pictures alone can be sent");
  await dom.click(button("Send message"));
  await until(() => calls(client, "send").length === 1, "the send");
  const sent = calls(client, "send")[0];
  assert.equal(sent[2], "");
  assert.deepEqual(sent[4], { attachmentIds: ["a1"] });
  await until(
    () =>
      !/IMG_2041\.jpg/.test(
        doc().querySelector('[aria-label="Pictures to send"]')?.textContent ?? "",
      ),
    "the strip cleared",
  );
  assert.equal(state.drafts.length, 0);
});

test("a picture the engine made smaller says so with the file's own size, and more than one can be picked", async () => {
  const { client, state } = world();
  state.stored = 900_000;
  await open(client, CHAT);
  await pick(inputs()[0], file("big.jpg", 3_800_000), file("two.jpg", 900_000));
  await until(
    () => /3\.8 MB, made smaller/.test(text()) && /two\.jpg/.test(text()),
    "both in the strip",
  );
  assert.equal(calls(client, "addAttachmentBytes").length, 2);
  assert.doesNotMatch(text(), /900 KB, made smaller|0\.9 MB, made smaller/);
});

test("a big file shows 'Making it smaller…' while the host works, and Send waits for it", async () => {
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  const { client } = world({
    addAttachmentBytes: async (_id, payload) => {
      await held;
      return {
        id: "a1",
        kind: "image",
        filename: payload.filename,
        mimeType: "image/jpeg",
        byteSize: 500_000,
        estimatedTokens: 1,
        status: "ready",
      };
    },
  });
  await open(client, CHAT);
  await pick(inputs()[0], file("huge.jpg", 4_000_000));
  await until(() => /Making it smaller…/.test(text()), "the busy line");
  assert.equal(button("Send message").disabled, true, "Send waits for the picture");
  assert.equal(button("Remove huge.jpg").disabled, true, "nothing to remove yet");
  await dom.run(() => finish());
});

test("a refused picture shows its name and the engine's sentence, the others stay, and OK dismisses it", async () => {
  const { client, state } = world();
  await open(client, CHAT);
  await pick(inputs()[0], file("ok.jpg", 100));
  await until(() => /ok\.jpg/.test(text()));
  state.refuse = "Unsupported image format.";
  await pick(inputs()[0], file("IMG_2044.heic", 100, "image/heic"));
  await until(() => /IMG_2044\.heic couldn’t be attached/.test(text()), "the refusal");
  assert.match(text(), /Unsupported image format\./);
  assert.match(text(), /ok\.jpg/, "the other picture stays");
  await dom.click(button("OK"));
  await until(() => !/couldn’t be attached/.test(text()), "dismissed");
});

test("Remove takes a picture off the draft through the host", async () => {
  const { client, state } = world();
  await open(client, CHAT);
  await pick(inputs()[0], file("a.jpg", 100));
  await until(() => button("Remove a.jpg"));
  await dom.click(button("Remove a.jpg"));
  await until(() => calls(client, "removeAttachment").length === 1, "the call");
  assert.deepEqual(calls(client, "removeAttachment")[0], ["removeAttachment", "1", "a1"]);
  await until(() => !button("Remove a.jpg"), "gone from the strip");
  assert.equal(state.drafts.length, 0);
});

test("words with pictures go together, and a sent message draws its pictures from their thumbs", async () => {
  const { client } = world();
  await open(client, CHAT);
  await pick(inputs()[0], file("ferry.jpg", 100));
  await until(() => button("Remove ferry.jpg"));
  await dom.type(doc().querySelector("textarea"), "Which ferry is this?");
  await dom.click(button("Send message"));
  await until(() => calls(client, "send").length === 1);
  assert.equal(calls(client, "send")[0][2], "Which ferry is this?");
  assert.deepEqual(calls(client, "send")[0][4], { attachmentIds: ["a1"] });
  await until(() => doc().querySelector('img[alt="ferry.jpg"]'), "the sent picture");
  assert.deepEqual(calls(client, "previewAttachment").at(-1).slice(1), ["1", "a1", "thumb"]);
  assert.match(doc().querySelector('img[alt="ferry.jpg"]').getAttribute("src"), /^blob:/);
});

test("a message of pictures alone is a bubble of pictures, with no empty text line", async () => {
  const withPictures = message("m2", "user", "", {
    attachments: [
      {
        id: "p1",
        kind: "image",
        filename: "one.jpg",
        mimeType: "image/jpeg",
        byteSize: 1,
        estimatedTokens: 1,
        status: "ready",
      },
      {
        id: "p2",
        kind: "image",
        filename: "two.jpg",
        mimeType: "image/jpeg",
        byteSize: 1,
        estimatedTokens: 1,
        status: "ready",
      },
    ],
  });
  const client = fakeClient({
    summaries: [summary("1", "Weekend in Istanbul")],
    layout: { folders: [], items: { "": ["1"] } },
    routes,
    providers: [{ id: "chatgpt", status: "connected" }],
    chats: { 1: chat("1", "Weekend in Istanbul", [withPictures]) },
    overrides: {
      previewAttachment: async () => ({ mimeType: "image/jpeg", bytes: Uint8Array.of(1) }),
    },
  });
  await open(client, CHAT);
  await until(
    () => doc().querySelector('img[alt="one.jpg"]') && doc().querySelector('img[alt="two.jpg"]'),
    "both pictures",
  );
});

test("on a new chat Add is off, with its reason in a line under the box", async () => {
  const client = fakeClient({ routes, providers: [{ id: "chatgpt", status: "connected" }] });
  await open(client, { tab: "chats", page: "new-chat", depth: 1 });
  await until(() => doc().querySelector("textarea"), "the box");
  assert.equal(button("Add").disabled, true);
  assert.match(text(), /Pictures can be added once the chat has started\./);
  assert.equal(button("Add").getAttribute("aria-describedby"), "add-off");
});

test("an add whose draft re-read fails is not shown as a failed picture", async () => {
  let failReads = false;
  const base = chat("1", "Weekend in Istanbul", [message("m1", "user", "Plan the weekend.")]);
  const { client } = world({
    getChat: async () => {
      if (failReads) throw new Error("The chat could not be read.");
      return base;
    },
  });
  await open(client, CHAT);
  failReads = true;
  await pick(inputs()[0], file("kept.jpg", 100));
  await until(() => calls(client, "addAttachmentBytes").length === 1, "the add");
  await dom.settle(100);
  assert.doesNotMatch(text(), /couldn’t be attached/);
});
