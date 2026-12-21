import test from "node:test";
import assert from "node:assert/strict";
import { createCdpSession } from "../src/browser-cdp.ts";
import { deviceShape } from "../src/browser-devices.ts";
import { CLOSED_BY_USER } from "../src/browser-port.ts";
import { createRefTable, renderSnapshot } from "../src/browser-snapshot.ts";
import { fakeClock } from "./fixtures/fake-clock.mjs";
import { NEXT, fakeDebugger, loadCapture } from "./fixtures/fake-debugger.mjs";

const attached = async (options = {}, debuggerOptions = {}) => {
  const clock = fakeClock();
  const dbg = fakeDebugger(debuggerOptions);
  const closed = [];
  const session = createCdpSession(dbg, {
    clock,
    onClosed: (reason) => closed.push(reason),
    ...options,
  });
  await session.attach();
  return { clock, dbg, session, closed };
};

test("attach enables Page, DOM, Network and Accessibility, and never Runtime", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("form") });
  assert.equal(dbg.attachedCount, 1);
  assert.deepEqual(dbg.methods(), [
    "Page.enable",
    "DOM.enable",
    "Network.enable",
    "Accessibility.enable",
    "Page.setInterceptFileChooserDialog",
    "Page.addScriptToEvaluateOnNewDocument",
    "Emulation.setFocusEmulationEnabled",
    "Target.setAutoAttach",
    "Page.getFrameTree",
  ]);
  const autoAttach = dbg.commands.find((c) => c.method === "Target.setAutoAttach");
  // Every target starts paused, so a frame is set up before its first script.
  assert.deepEqual(autoAttach.params, {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  assert.ok(!dbg.methods().includes("Runtime.enable"));
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
const methodsOf = (dbg, sessionId) =>
  dbg.commands.filter((c) => c.sessionId === sessionId).map((c) => c.method);
const SETUP = [
  "Network.enable",
  "Page.enable",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.setInterceptFileChooserDialog",
  "Target.setAutoAttach",
  "Runtime.runIfWaitingForDebugger",
];

test("a cross-site frame's session is set up with the network first, resumed in the same turn, and finished after the resume; never Runtime.enable", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  await flush();
  assert.deepEqual(methodsOf(dbg, "sf2"), [
    ...SETUP,
    "DOM.enable",
    "Accessibility.enable",
    "Emulation.setFocusEmulationEnabled",
  ]);
  const own = (method) => dbg.commands.find((c) => c.sessionId === "sf2" && c.method === method);
  assert.equal(own("Page.addScriptToEvaluateOnNewDocument").params.runImmediately, true);
  assert.match(own("Page.addScriptToEvaluateOnNewDocument").params.source, /print/);
  assert.deepEqual(own("Page.setInterceptFileChooserDialog").params, { enabled: true });
  // The frames inside it start paused as well.
  assert.deepEqual(own("Target.setAutoAttach").params, {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  assert.ok(!dbg.commands.some((c) => c.method === "Runtime.enable"), "Runtime.enable was sent");
});

test("nothing is sent from inside the announcement of a target: a command there would be lost, or crash the app", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W", type: "worker" },
  });
  // Right after the announcement the targets have been sent nothing at all.
  assert.deepEqual(
    dbg.commands.filter((c) => c.sessionId === "sf2" || c.sessionId === "w1"),
    [],
  );
  assert.equal(dbg.commands.filter((c) => c.method === "Target.detachFromTarget").length, 0);
  await flush();
  await flush();
  assert.deepEqual(dbg.reentrant, []);
  assert.ok(methodsOf(dbg, "sf2").length > 0 && methodsOf(dbg, "w1").length > 0);
});

test("a frame's setup and its resume are sent together: none waits for another's answer, the session keeps their order", async () => {
  // Every answer is 100 ms away: a setup that awaited one command before the next would have sent one by the time the batch is out.
  const clock = fakeClock();
  const slow = Object.fromEntries(
    [...SETUP, "DOM.enable", "Accessibility.enable"].map((m) => [m, 100]),
  );
  const dbg = fakeDebugger({ capture: loadCapture("iframe"), clock, delays: slow });
  const session = createCdpSession(dbg, { clock });
  const attaching = session.attach();
  for (let i = 0; i < 40 && !dbg.methods().includes("Page.getFrameTree"); i++)
    await clock.run(clock.sleep(100));
  await attaching;
  dbg.attachChildren();
  await flush();
  assert.deepEqual(methodsOf(dbg, "sf2"), SETUP);
  // The rest waits for the resume's answer.
  await clock.run(clock.sleep(50));
  assert.equal(
    methodsOf(dbg, "sf2").length,
    SETUP.length,
    "nothing more before the resume was answered",
  );
  await clock.run(clock.sleep(100));
  await flush();
  assert.equal(methodsOf(dbg, "sf2").length, SETUP.length + 3);
});

test("a frame is resumed whether its setup commands fail or never answer", async () => {
  const forSf2 = (what) => (_params, sessionId) => (sessionId === "sf2" ? what() : NEXT);
  const never = () => new Promise(() => {});
  const hung = await attached(
    {},
    {
      capture: loadCapture("iframe"),
      handlers: {
        "Network.enable": forSf2(never),
        "Page.addScriptToEvaluateOnNewDocument": forSf2(never),
      },
    },
  );
  hung.dbg.attachChildren();
  await flush();
  assert.deepEqual(methodsOf(hung.dbg, "sf2").slice(0, SETUP.length), SETUP, "the resume went out");

  const failing = await attached(
    {},
    {
      capture: loadCapture("iframe"),
      handlers: {
        "Page.addScriptToEvaluateOnNewDocument": forSf2(() => {
          throw new Error("no way");
        }),
        "Network.enable": forSf2(() => {
          throw new Error("also no way");
        }),
      },
    },
  );
  failing.dbg.attachChildren();
  await flush();
  await flush();
  // Resumed, and the steps after it still run; each failure is reported, once.
  const own = methodsOf(failing.dbg, "sf2");
  assert.ok(own.includes("Runtime.runIfWaitingForDebugger"));
  assert.ok(own.includes("Emulation.setFocusEmulationEnabled"));
  assert.deepEqual(failing.session.warnings(), [
    "a frame could not be set up (also no way)",
    "a frame could not be set up (no way)",
  ]);
});

test("a frame whose resume fails is reported, and its setup still finishes", async () => {
  const { dbg, session } = await attached(
    {},
    {
      capture: loadCapture("iframe"),
      handlers: {
        "Runtime.runIfWaitingForDebugger": (_params, sessionId) => {
          if (sessionId === "sf2") throw new Error("not paused");
          return NEXT;
        },
      },
    },
  );
  dbg.attachChildren();
  await flush();
  await flush();
  assert.deepEqual(session.warnings(), ["a frame could not be started (not paused)"]);
  assert.ok(methodsOf(dbg, "sf2").includes("DOM.enable"));
});

test("every target is resumed, whatever its type, and only then let go (a frame is kept)", async () => {
  const clock = fakeClock();
  const dbg = fakeDebugger({
    capture: loadCapture("iframe"),
    clock,
    delays: { "Runtime.runIfWaitingForDebugger": 100 },
  });
  const session = createCdpSession(dbg, { clock });
  const attaching = session.attach();
  await clock.run(clock.sleep(0));
  await attaching;
  const types = [
    "worker",
    "service_worker",
    "shared_worker",
    "page",
    "other",
    "something_new",
    "",
    undefined,
  ];
  types.forEach((type, i) =>
    dbg.emit("Target.attachedToTarget", {
      sessionId: `t${i}`,
      targetInfo: { targetId: `T${i}`, type },
    }),
  );
  await flush();
  for (let i = 0; i < types.length; i++)
    assert.deepEqual(
      methodsOf(dbg, `t${i}`),
      ["Runtime.runIfWaitingForDebugger"],
      `${types[i]}: only the resume`,
    );
  const detaches = () => dbg.commands.filter((c) => c.method === "Target.detachFromTarget");
  assert.equal(detaches().length, 0, "not let go before the resume was answered");
  await clock.run(clock.sleep(150));
  await flush();
  assert.deepEqual(
    detaches().map((c) => c.params.sessionId),
    types.map((_, i) => `t${i}`),
  );
  assert.ok(detaches().every((c) => c.sessionId === undefined));
  void session;
});

test("a worker is let go even when its resume fails", async () => {
  const { dbg } = await attached(
    {},
    {
      capture: loadCapture("form"),
      handlers: {
        "Runtime.runIfWaitingForDebugger": () => {
          throw new Error("not paused");
        },
      },
    },
  );
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W", type: "worker" },
  });
  await flush();
  await flush();
  assert.deepEqual(
    dbg.commands
      .filter((c) => c.method === "Target.detachFromTarget")
      .map((c) => c.params.sessionId),
    ["w1"],
  );
});

test("a frame inside a frame of another site is announced to that frame's session, starts paused, and is resumed", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  await flush();
  dbg.emit(
    "Target.attachedToTarget",
    { sessionId: "sf3", targetInfo: { targetId: "F9", type: "iframe" } },
    "sf2",
  );
  assert.deepEqual(methodsOf(dbg, "sf3"), []);
  await flush();
  assert.deepEqual(methodsOf(dbg, "sf3").slice(0, SETUP.length), SETUP);
  assert.ok(!dbg.commands.some((c) => c.method === "Target.detachFromTarget"), "a frame is kept");
  assert.deepEqual(dbg.reentrant, []);
});

test("a target that detached before its turn is sent nothing, the tab still being open", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W", type: "worker" },
  });
  dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  dbg.emit("Target.detachedFromTarget", { sessionId: "w1" });
  assert.ok(!session.isClosed());
  const before = dbg.commands.length;
  await flush();
  await flush();
  assert.equal(dbg.commands.length, before, "nothing was sent to a target that was gone");
});

test("a tab that closed before a target's turn sends it nothing", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W", type: "worker" },
  });
  session.close();
  const before = dbg.commands.length;
  await flush();
  await flush();
  assert.equal(dbg.commands.length, before, "nothing was sent to a tab that was closed");
});

test("a target that went away while its resume was out is not let go, and a frame is not finished", async () => {
  const clock = fakeClock();
  const dbg = fakeDebugger({
    capture: loadCapture("iframe"),
    clock,
    delays: { "Runtime.runIfWaitingForDebugger": 100 },
  });
  const session = createCdpSession(dbg, { clock });
  const attaching = session.attach();
  await clock.run(clock.sleep(0));
  await attaching;
  dbg.attachChildren();
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W", type: "worker" },
  });
  await flush();
  assert.ok(methodsOf(dbg, "sf2").includes("Runtime.runIfWaitingForDebugger"));
  assert.ok(methodsOf(dbg, "w1").includes("Runtime.runIfWaitingForDebugger"));
  // Both are gone before the resume is answered.
  dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  dbg.emit("Target.detachedFromTarget", { sessionId: "w1" });
  assert.ok(!session.isClosed());
  const before = dbg.commands.length;
  await clock.run(clock.sleep(150));
  await flush();
  assert.equal(dbg.commands.length, before, "nothing more was sent to either");
});

test("a worker of a frame of another site is let go on the frame's session, which announced it", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  await flush();
  // A dedicated worker of the frame of another site is announced to that frame's session; one of the page, to the page's own.
  dbg.emit(
    "Target.attachedToTarget",
    { sessionId: "w2", targetInfo: { targetId: "W2", type: "worker" } },
    "sf2",
  );
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "W1", type: "worker" },
  });
  await flush();
  await flush();
  const detaches = dbg.commands.filter((c) => c.method === "Target.detachFromTarget");
  assert.deepEqual(
    detaches.map((c) => [c.params.sessionId, c.sessionId]),
    [
      ["w2", "sf2"],
      ["w1", undefined],
    ],
  );
  assert.deepEqual(
    dbg.failures.filter((f) => f.method === "Target.detachFromTarget"),
    [],
    "every detach was accepted",
  );
  void session;
});

test("a frame inside a frame whose auto-attach failed is told as one that could not be prepared, once", async () => {
  const { dbg, session } = await attached(
    {},
    {
      capture: loadCapture("iframe"),
      handlers: {
        "Target.setAutoAttach": (_params, sessionId) => {
          if (sessionId === "sf2") throw new Error("not supported here");
          return NEXT;
        },
      },
    },
  );
  dbg.attachChildren();
  await flush();
  await flush();
  assert.deepEqual(session.warnings(), [
    "a frame could not be prepared: the frames inside it are not guarded against print() and file choosers (not supported here)",
  ]);
  // The frame itself is still resumed and finished.
  assert.ok(methodsOf(dbg, "sf2").includes("Runtime.runIfWaitingForDebugger"));
  assert.ok(methodsOf(dbg, "sf2").includes("DOM.enable"));
});

test("a frame that goes away while its setup is out is not reported", async () => {
  const { dbg, session } = await attached(
    {},
    {
      capture: loadCapture("iframe"),
      handlers: {
        "Page.enable": (_params, sessionId) => {
          if (sessionId === "sf2") throw new Error("Session with given id not found.");
          return NEXT;
        },
      },
    },
  );
  dbg.attachChildren();
  await flush();
  await flush();
  assert.deepEqual(session.warnings(), []);
});

test("a worker is let go one turn after it is announced, never from inside the announcement", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("form") });
  const announce = (sessionId, type) =>
    dbg.emit("Target.attachedToTarget", { sessionId, targetInfo: { targetId: sessionId, type } });
  announce("w1", "worker");
  announce("sw1", "service_worker");
  announce("odd1", "something_new");
  const detaches = () =>
    dbg.commands
      .filter((c) => c.method === "Target.detachFromTarget")
      .map((c) => c.params.sessionId);
  // Electron 45.5 crashed (SIGSEGV, the whole app) on a detach sent while a dedicated or a service worker was being announced.
  assert.deepEqual(detaches(), [], "nothing was sent inside the announcement");
  assert.deepEqual(
    dbg.reentrant.filter((c) => c.method === "Target.detachFromTarget"),
    [],
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(detaches(), ["w1", "sw1", "odd1"]);
});

test("a worker that is gone before the detach goes out is not detached", async () => {
  const { dbg } = await attached({}, { capture: loadCapture("form") });
  dbg.emit("Target.attachedToTarget", {
    sessionId: "w1",
    targetInfo: { targetId: "w1", type: "worker" },
  });
  dbg.emit("Target.detachedFromTarget", { sessionId: "w1" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!dbg.commands.some((c) => c.method === "Target.detachFromTarget"));
});

test(
  "every command has a timeout, and a tab that never answers is reported, not waited for",
  { timeout: 3000 },
  async () => {
    const dbg = fakeDebugger({ hang: ["Page.enable"] });
    const session = createCdpSession(dbg, { clock: fakeClock(), timeoutMs: 30 });
    await assert.rejects(session.attach(), /did not answer Page\.enable/);
    assert.ok(session.isClosed());
    assert.equal(dbg.isAttached(), false);
  },
);

test("requests in flight are tracked by id; long-lived ones and ones of earlier calls are not waited for", async () => {
  const { clock, dbg, session } = await attached();
  const live = () => session.activity(2000).live;
  dbg.emit("Network.requestWillBeSent", { requestId: "1", type: "Document" });
  dbg.emit("Network.requestWillBeSent", { requestId: "2", type: "Ping" });
  dbg.emit("Network.requestWillBeSent", { requestId: "3", type: "EventSource" });
  assert.equal(live(), 1);
  // A cross-site frame's document request starts in the page's session and finishes in the frame's own.
  dbg.emit("Network.requestWillBeSent", { requestId: "7", type: "Document" });
  assert.equal(live(), 2);
  dbg.emit("Network.loadingFinished", { requestId: "7" }, "child");
  assert.equal(live(), 1);
  dbg.emit("Network.loadingFailed", { requestId: "1" });
  assert.equal(live(), 0);
  // A request older than the stale age no longer counts.
  dbg.emit("Network.requestWillBeSent", { requestId: "4", type: "Fetch" });
  assert.equal(live(), 1);
  await clock.run(clock.sleep(2500));
  assert.equal(live(), 0);
  // What was in flight when a call began belongs to earlier work, and finishing is no activity.
  dbg.emit("Network.requestWillBeSent", { requestId: "5", type: "Fetch" });
  session.beginCall();
  assert.equal(live(), 0);
  const before = session.activity(2000).lastAt;
  await clock.run(clock.sleep(100));
  dbg.emit("Network.loadingFinished", { requestId: "5" });
  assert.equal(session.activity(2000).lastAt, before);
  // A child that goes away takes its requests with it.
  dbg.emit("Network.requestWillBeSent", { requestId: "6", type: "Fetch" }, "gone-child");
  assert.equal(live(), 1);
  dbg.emit("Target.detachedFromTarget", { sessionId: "gone-child" });
  assert.equal(live(), 0);
});

test("loading follows the main frame only", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("form") });
  const loading = () => session.activity(2000).loading;
  dbg.emit("Page.frameStartedLoading", { frameId: "SUBFRAME" });
  assert.equal(loading(), false);
  dbg.emit("Page.frameStartedLoading", { frameId: "MAIN" }, "child");
  assert.equal(loading(), false);
  dbg.emit("Page.frameStartedLoading", { frameId: "MAIN" });
  assert.equal(loading(), true);
  dbg.emit("Page.frameStoppedLoading", { frameId: "MAIN" });
  assert.equal(loading(), false);
});

test("an isolated world is made for a frame when it navigates, and again after the next navigation", async () => {
  let id = 100;
  const { dbg, session } = await attached(
    {},
    {
      capture: loadCapture("form"),
      handlers: {
        "Page.createIsolatedWorld": () => ({ executionContextId: ++id }),
        "Runtime.evaluate": (params) => ({ result: { value: "ran in " + params.contextId } }),
      },
    },
  );
  dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.epochOf(undefined, "MAIN"), 1);
  assert.equal(await session.evaluate({ frameId: "MAIN" }, "1"), "ran in 101");
  dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.epochOf(undefined, "MAIN"), 2);
  assert.equal(await session.evaluate({ frameId: "MAIN" }, "1"), "ran in 102");
  const worlds = dbg.commands.filter((c) => c.method === "Page.createIsolatedWorld");
  assert.equal(worlds.length, 2);
  assert.ok(!dbg.methods().includes("Runtime.enable"));
});

test("evaluate makes the world again once when the frame navigated since", async () => {
  let id = 0;
  let failures = 1;
  const { dbg, session } = await attached(
    {},
    {
      capture: loadCapture("form"),
      handlers: {
        "Page.createIsolatedWorld": () => ({ executionContextId: ++id }),
        "Runtime.evaluate": (params) => {
          if (failures-- > 0) throw new Error("Cannot find context with specified id");
          return { result: { value: params.contextId } };
        },
      },
    },
  );
  assert.equal(await session.evaluate({ frameId: "MAIN" }, "1"), 2);
  assert.equal(dbg.commands.filter((c) => c.method === "Page.createIsolatedWorld").length, 2);
  // A second failure is the page's, and reaches the caller.
  failures = 2;
  await assert.rejects(session.evaluate({ frameId: "MAIN" }, "1"), /Cannot find context/);
});

test("an event from the page's own session (which Electron reports as an empty id) is answered without a session id", async () => {
  const { dbg } = await attached();
  dbg.emit("Page.javascriptDialogOpening", { type: "alert", message: "x" }, "");
  await new Promise((resolve) => setImmediate(resolve));
  const handled = dbg.commands.filter((c) => c.method === "Page.handleJavaScriptDialog");
  assert.equal(handled.length, 1, "the command reached the debugger");
});

test("JavaScript dialogs are handled at once: alert and beforeunload accepted, confirm dismissed", async () => {
  const { dbg, session } = await attached();
  dbg.emit("Target.attachedToTarget", {
    sessionId: "child",
    targetInfo: { targetId: "C", type: "iframe" },
  });
  dbg.emit("Page.javascriptDialogOpening", { type: "alert", message: "hello" });
  dbg.emit("Page.javascriptDialogOpening", { type: "confirm", message: "Delete?" }, "child");
  dbg.emit("Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
  await new Promise((resolve) => setImmediate(resolve));
  const handled = dbg.commands.filter((c) => c.method === "Page.handleJavaScriptDialog");
  assert.deepEqual(
    handled.map((c) => [c.params.accept, c.sessionId]),
    [
      [true, undefined],
      [false, "child"],
      [true, undefined],
    ],
  );
  assert.deepEqual(
    session.takeDialogs().map((d) => [d.type, d.handled]),
    [
      ["alert", "accepted"],
      ["confirm", "dismissed"],
      ["beforeunload", "accepted"],
    ],
  );
  assert.deepEqual(session.takeDialogs(), []);
});

test("a dialog Electron already closed (the agent's view answers alert and confirm at once) is still told, and the late answer that finds nothing is ignored", async () => {
  const { dbg, session } = await attached(
    {},
    {
      handlers: {
        "Page.handleJavaScriptDialog": () => {
          throw new Error("No dialog is showing");
        },
      },
    },
  );
  const unhandled = [];
  const watch = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", watch);
  try {
    dbg.emit("Page.javascriptDialogOpening", { type: "alert", message: "gone already" });
    dbg.emit("Page.javascriptDialogClosed", { result: false });
    dbg.emit("Page.javascriptDialogOpening", { type: "confirm", message: "also gone" });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", watch);
  }
  assert.deepEqual(unhandled, []);
  assert.deepEqual(
    session.takeDialogs().map((d) => [d.type, d.message, d.handled]),
    [
      ["alert", "gone already", "accepted"],
      ["confirm", "also gone", "dismissed"],
    ],
  );
  assert.deepEqual(session.warnings(), []);
  assert.ok(!session.isClosed());
});

test("collectAx reads the page and every frame, each from the session that owns it", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  const capture = await session.collectAx();
  assert.deepEqual(Object.keys(capture.frames).sort(), ["f1", "f2", "f3", "main"]);
  assert.equal(capture.root, "main");
  // The cross-site frame's tree came from its own session; its scope says so.
  const own = dbg.commands.filter(
    (c) => c.method === "Accessibility.getFullAXTree" && c.sessionId === "sf2",
  );
  assert.equal(own.length, 1);
  assert.match(capture.frames.f2.scope, /^sf2\|F2\|/);
  assert.match(capture.frames.main.scope, /^\|MAIN\|/);
  assert.equal(Object.keys(capture.frames.main.iframes).length, 3);
  // The recorded trees come back as they were.
  assert.equal(capture.frames.main.nodes.length, loadCapture("iframe").frames.main.nodes.length);
});

test("collectAx records the attributes of fields, which is what tells a password from a name", async () => {
  const { session } = await attached({}, { capture: loadCapture("password") });
  const capture = await session.collectAx();
  const attributes = Object.values(capture.frames.main.attributes);
  assert.equal(attributes.length, 6);
  assert.ok(attributes.some((a) => a.includes("password")));
});

test("a scope changes when a frame navigates, so refs of the old document are not the new one's", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("form") });
  const first = (await session.collectAx()).frames.main.scope;
  dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
  const second = (await session.collectAx()).frames.main.scope;
  assert.notEqual(first, second);
});

test("a call that was stopped sends nothing more while the tree is read", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  await new Promise((resolve) => setImmediate(resolve)); // the child's own setup commands
  let allowed = 2;
  const reads = () =>
    dbg.commands.filter((c) =>
      ["Page.getFrameTree", "Accessibility.getFullAXTree", "DOM.describeNode"].includes(c.method),
    ).length;
  const before = reads();
  await assert.rejects(
    session.collectAx(() => allowed-- <= 0),
    /stopped/,
  );
  assert.equal(reads() - before, 2);
});

test("closing rejects the commands still waiting, and the tab is closed", async () => {
  const dbg = fakeDebugger({ hang: ["Page.navigate"] });
  const closed = [];
  const session = createCdpSession(dbg, { clock: fakeClock(), onClosed: (r) => closed.push(r) });
  await session.attach();
  const waiting = session.send("Page.navigate", { url: "x" });
  session.close("released");
  await assert.rejects(waiting, /tab closed; open again/);
  await assert.rejects(session.send("Page.enable"), /tab closed; open again/);
  assert.deepEqual(closed, ["released"]);
  session.close();
  assert.deepEqual(closed, ["released"]);
});

test("a session the person's close ends rejects its commands, waiting and later, with the sentence", async () => {
  const dbg = fakeDebugger({ hang: ["Page.navigate"] });
  const session = createCdpSession(dbg, { clock: fakeClock() });
  await session.attach();
  const waiting = session.send("Page.navigate", { url: "x" });
  session.close("closed-by-user");
  await assert.rejects(waiting, { message: CLOSED_BY_USER });
  await assert.rejects(session.send("Page.enable"), { message: CLOSED_BY_USER });
});

test("the debugger detaching from outside closes the session", async () => {
  const { dbg, session, closed } = await attached();
  dbg.detachFromOutside("target closed");
  assert.ok(session.isClosed());
  assert.deepEqual(closed, ["target closed"]);
});

test("a command for the page's own session is sent without a session id, whether it is undefined or the empty string Electron reports", async () => {
  const { dbg, session } = await attached();
  // The fake rejects an explicit empty or undefined third argument, as Electron does.
  dbg.emit("Target.attachedToTarget", {
    sessionId: "child",
    targetInfo: { targetId: "C", type: "iframe" },
  });
  await session.send("Page.getFrameTree", {}, "");
  await session.send("Page.getFrameTree", {}, undefined);
  await session.send("Page.getFrameTree", {}, "child");
  const sent = dbg.commands.slice(-3).map((c) => c.sessionId);
  assert.deepEqual(sent, [undefined, undefined, "child"]);
});

test("a command for a child session that is not attached, or went, is refused and never sent: a command sent to a session from inside its own detach (or a microtask of it) ended the app", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("iframe") });
  dbg.attachChildren();
  const before = dbg.commands.length;
  await assert.rejects(
    session.send("Page.getFrameTree", {}, "never-attached"),
    /session with given id/,
  );
  // From inside the detach event itself, and from a microtask of it: both are asked while the browser is still taking the target away.
  let inside;
  let inMicrotask;
  dbg.on("message", (_event, method, params) => {
    if (method !== "Target.detachedFromTarget" || params.sessionId !== "sf2") return;
    inside = session.send("Page.getFrameTree", {}, "sf2");
    inMicrotask = Promise.resolve().then(() => session.send("Page.getFrameTree", {}, "sf2"));
  });
  dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  await assert.rejects(inside, /session with given id/);
  await assert.rejects(inMicrotask, /session with given id/);
  await assert.rejects(session.send("Page.getFrameTree", {}, "sf2"), /session with given id/);
  assert.equal(
    dbg.commands
      .slice(before)
      .filter((c) => c.sessionId === "sf2" || c.sessionId === "never-attached").length,
    0,
    "nothing was sent",
  );
});

test("an event from the page's own session (empty id) is the page's: it starts loading, and its frame is the page's", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("form") });
  dbg.emit("Page.frameStartedLoading", { frameId: "MAIN" }, "");
  assert.equal(session.activity(2000).loading, true);
  dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } }, "");
  assert.equal(session.epochOf(undefined, "MAIN"), 1);
  assert.equal(session.epochOf("", "MAIN"), 1);
  await new Promise((resolve) => setImmediate(resolve));
  const world = dbg.commands.find((c) => c.method === "Page.createIsolatedWorld");
  assert.equal(world.sessionId, undefined);
});

test("closing removes the listeners it added, so a tab attached again hears nothing twice", async () => {
  const { dbg, session } = await attached();
  assert.equal(dbg.listenerCount(), 2);
  session.close();
  assert.equal(dbg.listenerCount(), 0);
  // A new session on the same debugger: one set of listeners.
  const again = createCdpSession(dbg, { clock: fakeClock() });
  await again.attach();
  assert.equal(dbg.listenerCount(), 2);
  dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
  assert.equal(again.epochOf(undefined, "MAIN"), 1);
  assert.equal(session.epochOf(undefined, "MAIN"), 0, "the closed session heard nothing");
});

test("a session of a later generation names the same frame by another scope, so a ref of the earlier session is not reused", async () => {
  const first = await attached({ generation: 1 }, { capture: loadCapture("form") });
  const second = await attached({ generation: 2 }, { capture: loadCapture("form") });
  const a = (await first.session.collectAx()).frames.main.scope;
  const b = (await second.session.collectAx()).frames.main.scope;
  assert.notEqual(a, b);
  assert.match(a, /^\|MAIN\|1\./);
  assert.match(b, /^\|MAIN\|2\./);
});

test("a dialog handled between calls is kept for the next call to report", async () => {
  const { dbg, session } = await attached();
  dbg.emit("Page.javascriptDialogOpening", { type: "alert", message: "later" });
  session.beginCall();
  assert.deepEqual(
    session.takeDialogs().map((d) => d.message),
    ["later"],
  );
});

test("a field whose attributes cannot be read is never shown with its value: not reading them is not evidence that it is safe", async () => {
  const secrets = ["hunter2", "correct horse", "1234", "swordfish", "me@example.com", "neo"];
  const failing = (extra = {}) => ({
    capture: loadCapture("password"),
    handlers: {
      "DOM.describeNode": () => {
        throw new Error("Could not find node with given id");
      },
      ...extra,
    },
  });
  for (const name of ["password", "password-toggled"]) {
    const { session } = await attached({}, { ...failing(), capture: loadCapture(name) });
    const capture = await session.collectAx();
    assert.equal(capture.frames.main.unchecked.length, 6, "every field is marked unread");
    const text = renderSnapshot(capture, createRefTable())
      .lines.map((l) => l.text)
      .join("\n");
    for (const secret of secrets)
      assert.ok(!text.includes(secret), `${secret} shown in ${name}:\n${text}`);
    assert.doesNotMatch(text, /value=/);
    // The fields are still there to act on.
    assert.match(text, /\[\d+ textbox "PIN"\]/);
  }
});

test("a field whose attributes were read keeps showing what is not a secret", async () => {
  const { session } = await attached({}, { capture: loadCapture("password") });
  const capture = await session.collectAx();
  assert.deepEqual(capture.frames.main.unchecked, []);
  const text = renderSnapshot(capture, createRefTable())
    .lines.map((l) => l.text)
    .join("\n");
  assert.match(text, /value="neo"/);
});

test("a device is told in the input queue, mouse points go to where the scaled page is, and a plain size takes the device off", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("form") });
  const since = (from) =>
    dbg.commands.slice(from).filter((c) => !c.sessionId && /^(Emulation|Input)\./.test(c.method));
  const click = () =>
    session.input(
      () => false,
      () => [
        { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 200, y: 600 } },
      ],
    );
  const phone = {
    width: 402,
    height: 714,
    device: { shape: deviceShape({ id: "iphone-18-pro" }), scale: 0.5, chrome: "156" },
  };
  let from = dbg.commands.length;
  // A click already under way is sent in the layout it was worked out in; the next one in the new one.
  const first = click();
  const set = session.setViewport(phone);
  await Promise.all([first, set, click()]);
  assert.deepEqual(
    since(from).map((c) => [c.method, c.params.x ?? null]),
    [
      ["Input.dispatchMouseEvent", 200],
      ["Emulation.setDeviceMetricsOverride", null],
      ["Emulation.setTouchEmulationEnabled", null],
      ["Emulation.setUserAgentOverride", null],
      ["Input.dispatchMouseEvent", 100],
    ],
  );
  assert.deepEqual(session.viewport().device.scale, 0.5);
  // The same layout again sends nothing; another scale is another layout.
  from = dbg.commands.length;
  await session.setViewport(phone);
  assert.equal(since(from).length, 0);
  await session.setViewport({ ...phone, device: { ...phone.device, scale: 1 } });
  assert.equal(since(from)[0].params.scale, 1);
  from = dbg.commands.length;
  await session.setViewport({ width: 800, height: 600 });
  await click();
  assert.deepEqual(
    since(from).map((c) => [
      c.method,
      c.params.enabled ?? c.params.userAgent ?? c.params.x ?? null,
    ]),
    [
      ["Emulation.setDeviceMetricsOverride", null],
      ["Emulation.setTouchEmulationEnabled", false],
      ["Emulation.setUserAgentOverride", ""],
      ["Input.dispatchMouseEvent", 200],
    ],
  );
});

test("a pending inspector pause cannot outlive its turn or bypass the final input guard", async () => {
  const { dbg, session } = await attached({ timeoutMs: 50 }, { capture: loadCapture("form") });
  let ready;
  let releases = 0;
  let allowed = true;
  dbg.beginInputTurn = () => ({
    ready: new Promise((resolve) => (ready = resolve)),
    current: () => true,
    release: () => releases++,
  });
  const press = () => [
    { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 5, y: 5 } },
  ];
  const expired = session.input(
    () => false,
    press,
    () => allowed,
  );
  await assert.rejects(expired, /nothing was sent/);
  assert.equal(releases, 1);
  ready();
  await flush();
  assert.equal(dbg.methods().includes("Input.dispatchMouseEvent"), false);
  const denied = session.input(
    () => false,
    press,
    () => allowed,
  );
  await flush();
  allowed = false;
  ready();
  await assert.rejects(denied, /page changed/);
  assert.equal(releases, 2);
  assert.equal(dbg.methods().includes("Input.dispatchMouseEvent"), false);
  allowed = true;
  const sent = session.input(
    () => false,
    press,
    () => allowed,
  );
  await flush();
  ready();
  await sent;
  assert.equal(releases, 3);
  assert.equal(dbg.methods().filter((m) => m === "Input.dispatchMouseEvent").length, 1);
});

test("a mouse turn retains the inspector lease through proof and refuses newly ambiguous input", async () => {
  const { dbg, session } = await attached({}, { capture: loadCapture("form") });
  let leases = 0;
  let releases = 0;
  let observedReleases = 0;
  let valid = true;
  dbg.beginInputTurn = () => {
    leases++;
    return { ready: Promise.resolve(), current: () => true, release: () => releases++ };
  };
  dbg.observeMove = (point) => {
    assert.deepEqual([point.viewX, point.viewY], [4, 6]);
    return { current: () => valid, release: () => observedReleases++ };
  };
  const mouse = (type) => ({ method: "Input.dispatchMouseEvent", params: { type, x: 10, y: 15 } });
  const clicking = session.turn(
    () => false,
    async (dispatch, _ended, observeMove) => {
      const current = observeMove(
        { x: 10, y: 15, localX: 10, localY: 15, sessionX: 10, sessionY: 15 },
        { offsetX: 2, offsetY: 3, scale: 0.5 },
      );
      await dispatch(
        () => [mouse("mouseMoved")],
        () => true,
        true,
      );
      assert.equal(current(), true);
      assert.equal(releases, 0);
      valid = false;
      assert.equal(current(), false);
      await dispatch(() => [mouse("mousePressed"), mouse("mouseReleased")]);
    },
  );
  await assert.rejects(clicking, /page changed/);
  assert.deepEqual(
    dbg.commands.filter((c) => c.method.startsWith("Input.")).map((c) => c.params.type),
    ["mouseMoved"],
  );
  assert.equal(leases, 1);
  assert.equal(releases, 1);
  assert.equal(observedReleases, 1);
});
