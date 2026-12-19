import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_AUDIO_CHUNK_BYTES,
  MAX_DICTATION_MS,
  STOP_GRACE_MS,
  createDictation,
  registerDictationIpc,
} from "../src/speech.ts";

// Dictation in main (speech.ts) over a fake helper: who may call, the start answers, audio forwarding, stop with the last words,
// the kill when the helper hangs, the time limit, a crash, and cancel on window close. Nothing here runs the Swift helper.

const trustedFrame = {
  url: "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html",
};
const strangers = {
  "another contents": () => ({ sender: {}, senderFrame: trustedFrame }),
  "a frame inside the page": (main) => ({ sender: main, senderFrame: { url: trustedFrame.url } }),
};

function fakeListener() {
  const listener = {
    written: [],
    ended: 0,
    killed: 0,
    messageListeners: [],
    exitListeners: [],
    write: (chunk) => listener.written.push(chunk),
    end: () => listener.ended++,
    kill: () => listener.killed++,
    onMessage: (fn) => listener.messageListeners.push(fn),
    onExit: (fn) => listener.exitListeners.push(fn),
    say: (message) => listener.messageListeners.forEach((fn) => fn(message)),
    exit: (code) => listener.exitListeners.forEach((fn) => fn(code)),
  };
  return listener;
}

function setup({
  prepared = true,
  check = { type: "ok" },
  install = async () => ({ type: "installed" }),
} = {}) {
  const sent = [];
  const main = {
    mainFrame: trustedFrame,
    isDestroyed: () => false,
    send: (channel, event) => sent.push([channel, event]),
  };
  const listeners = [];
  const timers = [];
  const helper = {
    prepare: async () => prepared,
    check: async () => check,
    install,
    listen: (locale) => {
      assert.equal(locale, "en-US");
      const listener = fakeListener();
      listeners.push(listener);
      return listener;
    },
  };
  const dictation = createDictation({
    helper,
    mainContents: () => main,
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
  });
  const trusted = { sender: main, senderFrame: trustedFrame };
  const events = () =>
    sent.filter(([channel]) => channel === "jai:dictation-event").map(([, e]) => e);
  return { dictation, main, trusted, listeners, timers, events };
}

test("only the main window's own page may start, stop or install", async () => {
  const { dictation, main } = setup();
  for (const [name, make] of Object.entries(strangers)) {
    const event = make(main);
    await assert.rejects(() => dictation.handle["jai:dictation-start"](event), /Not allowed/, name);
    await assert.rejects(() => dictation.handle["jai:dictation-stop"](event, "x"), /Not allowed/);
    await assert.rejects(() => dictation.handle["jai:dictation-install"](event), /Not allowed/);
  }
});

test("start answers unavailable, asset-needed, unsupported or failed without listening", async () => {
  for (const [options, status] of [
    [{ prepared: false }, "unavailable"],
    [{ check: { type: "asset-needed" } }, "asset-needed"],
    [{ check: { type: "unsupported" } }, "unsupported"],
    [{ check: { type: "unavailable" } }, "unavailable"],
    [{ check: { type: "error", message: "x" } }, "failed"],
  ]) {
    const { dictation, trusted, listeners } = setup(options);
    assert.deepEqual(await dictation.handle["jai:dictation-start"](trusted), { status }, status);
    assert.equal(listeners.length, 0);
  }
});

test("a dictation forwards audio and text, and stop delivers the last words then done", async () => {
  const { dictation, trusted, listeners, events, timers } = setup();
  const started = await dictation.handle["jai:dictation-start"](trusted);
  assert.equal(started.status, "started");
  const id = started.sessionId;
  const [listener] = listeners;
  assert.equal(timers[0].ms, MAX_DICTATION_MS);

  dictation.onAudio(trusted, id, new Uint8Array(3200));
  dictation.onAudio(trusted, "another", new Uint8Array(3200));
  dictation.onAudio(trusted, id, new Uint8Array(3));
  dictation.onAudio(trusted, id, new Uint8Array(MAX_AUDIO_CHUNK_BYTES + 2));
  dictation.onAudio(trusted, id, "not audio");
  dictation.onAudio({ sender: {}, senderFrame: trustedFrame }, id, new Uint8Array(2));
  assert.equal(listener.written.length, 1, "only the one good chunk is written");

  listener.say({ type: "ready" });
  listener.say({ type: "text", final: "", partial: "send the" });
  assert.equal(await dictation.handle["jai:dictation-stop"](trusted, "another"), "none");
  assert.equal(await dictation.handle["jai:dictation-stop"](trusted, id), "stopping");
  assert.equal(listener.ended, 1);
  dictation.onAudio(trusted, id, new Uint8Array(2));
  assert.equal(listener.written.length, 1, "no audio after stop");
  const grace = timers.at(-1);
  assert.equal(grace.ms, STOP_GRACE_MS);
  listener.say({ type: "text", final: "Send the notes", partial: "" });
  listener.say({ type: "done" });
  assert.deepEqual(
    events().map((e) => [e.type, e.final ?? null]),
    [
      ["ready", null],
      ["text", ""],
      ["text", "Send the notes"],
      ["done", null],
    ],
  );
  assert.ok(events().every((e) => e.sessionId === id));
  assert.equal(grace.cleared, true);
  assert.equal(timers[0].cleared, true);
  assert.equal(dictation.current(), null);
});

test("a helper that does not finish after stop is killed and the window told", async () => {
  const { dictation, trusted, listeners, events, timers } = setup();
  const { sessionId } = await dictation.handle["jai:dictation-start"](trusted);
  await dictation.handle["jai:dictation-stop"](trusted, sessionId);
  timers.at(-1).run();
  assert.equal(listeners[0].killed, 1);
  assert.deepEqual(events().at(-1), { sessionId, type: "error", code: "timeout" });
  assert.equal(dictation.current(), null);
});

test("the time limit ends the dictation", async () => {
  const { dictation, trusted, listeners, timers } = setup();
  await dictation.handle["jai:dictation-start"](trusted);
  timers[0].run();
  assert.equal(listeners[0].ended, 1);
});

test("a helper crash or error is a failed event, and the dictation is gone", async () => {
  for (const crash of [(l) => l.exit(1), (l) => l.say({ type: "error", message: "x" })]) {
    const { dictation, trusted, listeners, events } = setup();
    const { sessionId } = await dictation.handle["jai:dictation-start"](trusted);
    crash(listeners[0]);
    assert.deepEqual(events().at(-1), { sessionId, type: "error", code: "failed" });
    assert.equal(dictation.current(), null);
    assert.equal(listeners[0].killed, 1);
  }
});

test("a second start replaces the first, and cancel kills what runs", async () => {
  const { dictation, trusted, listeners } = setup();
  const first = await dictation.handle["jai:dictation-start"](trusted);
  const second = await dictation.handle["jai:dictation-start"](trusted);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(listeners[0].killed, 1);
  assert.equal(dictation.current(), second.sessionId);
  dictation.cancel();
  assert.equal(listeners[1].killed, 1);
  assert.equal(dictation.current(), null);
});

test("install reports progress, answers installed, failed or cancelled, and runs one at a time", async () => {
  const ok = setup({
    install: async (_locale, { onProgress }) => {
      onProgress(0.25);
      onProgress(1);
      return { type: "installed" };
    },
  });
  assert.equal(await ok.dictation.handle["jai:dictation-install"](ok.trusted), "installed");
  assert.deepEqual(
    ok.events().map((e) => [e.sessionId, e.type, e.fraction]),
    [
      ["install", "progress", 0.25],
      ["install", "progress", 1],
    ],
  );
  const bad = setup({ install: async () => ({ type: "error", message: "network" }) });
  assert.equal(await bad.dictation.handle["jai:dictation-install"](bad.trusted), "failed");

  let release;
  const slow = setup({
    install: (_locale, { signal }) =>
      new Promise((resolve) => {
        release = resolve;
        signal.addEventListener("abort", () => resolve({ type: "error", message: "killed" }));
      }),
  });
  const first = slow.dictation.handle["jai:dictation-install"](slow.trusted);
  assert.equal(
    await slow.dictation.handle["jai:dictation-install"](slow.trusted),
    "failed",
    "one at a time",
  );
  await slow.dictation.handle["jai:dictation-install-cancel"](slow.trusted);
  assert.equal(await first, "cancelled");
  void release;
});

test("registerDictationIpc registers the three handles and the audio channel", () => {
  const { dictation } = setup();
  const handled = [];
  const listened = [];
  registerDictationIpc(
    { handle: (channel) => handled.push(channel), on: (channel) => listened.push(channel) },
    dictation,
  );
  assert.deepEqual(handled.sort(), [
    "jai:dictation-install",
    "jai:dictation-install-cancel",
    "jai:dictation-start",
    "jai:dictation-stop",
  ]);
  assert.deepEqual(listened, ["jai:dictation-audio"]);
});

test("starts run one after another: two whose checks would finish out of order both end cleanly, the first with done", async () => {
  const gates = [];
  const { trusted } = setup();
  const sent = [];
  const main = {
    mainFrame: trusted.senderFrame,
    isDestroyed: () => false,
    send: (_channel, event) => sent.push(event),
  };
  const listening = [];
  const ordered = createDictation({
    helper: {
      prepare: async () => true,
      check: () => new Promise((resolve) => gates.push(resolve)),
      install: async () => ({ type: "installed" }),
      listen: () => {
        const listener = fakeListener();
        listening.push(listener);
        return listener;
      },
    },
    mainContents: () => main,
  });
  const caller = { sender: main, senderFrame: trusted.senderFrame };
  const first = ordered.handle["jai:dictation-start"](caller);
  const second = ordered.handle["jai:dictation-start"](caller);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(gates.length, 1, "the second check waits for the first start");
  gates[0]({ type: "ok" });
  const a = await first;
  await new Promise((resolve) => setTimeout(resolve, 5));
  gates[1]({ type: "ok" });
  const b = await second;
  assert.equal(listening[0].killed, 1);
  assert.deepEqual(
    sent,
    [{ sessionId: a.sessionId, type: "done" }],
    "the replaced one is told it ended",
  );
  assert.equal(ordered.current(), b.sessionId);
  assert.equal(await ordered.handle["jai:dictation-stop"](caller, b.sessionId), "stopping");
  ordered.cancel();
});

test("a start whose page went (cancel) while its check ran spawns nothing", async () => {
  let pass;
  const listening = [];
  const main = {
    mainFrame: { url: "file:///x/renderer.html" },
    isDestroyed: () => false,
    send() {},
  };
  const caller = { sender: main, senderFrame: main.mainFrame };
  const dictation = createDictation({
    helper: {
      prepare: async () => true,
      check: () => new Promise((resolve) => (pass = resolve)),
      install: async () => ({ type: "installed" }),
      listen: () => {
        const listener = fakeListener();
        listening.push(listener);
        return listener;
      },
    },
    mainContents: () => main,
  });
  const started = dictation.handle["jai:dictation-start"](caller);
  const queued = dictation.handle["jai:dictation-start"](caller);
  await new Promise((resolve) => setTimeout(resolve, 5));
  dictation.cancel();
  pass({ type: "ok" });
  assert.deepEqual(await started, { status: "failed" });
  assert.deepEqual(await queued, { status: "failed" });
  assert.equal(listening.length, 0, "no helper process was started");
  assert.equal(dictation.current(), null);
});
