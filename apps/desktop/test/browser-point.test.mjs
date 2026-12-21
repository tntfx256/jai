import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/fake-views.mjs";
import { pageLine, roleOf } from "../src/browser-point.ts";

// Point at an Element (browser-point.ts) over the manager with fake views: when pointing may start, what ends it, and that it shares
// the view's one debugger with an agent's session. What the engine draws and reports is tested against real Electron (browser-point-electron).

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
const commands = (view) => view.webContents.debugger.commands.map(([method]) => method);

async function pageTab(env, url = "https://acme.com/pricing") {
  const opened = env.manager.go("chat", url, null);
  await flush();
  const view = env.views.at(-1);
  view.webContents.commit(url, "Pricing");
  return { tabId: opened.tabId, view };
}

test("pointing turns the engine's inspector on, and Esc, a navigation or the view going ends it", async () => {
  const events = [];
  const env = setup({ byId: true, emit: (event) => events.push(event) });
  const { tabId, view } = await pageTab(env);
  assert.deepEqual(await env.manager.point("chat", tabId, true), { ok: true });
  assert.equal(view.webContents.debugger.isAttached(), true);
  assert.ok(commands(view).includes("Overlay.setInspectMode"));
  assert.deepEqual(events.filter((event) => event.type === "point").at(-1), {
    type: "point",
    chatId: "chat",
    tabId,
    on: true,
  });
  env.manager.pointKey("chat", tabId, "escape");
  await flush();
  assert.equal(view.webContents.debugger.isAttached(), false, "the debugger is let go");
  assert.equal(events.filter((event) => event.type === "point").at(-1).on, false);

  await env.manager.point("chat", tabId, true);
  view.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(view.webContents.debugger.isAttached(), false, "a navigation ends it");

  await env.manager.point("chat", tabId, true);
  env.manager.close("chat", tabId);
  assert.equal(view.webContents.debugger.isAttached(), false, "the tab closing ends it");
});

test("pointing is refused with a reason while there is no page or it loads", async () => {
  const env = setup({ byId: true });
  const empty = env.manager.newTab("chat");
  assert.match((await env.manager.point("chat", empty.tabId, true)).reason, /no page/);
  const { tabId, view } = await pageTab(env, "https://acme.com/a");
  view.webContents.loading = true;
  assert.match((await env.manager.point("chat", tabId, true)).reason, /loading/);
  view.webContents.loading = false;
  assert.deepEqual(await env.manager.point("chat", tabId, true), { ok: true });
});

function agentEnv(events = []) {
  let port;
  const env = setup({
    byId: true,
    emit: (event) => events.push(event),
    createDriver: (options) => {
      port = options.port;
      return {
        forCall: () => ({ read: async () => ({ outcome: "read" }) }),
        setViewport: async () => {},
        dispose() {},
      };
    },
  });
  return { env, port: () => port };
}

test("pointing and an agent's session share the view's one debugger, in either order (Nick, 2026-11-30)", async () => {
  // Pointing first: the agent takes the tab, and pointing goes on.
  {
    const { env, port } = agentEnv();
    const { tabId, view } = await pageTab(env);
    await env.manager.point("chat", tabId, true);
    await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
    await port().ready({ page: true });
    const session = port().debugger();
    assert.doesNotThrow(() => session.attach("1.3"));
    assert.equal(session.isAttached(), true);
    assert.equal(view.webContents.debugger.calls.filter(([c]) => c === "attach").length, 1);
    // The person ends pointing: the agent keeps the debugger, and the inspector is turned off by hand.
    env.manager.pointKey("chat", tabId, "escape");
    await flush();
    assert.equal(view.webContents.debugger.isAttached(), true, "the agent keeps it");
    const sent = view.webContents.debugger.commands.map(([m, p]) => [m, p?.mode]);
    assert.deepEqual(sent.filter(([m]) => m === "Overlay.setInspectMode").at(-1), [
      "Overlay.setInspectMode",
      "none",
    ]);
    assert.ok(sent.some(([m]) => m === "Overlay.hideHighlight"));
    // Off whole: with only its mode none the inspector still takes a press after a move, and the agent keeps the debugger.
    assert.ok(sent.some(([m]) => m === "Overlay.disable"));
    session.detach();
    assert.equal(view.webContents.debugger.isAttached(), false, "the last to let go detaches");
  }
  // The agent first: the person points while it works, and the agent letting go leaves pointing on.
  {
    const { env, port } = agentEnv();
    const { tabId, view } = await pageTab(env);
    await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
    await port().ready({ page: true });
    const session = port().debugger();
    session.attach("1.3");
    assert.deepEqual(await env.manager.point("chat", tabId, true), { ok: true });
    assert.ok(commands(view).includes("Overlay.setInspectMode"));
    session.detach();
    assert.equal(view.webContents.debugger.isAttached(), true, "pointing keeps it");
    env.manager.pointKey("chat", tabId, "escape");
    await flush();
    assert.equal(view.webContents.debugger.isAttached(), false);
  }
});

test("the agent's mouse is the page's while the person points: the inspector lets go of it, and takes it back after", async () => {
  const events = [];
  const { env, port } = agentEnv(events);
  const { tabId, view } = await pageTab(env);
  await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
  await port().ready({ page: true });
  const session = port().debugger();
  session.attach("1.3");
  await env.manager.point("chat", tabId, true);
  const log = view.webContents.debugger.commands;
  const before = log.length;
  // A gesture's commands sent at once (as the driver sends them) go out in their order, after the inspector has let go.
  await Promise.all([
    session.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 }),
    session.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }),
    session.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 5 }),
  ]);
  const during = log.slice(before).map(([m, p]) => (p?.type ? `${m}:${p.type}` : m));
  assert.deepEqual(during, [
    "Overlay.disable",
    "Input.dispatchMouseEvent:mouseMoved",
    "Input.dispatchMouseEvent:mousePressed",
    "Input.dispatchMouseEvent:mouseReleased",
  ]);
  // A pick the engine reports meanwhile is the agent's click, not the person's.
  view.webContents.debugger.emit("message", {}, "Overlay.inspectNodeRequested", {
    backendNodeId: 7,
  });
  await flush();
  assert.equal(events.filter((event) => event.type === "pointed").length, 0);
  // The person's press meanwhile is dropped before the page has it; their move is not.
  const dropped = (type) => {
    let prevented = false;
    view.webContents.emit(
      "before-mouse-event",
      { preventDefault: () => (prevented = true) },
      { type, x: 50, y: 50, button: "left" },
    );
    return prevented;
  };
  assert.equal(dropped("mouseDown"), true);
  assert.equal(dropped("mouseMove"), false);
  // A key is not paused for.
  const keyAt = log.length;
  await session.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "a" });
  assert.deepEqual(
    log.slice(keyAt).map(([m]) => m),
    ["Input.dispatchKeyEvent"],
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(
    log.slice(keyAt + 1).map(([m, p]) => (p?.mode ? `${m}:${p.mode}` : m)),
    ["Overlay.enable", "Overlay.setInspectMode:searchForNode"],
    "the inspector has the mouse again",
  );
  assert.equal(dropped("mouseDown"), false, "and a press of the person's is a pick again");
});

test("a prepared mouse turn pauses once, sends synchronously, and refuses a changed inspector", async () => {
  const { env, port } = agentEnv();
  const { tabId, view } = await pageTab(env);
  await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
  await port().ready({ page: true });
  const session = port().debugger();
  session.attach("1.3");
  await env.manager.point("chat", tabId, true);
  const log = view.webContents.debugger.commands;
  const before = log.length;
  const lease = session.beginInputTurn();
  await lease.ready;
  assert.equal(lease.current(), true);
  const move = session.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  assert.equal(log.at(-1)[1].type, "mouseMoved", "no extra inspector await at dispatch");
  await move;
  const press = session.sendCommand("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: 5,
    y: 5,
  });
  const release = session.sendCommand("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: 5,
    y: 5,
  });
  assert.deepEqual(
    log.slice(before).map(([m, p]) => p?.type ?? m),
    ["Overlay.disable", "mouseMoved", "mousePressed", "mouseReleased"],
  );
  await Promise.all([press, release]);
  env.manager.pointKey("chat", tabId, "escape");
  await flush();
  assert.equal(lease.current(), false);
  const count = log.length;
  await assert.rejects(
    session.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }),
    /input turn changed/,
  );
  assert.equal(log.length, count);
  lease.release();
  lease.release();
  session.detach();
});

test(
  "pointing drops a different person's press during dispatch and until inspector restoration is acknowledged",
  { timeout: 5_000 },
  async () => {
    const { env, port } = agentEnv();
    const { tabId, view } = await pageTab(env);
    await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
    await port().ready({ page: true });
    const session = port().debugger();
    session.attach("1.3");
    await env.manager.point("chat", tabId, true);
    const debug = view.webContents.debugger;
    const send = debug.sendCommand.bind(debug);
    const press = Promise.withResolvers();
    const enable = Promise.withResolvers();
    const inspect = Promise.withResolvers();
    const pressStarted = Promise.withResolvers();
    const enableStarted = Promise.withResolvers();
    const inspectStarted = Promise.withResolvers();
    debug.sendCommand = async (method, params, ...rest) => {
      const sent = await send(method, params, ...rest);
      if (params?.type === "mousePressed") {
        pressStarted.resolve();
        await press.promise;
      } else if (method === "Overlay.enable") {
        enableStarted.resolve();
        await enable.promise;
      } else if (method === "Overlay.setInspectMode" && params.mode === "searchForNode") {
        inspectStarted.resolve();
        await inspect.promise;
      }
      return sent;
    };
    const dropped = (x, y) => {
      let prevented = false;
      view.webContents.emit(
        "before-mouse-event",
        { preventDefault: () => (prevented = true) },
        { type: "mouseDown", x, y, button: "left" },
      );
      return prevented;
    };
    const clicking = session.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: 5,
      y: 5,
      button: "left",
    });
    await pressStarted.promise;
    assert.equal(dropped(50, 50), true, "a different coordinate must not inherit agent input");
    assert.equal(dropped(5, 5), false, "the agent's exact press reaches the page");
    assert.equal(dropped(5, 5), true, "the pending command admits a single matching press");
    press.resolve();
    await clicking;
    await enableStarted.promise;
    assert.equal(dropped(50, 50), true, "overlay enable is still pending");
    enable.resolve();
    await inspectStarted.promise;
    assert.equal(dropped(50, 50), true, "inspect mode is still pending");
    inspect.resolve();
    await flush();
    assert.equal(dropped(50, 50), false, "the inspector can pick again after acknowledgement");
    env.manager.pointKey("chat", tabId, "escape");
    session.detach();
  },
);

test(
  "a new agent pause fences stale inspector restoration, and failed restoration remains suppressed",
  { timeout: 5_000 },
  async () => {
    const events = [];
    const { env, port } = agentEnv(events);
    const { tabId, view } = await pageTab(env);
    await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
    await port().ready({ page: true });
    const session = port().debugger();
    session.attach("1.3");
    await env.manager.point("chat", tabId, true);
    const debug = view.webContents.debugger;
    const send = debug.sendCommand.bind(debug);
    const firstEnable = Promise.withResolvers();
    const enableStarted = Promise.withResolvers();
    const failed = Promise.withResolvers();
    let enabling = 0;
    debug.sendCommand = async (method, params, ...rest) => {
      const sent = await send(method, params, ...rest);
      if (method === "Overlay.enable") {
        enabling++;
        if (enabling === 1) {
          enableStarted.resolve();
          await firstEnable.promise;
        } else {
          failed.resolve();
          throw new Error("fixture overlay unavailable");
        }
      }
      return sent;
    };
    const gesture = () =>
      session.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 5,
        y: 5,
        button: "left",
      });
    await gesture();
    await enableStarted.promise;
    const before = debug.commands.length;
    await gesture();
    firstEnable.resolve();
    await flush();
    assert.ok(
      !debug.commands.slice(before).some(([method]) => method === "Overlay.setInspectMode"),
    );
    await failed.promise;
    await flush();
    let prevented = false;
    view.webContents.emit(
      "before-mouse-event",
      { preventDefault: () => (prevented = true) },
      { type: "mouseDown", x: 50, y: 50, button: "left" },
    );
    assert.equal(prevented, true, "failed restoration cannot let a click reach the page");
    env.manager.pointKey("chat", tabId, "escape");
    await flush();
    assert.equal(events.filter((event) => event.type === "point").at(-1).on, false);
    session.detach();
  },
);

test("an agent letting go while the person points undoes what its session set on the page; the debugger stays", async () => {
  const { env, port } = agentEnv();
  const { tabId, view } = await pageTab(env);
  await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
  await port().ready({ page: true });
  const session = port().debugger();
  session.attach("1.3");
  await env.manager.point("chat", tabId, true);
  const before = view.webContents.debugger.commands.length;
  session.detach();
  assert.equal(view.webContents.debugger.isAttached(), true);
  assert.deepEqual(
    view.webContents.debugger.commands.slice(before).map(([m]) => m),
    [
      "Target.setAutoAttach",
      "Page.setInterceptFileChooserDialog",
      "Emulation.clearDeviceMetricsOverride",
      // A device's touch and user agent (browser-devices.ts).
      "Emulation.setTouchEmulationEnabled",
      "Emulation.setUserAgentOverride",
      "Emulation.setFocusEmulationEnabled",
      // The session's domains stop reporting; DOM and Page are the pointer's too.
      "Network.disable",
      "Accessibility.disable",
      // Then the pointer attaches the page's frames itself.
      "Target.setAutoAttach",
    ],
  );
  // The person stops pointing too: the last holder lets the debugger go, which undoes the rest.
  env.manager.pointKey("chat", tabId, "escape");
  await flush();
  assert.equal(view.webContents.debugger.isAttached(), false);
});

test("roles in the app's words, and page text as one clean line", () => {
  assert.equal(roleOf("button", "div", false), "Button");
  assert.equal(roleOf("heading", "h2", false), "Heading");
  assert.equal(roleOf("link", "a", false), "Link");
  assert.equal(roleOf("textbox", "input", false), "Field");
  assert.equal(roleOf("paragraph", "p", false), "Text");
  assert.equal(roleOf("generic", "div", true), "Field");
  assert.equal(roleOf(undefined, "img", false), "Image");
  assert.equal(pageLine("a\n\tb‮ c\u0000", 50), "a b c");
  assert.equal(pageLine("x".repeat(10), 5), "xxxx…");
});

test("frames from other sites: with no agent the pointer attaches them itself and lets them go; under an agent it uses the agent's", async () => {
  // No agent: auto-attach on, the announced frame armed, and both let go at the end.
  {
    const { env } = agentEnv();
    const { tabId, view } = await pageTab(env);
    await env.manager.point("chat", tabId, true);
    const dbg = view.webContents.debugger;
    const auto = () =>
      dbg.commands.filter(([m]) => m === "Target.setAutoAttach").map(([, p]) => p.autoAttach);
    assert.deepEqual(auto(), [true]);
    dbg.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "F1",
      targetInfo: { type: "iframe", url: "https://pay.example/" },
    });
    await flush();
    assert.ok(
      dbg.commands.some(([m, , s]) => m === "Overlay.setInspectMode" && s === "F1"),
      "armed in the frame",
    );
    env.manager.pointKey("chat", tabId, "escape");
    await flush();
    assert.deepEqual(auto(), [true, false]);
    assert.ok(
      dbg.commands.some(([m, p]) => m === "Target.detachFromTarget" && p.sessionId === "F1"),
    );
  }
  // An agent holds the debugger: its frame session is used, auto-attach is left alone, and nothing of the agent's is detached.
  {
    const { env, port } = agentEnv();
    const { tabId, view } = await pageTab(env);
    await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
    await port().ready({ page: true });
    const session = port().debugger();
    session.attach("1.3");
    const dbg = view.webContents.debugger;
    dbg.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "A1",
      targetInfo: { type: "iframe", url: "https://pay.example/" },
    });
    const before = dbg.commands.length;
    await env.manager.point("chat", tabId, true);
    await flush();
    const mine = dbg.commands.slice(before);
    assert.ok(
      !mine.some(([m]) => m === "Target.setAutoAttach"),
      "the agent's auto-attach is its own",
    );
    assert.ok(
      mine.some(([m, , s]) => m === "Overlay.setInspectMode" && s === "A1"),
      "armed in the agent's frame session",
    );
    env.manager.pointKey("chat", tabId, "escape");
    await flush();
    assert.ok(!dbg.commands.slice(before).some(([m]) => m === "Target.detachFromTarget"));
    // The frame goes: nothing more is sent to it.
    dbg.emit("message", {}, "Target.detachedFromTarget", { sessionId: "A1" });
  }
});

test("the agent letting go while the person points: the pointer attaches the frames itself", async () => {
  const { env, port } = agentEnv();
  const { tabId, view } = await pageTab(env);
  await env.manager.agent("chat", new AbortController().signal).read({ tab: tabId });
  await port().ready({ page: true });
  const session = port().debugger();
  session.attach("1.3");
  await env.manager.point("chat", tabId, true);
  const dbg = view.webContents.debugger;
  const before = dbg.commands.length;
  session.detach();
  await flush();
  const auto = dbg.commands
    .slice(before)
    .filter(([m]) => m === "Target.setAutoAttach")
    .map(([, p]) => p.autoAttach);
  assert.deepEqual(auto, [false, true], "the agent's undone, then the pointer's own");
});
