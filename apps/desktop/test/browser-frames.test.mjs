import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserDriver } from "../src/browser-driver.ts";
import { ACTIVE_ELEMENT } from "../src/browser-page.ts";
import { createCdpSession } from "../src/browser-cdp.ts";
import { fakeClock } from "./fixtures/fake-clock.mjs";
import { NEXT, loadCapture } from "./fixtures/fake-debugger.mjs";
import { fakePort } from "./fixtures/fake-browser-port.mjs";

// Acting inside a frame of the page's own process (stage C3, PR 3a): click, type, fill and press with an element number on elements in
// a same-origin frame, a srcdoc frame, a frame from another origin of the same site, and a frame inside a frame. The fake page answers
// the page-side functions (src/browser-page.ts) and the browser's geometry and focus commands from `page`; real pages are exercised by
// browser-frames-electron.test.mjs. Frames of another process (a session of its own) are acted on too: browser-oopif.test.mjs.

const ORIGIN = "http://127.0.0.1:8790";
const clone = (x) => JSON.parse(JSON.stringify(x));

/** The refs of iframe2 (every frame in the page's own process): F1 same origin, F2 the sibling port, F3 srcdoc. */
const F1_BUTTON = 1;
const F1_INPUT = 2;
const F2_BUTTON = 3;
const F3_BUTTON = 5;
/** Backend node ids of those elements, and of the iframe elements that hold the frames. */
const OWNER = { F1: 18, F2: 19, F3: 20 };

/** The box model of an element laid out at (left, top) and `width` x `height`, with a border of `inset` px, as the browser reports it. */
const box = (left, top, width, height, inset = 2) => ({
  border: [left, top, left + width, top, left + width, top + height, left, top + height],
  content: [
    left + inset,
    top + inset,
    left + width - inset,
    top + inset,
    left + width - inset,
    top + height - inset,
    left + inset,
    top + height - inset,
  ],
  width,
  height,
});
/** A quad (the corners of a box, clockwise from its top left). */
const quad = (left, top, right, bottom) => [left, top, right, top, right, bottom, left, bottom];

/** Frame F1 holds one more frame, F4 (an iframe element 7001), with a button 8002 in it. */
function nested(capture) {
  const copy = clone(capture);
  const f1 = copy.frames.f1;
  const root = f1.nodes.find((n) => !n.parentId);
  f1.nodes.push({
    nodeId: "7001",
    backendDOMNodeId: 7001,
    parentId: root.nodeId,
    childIds: [],
    ignored: false,
    role: { type: "role", value: "Iframe" },
    name: { type: "computedString", value: "Inner" },
    properties: [],
  });
  root.childIds.push("7001");
  f1.iframes["7001"] = "f4";
  copy.frames.f4 = {
    scope: "|f4|1",
    url: `${ORIGIN}/frame.html`,
    nodes: [
      {
        nodeId: "8000",
        backendDOMNodeId: 8000,
        childIds: ["8002"],
        ignored: false,
        role: { type: "internalRole", value: "RootWebArea" },
        name: { type: "computedString", value: "Inner" },
        properties: [{ name: "url", value: { type: "string", value: `${ORIGIN}/frame.html` } }],
      },
      {
        nodeId: "8002",
        backendDOMNodeId: 8002,
        parentId: "8000",
        childIds: [],
        ignored: false,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Deep button" },
        properties: [],
      },
    ],
    iframes: {},
    attributes: {},
  };
  return copy;
}

/** A tab on a recorded page of frames, and a page that answers what the actions ask of it. */
function setup({ capture = "iframe2", fix = (c) => c, children = false, driverOptions = {} } = {}) {
  const clock = fakeClock();
  const page = {
    /** What the page-side functions answer. */
    check: { ok: true },
    judge: { ok: true },
    type: { ok: true, kind: "text" },
    field: (text) => ({ connected: true, active: true, value: text }),
    typed: "",
    /** The browser's geometry: the element's quads, each frame owner's box model, and what is on top. */
    quads: [quad(100, 150, 200, 170)],
    owners: {},
    hit: null,
    /** frameId -> the element that has the focus in that frame's document ({ backendNodeId, localName, frameId? }). */
    focus: {},
    activeSelect: false,
    /** The box that scrolls at an element (SCROLL_AT / SCROLL_STATE). */
    box: { found: true, top: 0, client: 120, scroll: 640 },
    judged: [],
    scrolledFor: [],
    onInsert: null,
  };
  const world = (params) => dbg.frameOfContext(params.contextId);
  const replies = {
    "Runtime.callFunctionOn": (params) => {
      const fn = params.functionDeclaration;
      const value = (v) => ({ result: { value: v } });
      if (fn.includes("jai:sendCheck")) return value(null);
      if (fn.includes("jai:checkClick")) return value(page.check);
      if (fn.includes("jai:judgeHit")) {
        page.judged.push({ objectId: params.objectId, arguments: params.arguments });
        return value(typeof page.judge === "function" ? page.judge(params) : page.judge);
      }
      if (fn.includes("jai:prepareType"))
        return value(typeof page.type === "function" ? page.type(params) : page.type);
      if (fn.includes("jai:readField"))
        return value(typeof page.field === "function" ? page.field(page.typed) : page.field);
      if (fn.includes("jai:scrollAt") || fn.includes("jai:scrollState")) {
        const b = page.box;
        if (!b.found) return value({ ok: false, reason: "none" });
        const max = b.scroll - b.client;
        if (fn.includes("jai:scrollState"))
          return value({ ok: true, self: false, after: b.top, min: 0, max });
        page.scrolledFor.push(params.objectId);
        const before = b.top;
        b.top = Math.min(max, b.top + 0.875 * b.client);
        return value({
          ok: true,
          self: false,
          before,
          after: b.top,
          scrollHeight: b.scroll,
          clientHeight: b.client,
        });
      }
      return NEXT;
    },
    "Runtime.evaluate": (params) => {
      if (params.expression === ACTIVE_ELEMENT) {
        const frameId = world(params);
        const active = page.focus[frameId];
        return active
          ? { result: { type: "object", subtype: "node", objectId: `active:${frameId}` } }
          : { result: { type: "object", subtype: "null", value: null } };
      }
      return { result: { value: page.activeSelect } };
    },
    "DOM.describeNode": (params) => {
      if (!String(params.objectId ?? "").startsWith("active:")) return NEXT;
      const active = page.focus[params.objectId.slice("active:".length)];
      return { node: { ...active } };
    },
    "DOM.getContentQuads": () => ({ quads: page.quads }),
    "DOM.getBoxModel": (params) => ({
      model: page.owners[params.backendNodeId] ?? box(8, 100, 400, 120),
    }),
    "DOM.getNodeForLocation": () => {
      if (!page.hit) throw new Error("No node found at given location");
      return page.hit;
    },
    "Input.insertText": (params) => {
      page.typed = params.text;
      return page.onInsert?.(params) ?? {};
    },
  };
  const port = fakePort({
    clock,
    handlers: replies,
    script: (url) => {
      const name = new URL(url).pathname.slice(1).replace(/\.html$/, "");
      // The frames of other sites get their sessions as the page loads, once the driver's session listens.
      if (children) clock.after(10, () => dbg.attachChildren());
      return { loadMs: 100, title: name, capture: fix(loadCapture(capture)) };
    },
  });
  const dbg = port.debuggerLike;
  const driver = createBrowserDriver({ port, clock, ...driverOptions });
  const call = (signal = new AbortController().signal) => driver.forCall(signal);
  const timed = async (promise) => clock.run(promise);
  const open = async () => timed(call().open({ url: `${ORIGIN}/${capture}.html` }));
  const input = () => dbg.commands.filter((c) => c.method.startsWith("Input."));
  const methods = (from = 0) => dbg.commands.slice(from).map((c) => c.method);
  return { clock, port, driver, call, timed, dbg, page, open, input, methods, driverOptions };
}

/** The element in the page's own document and the frame that holds it, as the focus chain of a field in F1: MAIN holds the iframe. */
const focusInF1 = (backendNodeId, localName = "input") => ({
  MAIN: { backendNodeId: OWNER.F1, localName: "iframe", frameId: "F1" },
  F1: { backendNodeId, localName },
});

/* ---------- resolve ---------- */

test("an element in a frame is resolved in its own frame's world, and the page code runs on that object", async () => {
  for (const [ref, frame, context, node, hitFrame] of [
    [F1_BUTTON, "F1", 101, 28, "F1"],
    // A frame from another origin of the same site is in the page's process too, and is reached through the browser.
    [F2_BUTTON, "F2", 102, 39, "F2"],
    [F3_BUTTON, "F3", 103, 48, "F3"],
  ]) {
    const s = setup();
    const opened = await s.open();
    assert.match(opened.body, new RegExp(`\\[${ref} button`));
    s.page.hit = { frameId: hitFrame, backendNodeId: node };
    const before = s.dbg.commands.length;
    const { isError, outcome } = await s.timed(s.call().click({ n: ref }));
    assert.equal(isError, undefined, `${frame}: ${outcome}`);
    const after = s.dbg.commands.slice(before);
    const resolve = after.find((c) => c.method === "DOM.resolveNode");
    assert.equal(
      resolve.params.executionContextId,
      context,
      `${frame} is resolved in its own world`,
    );
    assert.equal(resolve.params.backendNodeId, node);
    const world = after.find((c) => c.method === "Page.createIsolatedWorld");
    assert.equal(world?.params.frameId ?? frame, frame);
    // The check of the element ran on that object, and nothing in the page's own world was touched for it.
    const check = after.find(
      (c) =>
        c.method === "Runtime.callFunctionOn" &&
        c.params.functionDeclaration.includes("jai:checkClick"),
    );
    assert.equal(check.params.objectId, `node-${node}`);
    assert.equal(
      after.some(
        (c) =>
          c.method === "Runtime.callFunctionOn" &&
          c.params.functionDeclaration.includes("jai:prepareClick"),
      ),
      false,
      "the page's own geometry is not used for an element of a frame",
    );
  }
});

test("a node the page's world is asked for in the wrong frame's context is an error, so the test would notice a wrong world", async () => {
  // The fake refuses a node resolved in another frame's context: this is the control for the test above.
  const s = setup();
  await s.open();
  await s.dbg.sendCommand("Page.createIsolatedWorld", { frameId: "MAIN" });
  await assert.rejects(
    s.dbg.sendCommand("DOM.resolveNode", { backendNodeId: 28, executionContextId: 7 }),
    /not in the context's frame/,
  );
});

test("a ref in a frame is gone once the frame is removed, navigates, or is no longer there", async () => {
  // Removed from the page: the browser says so, and the epoch moves, so the ref names a document that is not the page's.
  for (const how of ["detached", "navigated", "unknown to the browser"]) {
    const s = setup();
    await s.open();
    s.page.hit = { frameId: "F1", backendNodeId: 28 };
    if (how === "detached") s.dbg.emit("Page.frameDetached", { frameId: "F1", reason: "remove" });
    if (how === "navigated")
      s.dbg.emit("Page.frameNavigated", { frame: { id: "F1", parentId: "MAIN" } });
    if (how === "unknown to the browser") s.dbg.removeFrame("F1");
    const before = s.dbg.commands.length;
    const result = await s.timed(s.call().click({ n: F1_BUTTON }));
    assert.equal(result.isError, true, how);
    assert.match(
      result.outcome,
      /^click 1 failed: \[1 button "Frame button"\] is gone \(the page changed\); fresh page below/,
      how,
    );
    assert.deepEqual(s.input(), [], how);
    assert.equal(
      s.dbg.commands
        .slice(before)
        .some(
          (c) =>
            c.method === "Runtime.callFunctionOn" &&
            c.params.functionDeclaration.includes("jai:checkClick"),
        ),
      false,
      `${how}: nothing ran on the old node`,
    );
  }
});

test("a frame detached by a swap (it moved to a process of its own) is gone too, and the other frames are not", async () => {
  const s = setup();
  await s.open();
  s.dbg.emit("Page.frameDetached", { frameId: "F1", reason: "swap" });
  s.page.hit = { frameId: "F3", backendNodeId: 48 };
  const gone = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.match(gone.outcome, /is gone/);
  const fine = await s.timed(s.call().click({ n: F3_BUTTON }));
  assert.equal(fine.isError, undefined, fine.outcome);
});

/* ---------- click: where, and what is on top ---------- */

test("the click point is the middle of the element's box from the browser, after it was scrolled into view, at the page's scale", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.outcome, 'clicked [1 button "Frame button"] · same page');
  const methods = s.methods(before);
  // The element is scrolled into view first; everything measured comes after, owner boxes included.
  const scroll = methods.indexOf("DOM.scrollIntoViewIfNeeded");
  assert.ok(scroll >= 0);
  for (const measured of ["DOM.getContentQuads", "DOM.getBoxModel", "DOM.getNodeForLocation"])
    assert.ok(methods.indexOf(measured) > scroll, `${measured} comes after the scroll`);
  const scrolled = s.dbg.commands
    .slice(before)
    .find((c) => c.method === "DOM.scrollIntoViewIfNeeded");
  assert.deepEqual(scrolled.params, { backendNodeId: 28 });
  const owner = s.dbg.commands.slice(before).find((c) => c.method === "DOM.getBoxModel");
  assert.equal(owner.params.backendNodeId, OWNER.F1);
  const at = s.dbg.commands.slice(before).find((c) => c.method === "DOM.getNodeForLocation");
  assert.deepEqual(at.params.x, 150);
  assert.deepEqual(at.params.y, 160);
  // Input goes to the page's own session, at the point.
  assert.deepEqual(
    s.input().map((c) => [c.params.type, c.params.x, c.params.y, c.sessionId]),
    [
      ["mouseMoved", 150, 160, undefined],
      ["mousePressed", 150, 160, undefined],
      ["mouseReleased", 150, 160, undefined],
    ],
  );
});

test("a click in a frame of the page's own process is called a click only when its element heard the press, in the frame's world", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  const before = s.dbg.commands.length;
  const heard = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(heard.outcome, 'clicked [1 button "Frame button"] · same page');
  const armed = s.dbg.commands
    .slice(before)
    .find(
      (c) =>
        c.method === "Runtime.callFunctionOn" &&
        c.params.functionDeclaration.includes("jai:armClick"),
    );
  assert.equal(armed.params.objectId, "node-28", "armed on the element, in its own frame's world");
  s.dbg.click.received = false;
  const missed = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(missed.isError, true);
  assert.match(
    missed.outcome,
    /^click 1 failed: the click was sent, but \[1 button "Frame button"\] did not report receiving it/,
  );
});

test("a click on an element of a frame that went to another document after the element was checked is not sent", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  // The frame navigates while the click is being placed: the main document is still the one the call began on.
  Object.defineProperty(s.page, "check", {
    get: () => (
      s.dbg.emit("Page.frameNavigated", { frame: { id: "F1", parentId: "MAIN" } }),
      { ok: true }
    ),
    configurable: true,
  });
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^click 1 stopped before its input was sent \(the page changed\); fresh page below/,
  );
  assert.deepEqual(s.input(), [], "no mouse event went to the page around the frame, or into it");
});

test("the hit test takes the page's coordinates: the scroll position is added to the viewport point, the click itself is not", async () => {
  const s = setup();
  await s.open();
  s.dbg.scroll = { x: 40, y: 300 };
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  await s.timed(s.call().click({ n: F1_BUTTON }));
  const at = s.dbg.commands.find((c) => c.method === "DOM.getNodeForLocation");
  assert.deepEqual([at.params.x, at.params.y], [190, 460]);
  assert.deepEqual(
    s.input().map((c) => [c.params.x, c.params.y]),
    [
      [150, 160],
      [150, 160],
      [150, 160],
    ],
  );
});

test("in a pane of another size, the viewport that clips is the pane's, and the click goes out as measured, unscaled", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  s.page.quads = [quad(300, 400, 500, 440)];
  s.page.owners[OWNER.F1] = box(100, 300, 800, 300);
  // A pane 400 high does not show an element at y 400..440: nothing is clicked (at 1280x800 it is in view).
  await s.timed(s.driver.setViewport({ width: 640, height: 400 }));
  const refused = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(refused.isError, true);
  assert.match(refused.outcome, /is outside the part of the page that can be seen/);
  assert.deepEqual(s.input(), []);
  await s.timed(s.driver.setViewport({ width: 1000, height: 700 }));
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, undefined, result.outcome);
  const at = s.dbg.commands.filter((c) => c.method === "DOM.getNodeForLocation").pop();
  assert.deepEqual([at.params.x, at.params.y], [400, 420]);
  assert.deepEqual(
    s.input().map((c) => [c.params.type, c.params.x, c.params.y]),
    [
      ["mouseMoved", 400, 420],
      ["mousePressed", 400, 420],
      ["mouseReleased", 400, 420],
    ],
  );
});

test("the viewport that clips the element is the pane's in each direction: the middle of what is shown, not of what is laid out", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  s.page.quads = [quad(300, 400, 500, 440)];
  s.page.owners[OWNER.F1] = box(100, 300, 800, 300);
  // The pane shows x up to 450 and y up to 430 of an element at x 300..500, y 400..440.
  await s.timed(s.driver.setViewport({ width: 450, height: 430 }));
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.deepEqual(
    s.input().map((c) => [c.params.x, c.params.y]),
    [
      [375, 415],
      [375, 415],
      [375, 415],
    ],
  );
});

test("the part of the element that its frame shows and the viewport shows is where the click goes", async () => {
  // The element reaches past the right edge of its frame's content area (8+2 .. 8+400-2): only the part inside it can be clicked.
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  s.page.quads = [quad(300, 150, 700, 170)];
  await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(s.input()[0].params.x, 353);
  // Past the bottom and the right of the viewport as well: only what all of them show.
  const t = setup();
  await t.open();
  t.page.hit = { frameId: "F1", backendNodeId: 28 };
  t.page.owners[OWNER.F1] = box(1000, 700, 600, 400);
  t.page.quads = [quad(1100, 750, 1500, 900)];
  await t.timed(t.call().click({ n: F1_BUTTON }));
  assert.deepEqual([t.input()[0].params.x, t.input()[0].params.y], [1190, 775]);
});

test("an element outside what its frame and the viewport show is offscreen, and nothing is clicked", async () => {
  const s = setup();
  await s.open();
  s.page.quads = [quad(1400, 150, 1500, 170)];
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^click 1 failed: .* is outside the part of the page that can be seen/,
  );
  assert.deepEqual(s.input(), []);
  assert.equal(
    s.dbg.commands.some((c) => c.method === "DOM.getNodeForLocation"),
    false,
  );
});

test("an element with no box is not visible; one that is not rendered answers the same", async () => {
  const s = setup();
  await s.open();
  s.page.quads = [];
  const none = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.match(none.outcome, /^click 1 failed: .* is not visible/);
  s.page.quads = [quad(10, 10, 10, 10)];
  const flat = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.match(flat.outcome, /^click 1 failed: .* is not visible/);
  assert.deepEqual(s.input(), []);
});

test("what the page-side checks refuse inside a frame is refused: a select, a file input, a disabled button", async () => {
  const s = setup();
  await s.open();
  for (const [check, text] of [
    [{ ok: false, reason: "select" }, /is a select list, which clicking cannot open/],
    [{ ok: false, reason: "file" }, /opens a file chooser; use upload/],
    [
      { ok: false, reason: "file", directory: true },
      /opens a folder chooser, and file upload is not available/,
    ],
    [{ ok: false, reason: "disabled" }, /is disabled/],
    [{ ok: false, reason: "not-visible" }, /is not visible/],
    [
      { ok: false, reason: "unsupported-input", what: "date" },
      /is a "date" input, which opens a native picker/,
    ],
  ]) {
    s.page.check = check;
    const result = await s.timed(s.call().click({ n: F1_BUTTON }));
    assert.equal(result.isError, true);
    assert.match(result.outcome, text);
  }
  assert.deepEqual(s.input(), []);
  // None of them measured anything: the checks come before any geometry.
  assert.equal(
    s.dbg.commands.some((c) => c.method === "DOM.scrollIntoViewIfNeeded"),
    false,
  );
});

test("what is on top is judged at the top level: an element of the parent over the frame covers its button", async () => {
  const s = setup();
  await s.open();
  // The node on top at the point is in the page's own document, not in the frame.
  s.page.hit = { frameId: "MAIN", backendNodeId: 22 };
  s.page.judge = { ok: false, reason: "covered", by: 'div#cover "Cookie banner"' };
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^click 1 failed: \[1 button "Frame button"\] is covered by "div#cover \\"Cookie banner\\""; close what is in the way/,
  );
  assert.deepEqual(s.input(), []);
  // The covering node was resolved in the world of its own frame (the page's), and the judge was not given the button: another
  // frame's node can never be on it.
  const resolved = s.dbg.commands.filter((c) => c.method === "DOM.resolveNode").at(-1);
  assert.deepEqual([resolved.params.backendNodeId, resolved.params.executionContextId], [22, 7]);
  assert.deepEqual(s.page.judged.at(-1).arguments, []);
});

test("what is on top in the element's own frame is judged against the element itself", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 31 };
  s.page.judge = (params) =>
    params.arguments.length === 1 && params.arguments[0].objectId === "node-28"
      ? { ok: true }
      : { ok: false, reason: "covered", by: "wrong" };
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, undefined, result.outcome);
  const resolved = s.dbg.commands.filter((c) => c.method === "DOM.resolveNode").at(-1);
  assert.deepEqual([resolved.params.backendNodeId, resolved.params.executionContextId], [31, 101]);
  // A select on top (a card that holds one) opens a native menu: refused, not clicked.
  const n = setup();
  await n.open();
  n.page.hit = { frameId: "F1", backendNodeId: 31 };
  n.page.judge = { ok: false, reason: "select" };
  const refused = await n.timed(n.call().click({ n: F1_BUTTON }));
  assert.match(refused.outcome, /is a select list, which clicking cannot open/);
  assert.deepEqual(n.input(), []);
});

test("nothing found on top at the point is covered by nothing", async () => {
  const s = setup();
  await s.open();
  s.page.hit = null;
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.match(result.outcome, /is covered by "nothing"/);
  assert.deepEqual(s.input(), []);
});

test("a frame that is scaled, rotated or flipped is refused: a click cannot be placed in it", async () => {
  const upright = box(8, 100, 400, 120);
  const cases = {
    scaled: { ...upright, border: box(8, 100, 200, 60).border },
    rotated: { ...upright, border: [100, 100, 160, 130, 100, 160, 40, 130] },
    // Turned a quarter: axis-aligned, and the size differs unless the frame is square.
    quarter: { ...upright, border: [408, 100, 408, 500, 288, 500, 288, 100] },
    flipped: { ...upright, border: [408, 100, 8, 100, 8, 220, 408, 220] },
    turnedOver: { ...upright, border: [408, 220, 8, 220, 8, 100, 408, 100] },
  };
  for (const [name, model] of Object.entries(cases)) {
    const s = setup();
    await s.open();
    s.page.hit = { frameId: "F1", backendNodeId: 28 };
    s.page.owners[OWNER.F1] = model;
    const result = await s.timed(s.call().click({ n: F1_BUTTON }));
    assert.equal(result.isError, true, name);
    assert.match(
      result.outcome,
      /^click 1 failed: .* is in a frame that is scaled, rotated or flipped/,
      name,
    );
    assert.deepEqual(s.input(), [], name);
  }
  // A default frame has a border: its box is bigger than its content, and that is not a transform.
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  s.page.owners[OWNER.F1] = box(8, 100, 400.4, 120.6, 3);
  const result = await s.timed(s.call().click({ n: F1_BUTTON }));
  assert.equal(result.isError, undefined, result.outcome);
});

test("a frame inside a frame: every frame around the element is measured, and the point is where all of them show it", async () => {
  const s = setup({ fix: nested });
  const opened = await s.open();
  const deep = Number(/\[(\d+) button "Deep button"\]/.exec(opened.body)[1]);
  s.page.hit = { frameId: "F4", backendNodeId: 8002 };
  // F4's box in F1's document, and F1's in the page: the element reaches beyond the inner frame's content area on the left.
  s.page.owners[7001] = box(100, 200, 300, 100);
  s.page.owners[OWNER.F1] = box(50, 100, 600, 400);
  s.page.quads = [quad(50, 220, 250, 250)];
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().click({ n: deep }));
  assert.equal(result.isError, undefined, result.outcome);
  const commands = s.dbg.commands.slice(before);
  const resolve = commands.find((c) => c.method === "DOM.resolveNode");
  assert.deepEqual([resolve.params.backendNodeId, resolve.params.executionContextId], [8002, 104]);
  const owners = commands
    .filter((c) => c.method === "DOM.getFrameOwner")
    .map((c) => c.params.frameId);
  assert.deepEqual(owners, ["F4", "F1"]);
  assert.deepEqual(
    commands.filter((c) => c.method === "DOM.getBoxModel").map((c) => c.params.backendNodeId),
    [7001, OWNER.F1, 7001, OWNER.F1, 7001, OWNER.F1, 7001, OWNER.F1],
  );
  // The inner frame's content starts at x 102: the visible part is 102..250.
  assert.equal(s.input()[0].params.x, 176);
  assert.equal(s.input()[0].params.y, 235);
});

test("a click is stopped before it is placed when the call is stopped", async () => {
  const s = setup();
  await s.open();
  s.page.hit = { frameId: "F1", backendNodeId: 28 };
  const stop = new AbortController();
  const pending = s.call(stop.signal).click({ n: F1_BUTTON });
  stop.abort();
  await assert.rejects(s.timed(pending), /abort/i);
  assert.deepEqual(s.input(), []);
});

/* ---------- type ---------- */

test("type into a field of a frame: its world, the focus followed from the top down, the text, the field read back", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^typed "Ada" into \[2 textbox "Frame input"\] · same page/);
  const commands = s.dbg.commands.slice(before);
  const resolve = commands.find((c) => c.method === "DOM.resolveNode");
  assert.deepEqual([resolve.params.backendNodeId, resolve.params.executionContextId], [29, 101]);
  // The focus was read from the top (MAIN, then F1) before the text went in.
  const walk = commands.filter(
    (c) => c.method === "Runtime.evaluate" && c.params.expression === ACTIVE_ELEMENT,
  );
  assert.deepEqual(
    walk.map((c) => s.dbg.frameOfContext(c.params.contextId)),
    ["MAIN", "F1", "MAIN", "F1"],
  );
  const insert = commands.findIndex((c) => c.method === "Input.insertText");
  const firstWalk = commands.findIndex(
    (c) => c.method === "Runtime.evaluate" && c.params.expression === ACTIVE_ELEMENT,
  );
  assert.ok(firstWalk >= 0 && firstWalk < insert, "the focus is checked before the text is sent");
  assert.equal(commands[insert].sessionId, undefined, "text goes to the page's own session");
  assert.equal(s.page.typed, "Ada");
});

test("text is not sent when the page's focus is not on the field in the frame: the field of the page around it has it", async () => {
  const s = setup();
  await s.open();
  // The frame's own document still says its field is the active element, but the page's focus is on a field of the page itself.
  s.page.focus = {
    MAIN: { backendNodeId: 55, localName: "input" },
    F1: { backendNodeId: 29, localName: "input" },
  };
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^type 2 failed: the page moved the focus away from \[2 textbox "Frame input"\] as it was focused/,
  );
  assert.equal(
    s.dbg.commands.some((c) => c.method === "Input.insertText"),
    false,
    "no text was sent",
  );
});

test("text is not sent when the focus is on another field of the same frame, or on nothing", async () => {
  for (const focus of [
    {
      MAIN: { backendNodeId: OWNER.F1, localName: "iframe", frameId: "F1" },
      F1: { backendNodeId: 28, localName: "button" },
    },
    { MAIN: { backendNodeId: OWNER.F1, localName: "iframe", frameId: "F1" } },
    {},
  ]) {
    const s = setup();
    await s.open();
    s.page.focus = focus;
    const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
    assert.match(result.outcome, /moved the focus away/);
    assert.equal(
      s.dbg.commands.some((c) => c.method === "Input.insertText"),
      false,
    );
  }
});

test("text is not sent when the focus is on the field of another frame that has the same node id: the frame is part of the answer", async () => {
  // Node ids mean something within one process only, and a frame is where a node is: the same id in another frame is another node.
  const s = setup();
  await s.open();
  s.page.focus = {
    MAIN: { backendNodeId: OWNER.F2, localName: "iframe", frameId: "F2" },
    F2: { backendNodeId: 29, localName: "input" },
  };
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
  assert.match(result.outcome, /moved the focus away/);
  assert.equal(
    s.dbg.commands.some((c) => c.method === "Input.insertText"),
    false,
  );
  // The same node id in the field's own frame is the field.
  s.page.focus = focusInF1(29);
  const fine = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
  assert.equal(fine.isError, undefined, fine.outcome);
});

test("a field of the page itself is typed into only while the page's focus is on it, not on a frame that took it after the field was focused", async () => {
  // iframe2: the page's own button 22 stands for a field (the page-side fake accepts it).
  const s = setup();
  const opened = await s.open();
  const field = Number(/\[(\d+) button "Top button"\]/.exec(opened.body)[1]);
  // A frame has the focus (a script, a timer, the frame's own autofocus): the text would go into the frame's field.
  s.page.focus = focusInF1(29);
  const taken = await s.timed(s.call().type({ n: field, text: "Ada" }));
  assert.equal(taken.isError, true);
  assert.match(
    taken.outcome,
    /^type \d+ failed: the page moved the focus away from \[\d+ button "Top button"\]/,
  );
  assert.equal(
    s.dbg.commands.some((c) => c.method === "Input.insertText"),
    false,
  );
  // The focus is on the field: the text is sent.
  s.page.focus = { MAIN: { backendNodeId: 22, localName: "input" } };
  const fine = await s.timed(s.call().type({ n: field, text: "Ada" }));
  assert.equal(fine.isError, undefined, fine.outcome);
  assert.equal(s.page.typed, "Ada");
});

test("with a frame from another site on the page and the focus on a field of the page itself, type with submit presses Enter", async () => {
  const s = setup({ capture: "iframe", children: true });
  const opened = await s.open();
  const field = Number(/\[(\d+) button "Top button"\]/.exec(opened.body)[1]);
  // Top button is node 21 of the page's own document.
  s.page.focus = { MAIN: { backendNodeId: 21, localName: "input" } };
  s.page.activeSelect = false;
  const result = await s.timed(s.call().type({ n: field, text: "Ada", submit: true }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^typed "Ada" into \[\d+ button "Top button"\] and pressed Enter/);
  assert.deepEqual(
    s
      .input()
      .filter((c) => c.method === "Input.dispatchKeyEvent")
      .map((c) => [c.params.type, c.params.key]),
    [
      ["keyDown", "Enter"],
      ["keyUp", "Enter"],
    ],
  );
});

test("text is not sent into a field of the page's own process while the focus is in a frame from another site: the walk follows it there", async () => {
  const s = setup({ capture: "iframe", children: true });
  await s.open();
  // MAIN's active element is the iframe element of F2, which lives in a process of its own: the focus is inside it (not on F1's field).
  s.page.focus = { MAIN: { backendNodeId: 18, localName: "iframe", frameId: "F2" } };
  const result = await s.timed(s.call().type({ n: 2, text: "Ada" }));
  assert.match(result.outcome, /moved the focus away/);
  assert.equal(
    s.dbg.commands.some((c) => c.method === "Input.insertText"),
    false,
  );
  // The walk went into F2's own session to look.
  assert.ok(
    s.dbg.commands.some(
      (c) =>
        c.method === "Runtime.evaluate" &&
        c.params.expression === ACTIVE_ELEMENT &&
        c.sessionId === "sf2",
    ),
  );
});

test("the focus that moves while the text is entered is told: the browser reads the frame's field as no longer active", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  // The page takes the focus as the text arrives: the frame's own document then no longer has the field as its active element.
  s.page.onInsert = () => {
    s.page.field = { connected: true, active: false, value: "Ada" };
    return {};
  };
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada" }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /the page moved the focus away from \[2 textbox "Frame input"\] while the text was entered/,
  );
});

test("a password field in a frame is refused: by the snapshot's attributes, and by the page-side check in the frame's world", async () => {
  // The attributes the snapshot read say it is a password: refused before the node is even resolved.
  const s = setup({
    fix: (c) => {
      c.frames.f1.attributes["29"] = ["type", "password"];
      return c;
    },
  });
  await s.open();
  s.page.focus = focusInF1(29);
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "hunter2" }));
  assert.match(result.outcome, /is a password field, or may be one/);
  assert.equal(
    s.dbg.commands
      .slice(before)
      .some((c) => c.method === "DOM.resolveNode" || c.method === "Input.insertText"),
    false,
  );
  // A field that looked plain: the page-side check, run in the frame's world, finds it masked.
  const t = setup();
  await t.open();
  t.page.focus = focusInF1(29);
  t.page.type = { ok: false, reason: "password" };
  const refused = await t.timed(t.call().type({ n: F1_INPUT, text: "hunter2" }));
  assert.match(refused.outcome, /is a password field, or may be one/);
  assert.equal(
    t.dbg.commands.some((c) => c.method === "Input.insertText"),
    false,
  );
  // ...and when the text went in before the field turned out to be one, it is not read back and the field stays refused.
  const u = setup();
  await u.open();
  u.page.focus = focusInF1(29);
  u.page.field = { secret: true };
  const late = await u.timed(u.call().type({ n: F1_INPUT, text: "x" }));
  assert.match(late.outcome, /is a password field, or may be one/);
  const again = await u.timed(u.call().type({ n: F1_INPUT, text: "y" }));
  assert.match(again.outcome, /is a password field, or may be one/);
  assert.equal(u.dbg.commands.filter((c) => c.method === "Input.insertText").length, 1);
});

test("fill: fields of the page and of a frame go in one call, each in its own world", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  const result = await s.timed(s.call().fill({ fields: [{ n: F1_INPUT, text: "Ada" }] }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^filled 1 field \(2\)/);
  assert.equal(s.page.typed, "Ada");
});

/* ---------- Enter and the arrow keys: a select list in a frame ---------- */

test("Enter after typing into a field of a frame is not sent when the frame went to another document after the text went in", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  // The frame goes on by itself (the main document is the one the call began on).
  s.page.onInsert = () => {
    s.dbg.emit("Page.frameNavigated", { frame: { id: "F1", parentId: "MAIN" } });
    return {};
  };
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada", submit: true }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(
    result.outcome,
    /^typed into \[2 textbox "Frame input"\] · Enter was not sent: the page moved on after the text went in/,
  );
  assert.equal(
    s.input().filter((c) => c.method === "Input.dispatchKeyEvent").length,
    0,
    "no Enter went to the page around the frame, or into the new document",
  );
});

test("Enter after typing is not sent when the focus is on a select list in a frame", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  // After the text went in, the page moved the focus to a select inside the frame.
  s.page.onInsert = () => {
    s.page.activeSelect = "frame";
    s.page.focus = focusInF1(33, "select");
    return {};
  };
  s.page.field = { connected: true, active: true, value: "Ada" };
  const result = await s.timed(s.call().type({ n: F1_INPUT, text: "Ada", submit: true }));
  // The focus is no longer on the field: the text may be in another place.
  assert.equal(result.isError, true);
  assert.equal(s.input().filter((c) => c.method === "Input.dispatchKeyEvent").length, 0);
});

test("press Enter and the arrows are refused while a select list in a frame has the focus", async () => {
  for (const key of ["Enter", "ArrowDown", "ArrowUp"]) {
    const s = setup();
    await s.open();
    s.page.activeSelect = "frame";
    s.page.focus = focusInF1(33, "select");
    const result = await s.timed(s.call().press({ key }));
    assert.equal(result.isError, true, key);
    assert.match(result.outcome, new RegExp(`^press ${key} failed: a select list has the focus`));
    assert.deepEqual(s.input(), [], key);
  }
});

test("press Enter is sent when the focus in a frame is not on a select list", async () => {
  const s = setup();
  await s.open();
  s.page.activeSelect = "frame";
  s.page.focus = focusInF1(29, "input");
  const result = await s.timed(s.call().press({ key: "Enter" }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.equal(s.input().length, 2);
});

/* ---------- press with n ---------- */

test("press PageDown with an element in a frame scrolls the box around it in the frame's world", async () => {
  const s = setup();
  await s.open();
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().press({ key: "PageDown", n: F1_BUTTON }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^scrolled the box around \[1 button "Frame button"\] down 105 px/);
  const resolve = s.dbg.commands.slice(before).find((c) => c.method === "DOM.resolveNode");
  assert.deepEqual([resolve.params.backendNodeId, resolve.params.executionContextId], [28, 101]);
  assert.deepEqual(s.page.scrolledFor, ["node-28"]);
  assert.deepEqual(s.input(), [], "no key or mouse event: the box scrolls by its own methods");
});

test("press with n in a frame with no box that scrolls says so for the frame, and does not send the page's advice", async () => {
  const s = setup();
  await s.open();
  s.page.box.found = false;
  const result = await s.timed(s.call().press({ key: "PageDown", n: F1_BUTTON }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /not inside a box of its frame that scrolls up and down/);
  assert.doesNotMatch(result.outcome, /scroll the page$/);
});

/* ---------- the focus walk ---------- */

test("the focus is followed down through nested frames to the element that has it", async () => {
  const s = setup({ fix: nested });
  await s.open();
  s.page.focus = {
    MAIN: { backendNodeId: OWNER.F1, localName: "iframe", frameId: "F1" },
    F1: { backendNodeId: 7001, localName: "iframe", frameId: "F4" },
    F4: { backendNodeId: 8002, localName: "button" },
  };
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  const active = await s.clock.run(session.activeElement("g"));
  assert.deepEqual(active, {
    kind: "element",
    frameId: "F4",
    backendNodeId: 8002,
    localName: "button",
  });
  // Nothing has the focus. (A frame of another process is followed into its own session: browser-oopif.test.mjs.)
  s.page.focus = {};
  assert.deepEqual(await s.clock.run(session.activeElement("g")), { kind: "none" });
});

test("a frame that goes away while the focus is followed is a focus that cannot be named, not an error", async () => {
  const s = setup();
  await s.open();
  s.page.focus = focusInF1(29);
  s.dbg.removeFrame("F1");
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  assert.deepEqual(await s.clock.run(session.activeElement("g")), { kind: "unknown" });
});
