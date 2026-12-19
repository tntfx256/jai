import test from "node:test";
import assert from "node:assert/strict";
import { createScreenIpc, registerScreenIpc } from "../src/screen-ipc.ts";

// The composer's Attach screen and the menu's Ask About This Screen (screen-ipc.ts) over fakes of the capture and the engine: who may call,
// where JAI is while the picture is taken, what the chat gets, and that nothing is attached late. Nothing here touches the screen.

const trustedFrame = {
  url: "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html",
};
const main = { mainFrame: trustedFrame, isDestroyed: () => false };
const trusted = { sender: main, senderFrame: trustedFrame };
const strangers = [
  { sender: {}, senderFrame: trustedFrame },
  { sender: main, senderFrame: { url: trustedFrame.url } },
  { sender: main, senderFrame: null },
];
const display = { id: 1, size: { width: 1440, height: 900 }, scaleFactor: 2 };
const other = { id: 2, size: { width: 1920, height: 1080 }, scaleFactor: 1 };
const shot = {
  kind: "ok",
  png: new Uint8Array([137, 80, 78, 71]),
  width: 2048,
  height: 1280,
  at: new Date(2026, 11, 9, 14, 2),
};

function setup({
  visible = false,
  outcomes = [shot],
  requested = { kind: "needs-access" },
  addFails = false,
} = {}) {
  const log = [];
  const queue = [...outcomes];
  const gate = { release: null };
  const f = {
    log,
    attached: [],
    capture: {
      capture: async (shown, options = {}) => {
        log.push(["capture", shown.id, Boolean(options.aside)]);
        const restore = options.aside ? await options.aside() : undefined;
        f.slow = options.onSlow;
        try {
          if (gate.wait)
            await new Promise((resolve) => {
              gate.release = resolve;
              options.signal?.addEventListener("abort", () => resolve());
            });
          // An abort ends the wait at once, as the module does, and brings the window back.
          if (options.signal?.aborted) return { kind: "failed" };
          return queue.length > 1 ? queue.shift() : queue[0];
        } finally {
          restore?.();
        }
      },
      requestAccess: async () => {
        log.push(["requestAccess"]);
        return requested;
      },
    },
    engine: {
      addDraftAttachment: async (chatId, input) => {
        if (addFails) throw new Error("secret: /Users/someone");
        f.attached.push([chatId, input.filename, input.mimeTypeHint, [...input.bytes]]);
        return { id: `att-${f.attached.length}`, filename: input.filename };
      },
    },
    mainContents: () => main,
    windowDisplay: () => display,
    pointerDisplay: () => other,
    windowVisible: () => visible,
    stepAside: async () => {
      log.push(["aside"]);
      return () => log.push(["back"]);
    },
    show: () => log.push(["show"]),
    poke: () => log.push(["poke"]),
    wait: async (ms) => void log.push(["wait", ms]),
  };
  f.gate = gate;
  f.ipc = createScreenIpc(f);
  return f;
}
const handle = (f, name, ...args) => f.ipc.handle[name](trusted, ...args);

test("the channels are the four and nothing more, and only the main window's own page may call them", async () => {
  const f = setup();
  const names = [
    "jai:screen-attach",
    "jai:screen-cancel",
    "jai:screen-pending",
    "jai:screen-attach-pending",
  ];
  assert.deepEqual(Object.keys(f.ipc.handle).sort(), [...names].sort());
  for (const event of strangers)
    for (const name of names)
      await assert.rejects(async () => f.ipc.handle[name](event, "chat-1"), /Not allowed/);
  assert.deepEqual(f.log, [], "nothing was captured for a stranger");
  assert.deepEqual(f.attached, []);
});

test("composer path: the picture of the display JAI is on is added to the chat of the press, named by its time, as a PNG", async () => {
  const f = setup();
  const reply = await handle(f, "jai:screen-attach", "chat-1");
  assert.equal(reply.kind, "ok");
  assert.equal(reply.attachment.filename, "Screen 14.02.png");
  assert.deepEqual(f.attached, [["chat-1", "Screen 14.02.png", "image/png", [137, 80, 78, 71]]]);
  assert.deepEqual(
    f.log,
    [["capture", 1, false]],
    "the window's display; JAI was not on screen, so nothing steps aside",
  );
});

test("composer path: JAI steps aside for the picture when it is on screen, and is back before the picture is added", async () => {
  const f = setup({ visible: true });
  await handle(f, "jai:screen-attach", "chat-1");
  assert.deepEqual(f.log, [["capture", 1, true], ["aside"], ["back"]]);
  assert.equal(f.attached.length, 1);
});

test("composer path: access off asks macOS and reports its code; nothing is attached", async () => {
  for (const requested of [
    { kind: "needs-access" },
    { kind: "needs-reopen" },
    { kind: "failed" },
  ]) {
    const f = setup({ outcomes: [{ kind: "needs-access" }], requested });
    assert.deepEqual(await handle(f, "jai:screen-attach", "chat-1"), { kind: requested.kind });
    assert.deepEqual(f.log, [["capture", 1, false], ["requestAccess"]]);
    assert.deepEqual(f.attached, []);
  }
});

test("composer path: needs-reopen is not asked again; a failed capture is a code, and so is a chat that cannot take the picture", async () => {
  const reopen = setup({ outcomes: [{ kind: "needs-reopen" }] });
  assert.deepEqual(await handle(reopen, "jai:screen-attach", "c"), { kind: "needs-reopen" });
  assert.deepEqual(reopen.log, [["capture", 1, false]]);
  const failed = setup({ outcomes: [{ kind: "failed" }] });
  assert.deepEqual(await handle(failed, "jai:screen-attach", "c"), { kind: "failed" });
  const chatGone = setup({ addFails: true });
  assert.deepEqual(await handle(chatGone, "jai:screen-attach", "c"), { kind: "failed" });
});

test("composer path: the chat id is checked, and one press at a time", async () => {
  const f = setup();
  for (const bad of [undefined, "", 7, "a\nb", "x".repeat(300)])
    await assert.rejects(async () => handle(f, "jai:screen-attach", bad), /Invalid chatId/);
  f.gate.wait = true;
  const first = handle(f, "jai:screen-attach", "chat-1");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await handle(f, "jai:screen-attach", "chat-2"), { kind: "busy" });
  f.gate.release();
  assert.equal((await first).kind, "ok");
  assert.deepEqual(
    f.attached.map((a) => a[0]),
    ["chat-1"],
  );
});

test("Cancel drops the press that waits: its picture is never added, even when it arrives, and a new press is not busy", async () => {
  const f = setup();
  f.gate.wait = true;
  const first = handle(f, "jai:screen-attach", "chat-1");
  await new Promise((r) => setImmediate(r));
  handle(f, "jai:screen-cancel");
  f.gate.wait = false;
  const second = await handle(f, "jai:screen-attach", "chat-1");
  assert.equal(second.kind, "ok", "not busy after Cancel");
  f.gate.release();
  assert.deepEqual(await first, { kind: "cancelled" });
  assert.equal(f.attached.length, 1, "only the second press's picture");
});

test("menu path: the picture is taken on the display the pointer is on BEFORE JAI is shown, then the page is told", async () => {
  const f = setup();
  await f.ipc.ask();
  assert.deepEqual(f.log, [["wait", 150], ["capture", 2, false], ["show"], ["poke"]]);
  assert.deepEqual(f.attached, [], "nothing is in a chat yet");
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "ok" });
  assert.equal(
    handle(f, "jai:screen-pending"),
    null,
    "a second look finds nothing: the page asks when poked and when it starts",
  );
  const reply = await handle(f, "jai:screen-attach-pending", "new-chat");
  assert.equal(reply.kind, "ok");
  assert.deepEqual(f.attached, [["new-chat", "Screen 14.02.png", "image/png", [137, 80, 78, 71]]]);
  assert.deepEqual(
    await handle(f, "jai:screen-attach-pending", "again"),
    { kind: "failed" },
    "a picture goes into one chat",
  );
});

test("menu path with JAI already on screen: it steps aside as on the composer path, and is back before it is shown again", async () => {
  const f = setup({ visible: true });
  await f.ipc.ask();
  assert.deepEqual(f.log, [["capture", 2, true], ["aside"], ["back"], ["show"], ["poke"]]);
});

test("menu path with access off: nothing is taken and macOS is not asked; JAI opens and the page gets the code once", async () => {
  for (const kind of ["needs-access", "needs-reopen", "failed"]) {
    const f = setup({ outcomes: [{ kind }] });
    await f.ipc.ask();
    assert.deepEqual(f.log, [["wait", 150], ["capture", 2, false], ["show"], ["poke"]]);
    assert.deepEqual(handle(f, "jai:screen-pending"), { kind });
    assert.equal(handle(f, "jai:screen-pending"), null);
    assert.deepEqual(await handle(f, "jai:screen-attach-pending", "c"), { kind: "failed" });
    assert.deepEqual(f.attached, []);
  }
});

test("menu path: a second choice while the first waits does nothing; a new picture replaces one that was never taken", async () => {
  const f = setup();
  f.gate.wait = true;
  const first = f.ipc.ask();
  await new Promise((r) => setImmediate(r));
  await f.ipc.ask();
  assert.deepEqual(f.log.filter((e) => e[0] === "capture").length, 1);
  f.gate.release();
  await first;
  f.gate.wait = false;
  await f.ipc.ask();
  assert.deepEqual(
    handle(f, "jai:screen-pending"),
    { kind: "ok" },
    "told again for the new picture",
  );
});

test("registration puts every channel on ipcMain", async () => {
  const f = setup();
  const registered = new Map();
  registerScreenIpc({ handle: (channel, fn) => registered.set(channel, fn) }, f.ipc);
  assert.deepEqual([...registered.keys()].sort(), Object.keys(f.ipc.handle).sort());
  assert.deepEqual(await registered.get("jai:screen-pending")(trusted), null);
});

test("menu path: the icon's menu gets a moment to fade out before the picture, unless JAI is on screen (the step-aside takes longer)", async () => {
  const away = setup();
  await away.ipc.ask();
  assert.deepEqual(away.log.slice(0, 2), [
    ["wait", 150],
    ["capture", 2, false],
  ]);
  const onScreen = setup({ visible: true });
  await onScreen.ipc.ask();
  assert.equal(
    onScreen.log.some((entry) => entry[0] === "wait"),
    false,
  );
});

test("menu path: a picture that macOS holds back shows JAI at the short timer, as waiting; the picture goes to that chat when it comes", async () => {
  const f = setup();
  f.gate.wait = true;
  const asked = f.ipc.ask();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    f.log,
    [
      ["wait", 150],
      ["capture", 2, false],
    ],
    "not shown yet: the picture comes first",
  );
  f.slow();
  assert.deepEqual(f.log.slice(2), [["show"], ["poke"]]);
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "waiting" });
  assert.equal(handle(f, "jai:screen-pending"), null, "told once");
  f.gate.release();
  await asked;
  assert.deepEqual(f.log.slice(4), [["show"], ["poke"]], "told again when it is there");
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "ok" });
  const reply = await handle(f, "jai:screen-attach-pending", "the-waiting-chat");
  assert.equal(reply.kind, "ok");
  assert.deepEqual(
    f.attached.map((a) => a[0]),
    ["the-waiting-chat"],
  );
});

test("menu path: a picture that never comes ends as the code the module gives, in the same chat", async () => {
  const f = setup({ outcomes: [{ kind: "failed" }] });
  f.gate.wait = true;
  const asked = f.ipc.ask();
  await new Promise((r) => setImmediate(r));
  f.slow();
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "waiting" });
  f.gate.release();
  await asked;
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "failed" });
});

test("Cancel on the waiting menu path aborts the capture, brings JAI's window back, and nothing is shown, told or attached afterwards", async () => {
  const f = setup({ visible: true });
  f.gate.wait = true;
  const asked = f.ipc.ask();
  await new Promise((r) => setImmediate(r));
  f.slow();
  handle(f, "jai:screen-pending");
  const before = f.log.length;
  handle(f, "jai:screen-cancel");
  await asked;
  assert.deepEqual(f.log.slice(before), [["back"]], "the window is back, and that is all");
  assert.equal(handle(f, "jai:screen-pending"), null);
  assert.deepEqual(await handle(f, "jai:screen-attach-pending", "c"), { kind: "failed" });
  assert.deepEqual(f.attached, []);
  // And a new choice is not held up by the one that was cancelled.
  f.gate.wait = false;
  await f.ipc.ask();
  assert.deepEqual(handle(f, "jai:screen-pending"), { kind: "ok" });
});

test("Cancel on the composer path aborts the capture at once, which brings JAI's window back, and the picture is never added", async () => {
  const f = setup({ visible: true });
  f.gate.wait = true;
  const first = handle(f, "jai:screen-attach", "chat-1");
  await new Promise((r) => setImmediate(r));
  assert.equal(
    f.log.some((entry) => entry[0] === "back"),
    false,
    "away while it waits",
  );
  handle(f, "jai:screen-cancel");
  assert.deepEqual(await first, { kind: "cancelled" });
  assert.equal(f.log.filter((entry) => entry[0] === "back").length, 1);
  assert.deepEqual(f.attached, []);
});
