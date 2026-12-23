import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserDriver } from "../src/browser-driver.ts";
import { ACTIVE_ELEMENT } from "../src/browser-page.ts";
import { createCdpSession } from "../src/browser-cdp.ts";
import { fakeClock } from "./fixtures/fake-clock.mjs";
import { NEXT, loadCapture } from "./fixtures/fake-debugger.mjs";
import { fakePort } from "./fixtures/fake-browser-port.mjs";

// Acting inside frames of another process (stage C3, PR 3b): click, type, fill and press with an element number on elements of a
// frame from another site (a child session of its own), of a frame inside it (the same process as it), and of a frame of another site
// inside that one (a session of its own again, attached by the outer one's). The fake page is strict about sessions the way the
// browser is (test/fixtures/fake-debugger.mjs): a node id, an object id and a frame id mean something only in the session that holds
// them, so a command sent to the wrong session is an error, not an answer. Its geometry is keyed by session and node, so an offset
// that was not added or a box taken from the wrong session changes the point the click goes to. Real pages are exercised by
// browser-oopif-electron.test.mjs.

const ORIGIN = "http://127.0.0.1:8790";
const clone = (x) => JSON.parse(JSON.stringify(x));

/** iframe.json: the page's own process holds F1 (same origin) and F3 (srcdoc); F2 has the session `sf2`. */
const F2_OWNER = 18;
const F2_BUTTON = 7;
const F2_INPUT = 8;
/** Added by `deep`: F5 is inside F2 (the same process), F6 is another site again (session `sf6`). */
const F5_OWNER = 9001;
const F6_OWNER = 9002;
const F5_BUTTON = 9102;
const F6_BUTTON = 9202;
const F6_INPUT = 9203;
const F2_SECRET = 9300;
const TOP_BUTTON = 21;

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
const quad = (left, top, right, bottom) => [left, top, right, top, right, bottom, left, bottom];

const node = (id, parent, role, name, childIds = []) => ({
  nodeId: String(id),
  backendDOMNodeId: id,
  ...(parent === null ? {} : { parentId: String(parent) }),
  childIds: childIds.map(String),
  ignored: false,
  role: { type: "role", value: role },
  name: { type: "computedString", value: name },
  properties: [],
});

/** F2 also holds an inner frame F5 (its process), a frame F6 from another site (its own session), and a password field. */
function deep(capture) {
  const copy = clone(capture);
  const f2 = copy.frames.f2;
  const root = f2.nodes.find((n) => !n.parentId);
  f2.nodes.push(
    node(F5_OWNER, root.nodeId, "Iframe", "Inner"),
    node(F6_OWNER, root.nodeId, "Iframe", "Third"),
    node(F2_SECRET, root.nodeId, "textbox", "Card number"),
  );
  root.childIds.push(String(F5_OWNER), String(F6_OWNER), String(F2_SECRET));
  f2.iframes[String(F5_OWNER)] = "f5";
  f2.iframes[String(F6_OWNER)] = "f6";
  f2.attributes[String(F2_SECRET)] = ["type", "password"];
  const frame = (key, url, nodes, extra = {}) => {
    copy.frames[key] = {
      scope: `|${key}|1`,
      url,
      nodes,
      iframes: {},
      attributes: {},
      unchecked: [],
      ...extra,
    };
  };
  frame("f5", "http://localhost:8790/frame.html", [
    { ...node(9100, null, "RootWebArea", "Inner", [9102, 9103]), properties: [] },
    node(9102, 9100, "button", "Inner button"),
    node(9103, 9100, "textbox", "Inner input"),
  ]);
  frame(
    "f6",
    "http://other.localhost:8790/frame.html",
    [
      node(9200, null, "RootWebArea", "Third", [9202, 9203]),
      node(9202, 9200, "button", "Third button"),
      node(9203, 9200, "textbox", "Third input"),
    ],
    { session: "sf6", scope: "sf6|f6|1" },
  );
  return copy;
}

/** The ref of the first element with this role and a name that starts with `name`, after `after` (a marker's start) when given. */
function ref(body, role, name, after) {
  let text = body;
  if (after) {
    const at = text.indexOf(after);
    assert.ok(at >= 0, `no ${after} in:\n${body}`);
    text = text.slice(at);
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(text);
  assert.ok(match, `no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

const at = (sessionId, id) => `${sessionId ?? ""}:${id}`;
/** The focus table's key: a frame of the page's own session by its id, a frame of a child session as `session/frame`. */
const fkey = (sessionId, frameId) => (sessionId ? `${sessionId}/${frameId}` : frameId);

/** A tab on the recorded page, with its frames' sessions attached, and a page that answers what the actions ask of it. */
function setup({ capture = "iframe", fix = deep, driverOptions = {} } = {}) {
  const clock = fakeClock();
  const page = {
    check: { ok: true },
    /** What the page-side judge says; a function gets the call's params. */
    judge: { ok: true },
    judged: [],
    type: { ok: true, kind: "text" },
    typed: [],
    field: (text) => ({ connected: true, active: true, value: text }),
    prepared: [],
    /** "session:node" -> quads / box model of the element in its own session's viewport. */
    quads: {},
    boxes: {},
    scrolled: [],
    /** session ("" for the page's) -> what is on top there: a hit, or a function of the call's params. */
    hits: {},
    hitCalls: [],
    /** fkey -> the element that has the focus in that frame's document ({ backendNodeId, localName, frameId? }). */
    focus: {},
    activeSelect: false,
    box: { found: true, top: 0, client: 120, scroll: 640 },
    scrolledFor: [],
    onInsert: null,
    /** Throws once for the next call of this method (the session went away under it). */
    failOnce: {},
    /** The session whose `Target.setAutoAttach` fails (the frames inside it are then not set up to start paused). */
    autoAttachFails: null,
  };
  const world = (params) => dbg.frameOfContext(params.contextId);
  const replies = {
    "Target.setAutoAttach": (_params, sessionId) => {
      if (page.autoAttachFails && sessionId === page.autoAttachFails)
        throw new Error("not supported here");
      return NEXT;
    },
    "Runtime.callFunctionOn": (params, sessionId) => {
      const fn = params.functionDeclaration;
      const value = (v) => ({ result: { value: v } });
      if (page.failOnce["Runtime.callFunctionOn"]) {
        const error = page.failOnce["Runtime.callFunctionOn"];
        page.failOnce["Runtime.callFunctionOn"] = null;
        throw new Error(error);
      }
      if (fn.includes("jai:sendCheck")) return value(null);
      if (fn.includes("jai:checkClick")) return value(page.check);
      if (fn.includes("jai:judgeHit")) {
        page.judged.push({ objectId: params.objectId, sessionId, arguments: params.arguments });
        return value(typeof page.judge === "function" ? page.judge(params, sessionId) : page.judge);
      }
      if (fn.includes("jai:prepareType")) {
        page.prepared.push({ objectId: params.objectId, sessionId, at: dbg.commands.length });
        return value(typeof page.type === "function" ? page.type(params, sessionId) : page.type);
      }
      if (fn.includes("jai:readField")) {
        const last = page.typed.at(-1)?.text ?? "";
        return value(typeof page.field === "function" ? page.field(last) : page.field);
      }
      if (fn.includes("jai:scrollAt") || fn.includes("jai:scrollState")) {
        const b = page.box;
        if (!b.found) return value({ ok: false, reason: "none" });
        const max = b.scroll - b.client;
        if (fn.includes("jai:scrollState"))
          return value({ ok: true, self: false, after: b.top, min: 0, max });
        page.scrolledFor.push({ objectId: params.objectId, sessionId });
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
    "Runtime.evaluate": (params, sessionId) => {
      if (params.expression === ACTIVE_ELEMENT) {
        const frameId = world(params);
        const active = page.focus[fkey(sessionId, frameId)];
        return active
          ? {
              result: {
                type: "object",
                subtype: "node",
                objectId: `active:${sessionId ?? ""}:${frameId}`,
              },
            }
          : { result: { type: "object", subtype: "null", value: null } };
      }
      return { result: { value: page.activeSelect } };
    },
    "DOM.describeNode": (params, sessionId) => {
      if (!String(params.objectId ?? "").startsWith("active:")) return NEXT;
      const [, session, frameId] = params.objectId.split(":");
      // An object id means something only in the session that made it.
      if (session !== (sessionId ?? "")) throw new Error("Could not find object with given id");
      return { node: { ...page.focus[fkey(session || undefined, frameId)] } };
    },
    "DOM.scrollIntoViewIfNeeded": (params, sessionId) => {
      page.scrolled.push({
        sessionId,
        backendNodeId: params.backendNodeId,
        at: dbg.commands.length,
      });
      if (!page.quads[at(sessionId, params.backendNodeId)])
        throw new Error("Could not find node with given id");
      return {};
    },
    "DOM.getContentQuads": (params, sessionId) => {
      const quads = page.quads[at(sessionId, params.backendNodeId)];
      if (!quads) throw new Error("Could not find node with given id");
      return { quads };
    },
    "DOM.getBoxModel": (params, sessionId) => {
      const model = page.boxes[at(sessionId, params.backendNodeId)];
      if (!model) throw new Error("Could not find node with given id");
      // A function is a box that moves while the frames around it scroll: it answers with where it is at that call.
      return { model: typeof model === "function" ? model() : model };
    },
    "DOM.getNodeForLocation": (params, sessionId) => {
      page.hitCalls.push({ sessionId, x: params.x, y: params.y });
      const hit = page.hits[sessionId ?? ""];
      const found = typeof hit === "function" ? hit(params) : hit;
      if (!found) throw new Error("No node found at given location");
      return found;
    },
    "Input.insertText": (params) => {
      page.typed.push({ text: params.text, at: dbg.commands.length });
      return page.onInsert?.(params) ?? {};
    },
  };
  const port = fakePort({
    clock,
    handlers: replies,
    script: (url) => {
      const name = new URL(url).pathname.slice(1).replace(/\.html$/, "");
      // The frames of other sites get their sessions as the page loads, once the driver's session listens.
      clock.after(10, () => dbg.attachChildren());
      return { loadMs: 100, title: name, capture: fix(loadCapture(capture)) };
    },
  });
  const dbg = port.debuggerLike;
  const driver = createBrowserDriver({ port, clock, ...driverOptions });
  const call = (signal = new AbortController().signal) => driver.forCall(signal);
  const timed = async (promise) => clock.run(promise);
  const open = async () => timed(call().open({ url: `${ORIGIN}/${capture}.html` }));
  const input = () => dbg.commands.filter((c) => c.method.startsWith("Input."));
  const mouse = () => input().filter((c) => c.method === "Input.dispatchMouseEvent");
  const methods = (from = 0) => dbg.commands.slice(from).map((c) => c.method);
  return { clock, port, driver, call, timed, dbg, page, open, input, mouse, methods };
}

/**
 * The geometry of a button of F2 in sf2 (its box in the frame's own viewport) and of F2's element in the page: the frame's border and
 * padding are 15 px, so its content starts at (55, 135) and the border box at (40, 120). The element is a 100x22 box at (20, 30) of
 * the frame, whose middle is (70, 41) there and (125, 176) in the page.
 */
function geometry(s) {
  s.page.quads[at("sf2", F2_BUTTON)] = [quad(20, 30, 120, 52)];
  s.page.quads[at("sf2", F2_INPUT)] = [quad(20, 70, 220, 92)];
  s.page.boxes[at(undefined, F2_OWNER)] = box(40, 120, 524, 274, 15);
  // The page shows the frame's element at the middle of that point, and the frame shows the button there.
  s.page.hits[""] = { frameId: "MAIN", backendNodeId: F2_OWNER };
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_BUTTON };
}

/** F6 inside F2: its element is at (30, 200) of F2's content (content origin (30, 200) after a 15 px border and padding). */
function deepGeometry(s) {
  geometry(s);
  s.page.boxes[at("sf2", F6_OWNER)] = box(15, 185, 400, 260, 15);
  s.page.quads[at("sf6", F6_BUTTON)] = [quad(10, 10, 60, 30)];
  s.page.quads[at("sf6", F6_INPUT)] = [quad(10, 50, 110, 70)];
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F6_OWNER };
  s.page.hits.sf6 = { frameId: "F6", backendNodeId: F6_BUTTON };
}

/* ---------- resolve ---------- */

test("a frame whose own frames could not be made ready is told in the outcome, once", async () => {
  const s = setup();
  s.page.autoAttachFails = "sf2";
  const opened = await s.open();
  const read = await s.timed(s.call().read({}));
  const note =
    /a frame could not be prepared: the frames inside it are not guarded against print\(\) and file choosers \(not supported here\)/;
  assert.deepEqual(
    [opened, read].map((result) => note.test(result.outcome)).filter(Boolean),
    [true],
    "one call told it, and not the other",
  );
  // The frame itself is read and driven all the same.
  assert.match(opened.body, /\(iframe "Cross origin frame" localhost:8790\)/);
});

test("an element in a frame from another site is resolved and acted on in the session that owns its frame", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  assert.match(opened.body, /\(iframe "Cross origin frame" localhost:8790\)/);
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.equal(result.outcome, `clicked [${button} button "Frame button"] · same page`);
  const commands = s.dbg.commands.slice(before);
  const world = commands.find((c) => c.method === "Page.createIsolatedWorld");
  assert.deepEqual([world.params.frameId, world.sessionId], ["F2", "sf2"]);
  const resolve = commands.find((c) => c.method === "DOM.resolveNode");
  assert.deepEqual(
    [resolve.params.backendNodeId, resolve.params.executionContextId, resolve.sessionId],
    [F2_BUTTON, 102, "sf2"],
  );
  // The page-side check ran on that object, in that session, and the page's own geometry was not used.
  const check = commands.find(
    (c) =>
      c.method === "Runtime.callFunctionOn" &&
      c.params.functionDeclaration.includes("jai:checkClick"),
  );
  assert.deepEqual([check.params.objectId, check.sessionId], [`node-sf2-${F2_BUTTON}`, "sf2"]);
  assert.equal(
    commands.some(
      (c) =>
        c.method === "Runtime.callFunctionOn" &&
        c.params.functionDeclaration.includes("jai:prepareClick"),
    ),
    false,
  );
  // The element was scrolled into view in its own session, and the input went to the page's own session.
  assert.deepEqual(
    s.page.scrolled.map((x) => [x.sessionId, x.backendNodeId]),
    [["sf2", F2_BUTTON]],
  );
  assert.equal(s.mouse().length, 3);
  assert.ok(s.mouse().every((c) => c.sessionId === undefined));
});

test("a frame's address and origin come from its own session's frame tree, and a frame inside it from the same tree", async () => {
  const s = setup();
  const opened = await s.open();
  // The page's own tree has none of the frames of another process; each of theirs is asked in its own session.
  const trees = s.dbg.commands.filter((c) => c.method === "Page.getFrameTree");
  assert.ok(trees.some((c) => c.sessionId === "sf2"));
  assert.ok(trees.some((c) => c.sessionId === "sf6"));
  assert.match(opened.body, /\(iframe "Cross origin frame" localhost:8790\)/);
  // A frame is measured against the page's own origin: the one inside F2 is from another origin than the page, as F2 is.
  assert.match(opened.body, /\(iframe "Inner" localhost:8790\)/);
  assert.match(opened.body, /\(iframe "Third" other\.localhost:8790\)/);
  // Every command that names a frame went to the session that holds it (the fake throws otherwise, and a frame would be missing).
  assert.doesNotMatch(opened.status, /could not be read/);
  assert.match(opened.body, /\[\d+ button "Third button"\]/);
  assert.match(opened.body, /\[\d+ button "Inner button"\]/);
});

test("a frame's sandbox attribute is read from the element that holds it, and a frame inside it is sandboxed too", async () => {
  const s = setup({
    fix: (capture) => {
      const copy = deep(capture);
      // F2's element carries a sandbox without allow-same-origin; F6's, one with it.
      copy.frames.main.attributes["18"] = ["sandbox", "allow-scripts allow-forms"];
      copy.frames.f2.attributes[String(F6_OWNER)] = ["sandbox", "allow-same-origin"];
      return copy;
    },
  });
  const opened = await s.open();
  assert.match(opened.body, /\(iframe "Cross origin frame" localhost:8790 sandboxed\)/);
  // The frames inside a sandboxed frame are sandboxed with it (the flags are inherited), whatever their own element says.
  assert.match(opened.body, /\(iframe "Inner" localhost:8790 sandboxed\)/);
  assert.match(opened.body, /\(iframe "Third" other\.localhost:8790 sandboxed\)/);
});

/* ---------- gone ---------- */

test("a ref in a frame of another site is gone when its session detaches, its frame navigates, or a session above it is gone", async () => {
  for (const how of [
    "detached",
    "navigated",
    "outer session detached",
    "went away mid-call",
    "cut short mid-call",
  ]) {
    const s = setup();
    deepGeometry(s);
    const opened = await s.open();
    const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
    const third = ref(opened.body, "button", "Third button");
    const target = how === "outer session detached" ? third : button;
    if (how === "detached") s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
    if (how === "navigated") s.dbg.emit("Page.frameNavigated", { frame: { id: "F2" } }, "sf2");
    // sf6 is attached by sf2: when sf2 goes, every node of sf6 is unreachable even though sf6 itself was never told.
    if (how === "outer session detached")
      s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
    if (how === "went away mid-call")
      s.page.failOnce["Runtime.callFunctionOn"] = "Session with given id not found.";
    if (how === "cut short mid-call")
      s.page.failOnce["Runtime.callFunctionOn"] = "Inspected target navigated or closed";
    const before = s.dbg.commands.length;
    const result = await s.timed(s.call().click({ n: target }));
    assert.equal(result.isError, true, how);
    assert.match(
      result.outcome,
      /^click \d+ failed: .* is gone \(the page changed\); fresh page below/,
      how,
    );
    assert.deepEqual(s.input(), [], how);
    if (!how.endsWith("mid-call"))
      assert.equal(
        s.dbg.commands
          .slice(before)
          .some((c) => c.method === "Runtime.callFunctionOn" || c.method === "DOM.resolveNode"),
        false,
        `${how}: nothing ran on the old node`,
      );
  }
});

test("a frame that swaps to the page's process takes its session away: its old refs are gone, the page's other frames are not", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  s.dbg.emit("Page.frameDetached", { frameId: "F2", reason: "swap" });
  const gone = await s.timed(s.call().click({ n: button }));
  assert.match(gone.outcome, /is gone/);
  // The same-process frame F1 is acted on as before.
  const f1 = ref(opened.body, "button", "Frame button", '(iframe "Same origin frame"');
  s.page.quads[at(undefined, 27)] = [quad(100, 150, 200, 170)];
  s.page.boxes[at(undefined, 17)] = box(8, 100, 400, 120);
  s.page.hits[""] = { frameId: "F1", backendNodeId: 27 };
  const fine = await s.timed(s.call().click({ n: f1 }));
  assert.equal(fine.isError, undefined, fine.outcome);
});

/* ---------- click: where ---------- */

test("the click point is the frame's content origin added to the element's box in the frame's own viewport", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  await s.timed(s.call().click({ n: button }));
  // (20+120)/2 + 55 = 125, (30+52)/2 + 135 = 176: the content box (inside the border and padding), not the border box (40, 120).
  assert.deepEqual(
    s.mouse().map((c) => [c.params.type, c.params.x, c.params.y]),
    [
      ["mouseMoved", 125, 176],
      ["mousePressed", 125, 176],
      ["mouseReleased", 125, 176],
    ],
  );
  // The element is scrolled into view first, in its own session; everything measured comes after it.
  const methods = s.methods();
  const scroll = methods.indexOf("DOM.scrollIntoViewIfNeeded");
  for (const measured of ["DOM.getContentQuads", "DOM.getBoxModel", "DOM.getNodeForLocation"])
    assert.ok(methods.indexOf(measured) > scroll, `${measured} comes after the scroll`);
  // The owner of the frame was looked up in the page's own session, with the frame's id.
  const owner = s.dbg.commands.find((c) => c.method === "DOM.getFrameOwner");
  assert.deepEqual([owner.params.frameId, owner.sessionId], ["F2", undefined]);
  const model = s.dbg.commands.find((c) => c.method === "DOM.getBoxModel");
  assert.deepEqual([model.params.backendNodeId, model.sessionId], [F2_OWNER, undefined]);
});

test("in a pane of another size, the click goes out as measured, unscaled, and the hit test is in the same pixels", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  await s.timed(s.driver.setViewport({ width: 640, height: 400 }));
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.deepEqual(
    s.mouse().map((c) => [c.params.x, c.params.y]),
    [
      [125, 176],
      [125, 176],
      [125, 176],
    ],
  );
  const top = s.page.hitCalls.find((c) => c.sessionId === undefined);
  assert.deepEqual([top.x, top.y], [125, 176], "the hit test is in the same pixels");
});

test("each session's own scroll position is added to the point it is asked about, and only the page's is not added to the click", async () => {
  const s = setup();
  geometry(s);
  s.dbg.scroll = { x: 10, y: 300 };
  s.dbg.scrolls.sf2 = { x: 0, y: 40 };
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  await s.timed(s.call().click({ n: button }));
  // The page is asked about (125, 176) of its viewport; the frame about (70, 41) of its own: its viewport, plus its own scroll.
  assert.deepEqual(
    s.page.hitCalls.map((c) => [c.sessionId, c.x, c.y]),
    [
      [undefined, 135, 476],
      ["sf2", 70, 81],
      [undefined, 135, 476],
      ["sf2", 70, 81],
    ],
  );
  assert.deepEqual(s.mouse()[0].params.x, 125);
  assert.deepEqual(s.mouse()[0].params.y, 176);
});

test("what the frame's content box and the viewport show of the element is where the click goes", async () => {
  // The element reaches past the right edge of the frame's content (55 .. 549): only the part inside it can be clicked.
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.page.quads[at("sf2", F2_BUTTON)] = [quad(400, 30, 700, 52)];
  await s.timed(s.call().click({ n: button }));
  // x: 400+55 = 455 .. 549 is what the frame shows; the middle is 502.
  assert.deepEqual([s.mouse()[0].params.x, s.mouse()[0].params.y], [502, 176]);
  // The frame's box goes past the bottom and right of the viewport: only what both show (the viewport is 1280 x 800).
  const t = setup();
  geometry(t);
  const again = await t.open();
  const second = ref(again.body, "button", "Frame button", '(iframe "Cross origin frame"');
  t.page.boxes[at(undefined, F2_OWNER)] = box(1000, 700, 600, 400, 15);
  t.page.quads[at("sf2", F2_BUTTON)] = [quad(100, 50, 500, 200)];
  await t.timed(t.call().click({ n: second }));
  // Content (1015, 715)..(1585, 1085), the element (1115, 765)..(1515, 915): the viewport cuts both at x 1280, y 800.
  assert.deepEqual([t.mouse()[0].params.x, t.mouse()[0].params.y], [1197.5, 782.5]);
});

test("an element outside what its frame and the viewport show is offscreen, and nothing is clicked", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // Past the frame's own content box: its viewport does not show it.
  s.page.quads[at("sf2", F2_BUTTON)] = [quad(700, 30, 800, 52)];
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /is outside the part of the page that can be seen/);
  assert.deepEqual(s.input(), []);
});

test("a frame inside a frame of another site: the inner frame's element clips, the outer frame's content origin is added once", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const inner = ref(opened.body, "button", "Inner button");
  // F5 is in F2's process: its button is measured in F2's viewport (the browser adds F5's own offset), F5's element in F2 clips it.
  s.page.quads[at("sf2", F5_BUTTON)] = [quad(60, 120, 120, 140)];
  s.page.boxes[at("sf2", F5_OWNER)] = box(40, 100, 300, 100, 2);
  s.page.hits.sf2 = { frameId: "F5", backendNodeId: F5_BUTTON };
  // F5's own element, hit at the point: the fake answers with the frame F5's button (a node of its own session, the frame F5).
  s.page.hits[""] = { frameId: "MAIN", backendNodeId: F2_OWNER };
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().click({ n: inner }));
  assert.equal(result.isError, undefined, result.outcome);
  const commands = s.dbg.commands.slice(before);
  // Owners: F5 in F2's session (the same process), then F2 in the page's.
  assert.deepEqual(
    commands
      .filter((c) => c.method === "DOM.getFrameOwner")
      .map((c) => [c.params.frameId, c.sessionId]),
    [
      ["F5", "sf2"],
      ["F2", undefined],
    ],
  );
  const boxes = commands
    .filter((c) => c.method === "DOM.getBoxModel")
    .map((c) => [c.params.backendNodeId, c.sessionId]);
  // Each measurement takes the element of F5 (in sf2) and then the element of F2 (in the page's session)...
  assert.deepEqual(boxes.slice(0, 2), [
    [F5_OWNER, "sf2"],
    [F2_OWNER, undefined],
  ]);
  // ...and F2's element is looked at once more at the end, to turn the point into F2's viewport when F2's session is asked what is on top.
  assert.deepEqual(boxes.at(-1), [F2_OWNER, undefined]);
  assert.equal(
    boxes.some(([id, session]) => id === F5_OWNER && session !== "sf2"),
    false,
  );
  // The button's middle in F2's viewport is (90, 130); F2's content starts at (55, 135).
  assert.deepEqual([s.mouse()[0].params.x, s.mouse()[0].params.y], [145, 265]);
  // Typing and the rest work the same way: the frame is resolved in sf2's world.
  const resolve = commands.find((c) => c.method === "DOM.resolveNode");
  assert.deepEqual([resolve.params.backendNodeId, resolve.sessionId], [F5_BUTTON, "sf2"]);
});

test("two frames from other sites inside each other: each hop's content origin is added, and each session is asked what is on top", async () => {
  const s = setup();
  deepGeometry(s);
  const opened = await s.open();
  const third = ref(opened.body, "button", "Third button");
  const result = await s.timed(s.call().click({ n: third }));
  assert.equal(result.isError, undefined, result.outcome);
  // sf6's button: (35, 20) of F6; F6's content starts at (30, 200) of F2 (a 15 px border and padding); F2's at (55, 135) of the page.
  assert.deepEqual([s.mouse()[0].params.x, s.mouse()[0].params.y], [120, 355]);
  // The owner of F6 was looked up in the session that attached it (sf2), and F2's in the page's.
  assert.deepEqual(
    s.dbg.commands
      .filter((c) => c.method === "DOM.getFrameOwner")
      .map((c) => [c.params.frameId, c.sessionId]),
    [
      ["F6", "sf2"],
      ["F2", undefined],
    ],
  );
  // What is on top is followed one process at a time: the page's own session finds F2's element, sf2 finds F6's, sf6 the button.
  assert.deepEqual(
    s.page.hitCalls.map((c) => [c.sessionId, c.x, c.y]),
    [
      [undefined, 120, 355],
      ["sf2", 65, 220],
      ["sf6", 35, 20],
      [undefined, 120, 355],
      ["sf2", 65, 220],
      ["sf6", 35, 20],
    ],
  );
  assert.deepEqual(
    s.page.scrolled.map((x) => [x.sessionId, x.backendNodeId]),
    [["sf6", F6_BUTTON]],
  );
});

test("a frame whose element is scaled, rotated or flipped is refused, in the page's session or in an outer frame's", async () => {
  const upright = box(40, 120, 524, 274, 15);
  const cases = {
    scaled: { ...upright, border: box(40, 120, 262, 137).border },
    rotated: { ...upright, border: [100, 100, 160, 130, 100, 160, 40, 130] },
    flipped: { ...upright, border: [564, 120, 40, 120, 40, 394, 564, 394] },
  };
  for (const [name, model] of Object.entries(cases)) {
    // The element of the cross-site frame in the page.
    const s = setup();
    deepGeometry(s);
    const opened = await s.open();
    const frameButton = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
    s.page.boxes[at(undefined, F2_OWNER)] = model;
    const result = await s.timed(s.call().click({ n: frameButton }));
    assert.equal(result.isError, true, name);
    assert.match(
      result.outcome,
      /^click \d+ failed: .* is in a frame that is scaled, rotated or flipped/,
      name,
    );
    assert.deepEqual(s.input(), [], name);
    // The element of the frame inside it, in the outer frame's session.
    const t = setup();
    deepGeometry(t);
    const again = await t.open();
    const third = ref(again.body, "button", "Third button");
    t.page.boxes[at("sf2", F6_OWNER)] = model;
    const inner = await t.timed(t.call().click({ n: third }));
    assert.equal(inner.isError, true, name);
    assert.match(inner.outcome, /is in a frame that is scaled, rotated or flipped/, name);
    assert.deepEqual(t.input(), [], name);
  }
  // A default frame has a border: its box is bigger than its content, and that is not a transform; nor is its layout size a rounded one.
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const ok = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.page.boxes[at(undefined, F2_OWNER)] = box(40, 120, 524.4, 274.6, 3);
  const fine = await s.timed(s.call().click({ n: ok }));
  assert.equal(fine.isError, undefined, fine.outcome);
});

/* ---------- click: what is on top ---------- */

test("what is on top is asked of each process the point falls in: the page's element over the frame covers its button", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // A cookie banner of the page is on top of the frame's element: the hit is not the frame's element at all.
  s.page.hits[""] = { frameId: "MAIN", backendNodeId: 99 };
  s.page.judge = () => ({ ok: false, reason: "covered", by: 'div#cover "Cookie banner"' });
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.equal(
    result.outcome,
    `click ${button} failed: [${button} button "Frame button"] is covered by "div#cover \\"Cookie banner\\""; close what is in the way (press Escape, or click its close button), then click again`,
  );
  assert.deepEqual(s.input(), []);
  // The banner is judged in the page's own world, and the frame's element is not handed over: it is not in that world.
  assert.deepEqual(
    s.page.judged.map((j) => [j.sessionId, j.arguments.length]),
    [[undefined, 0]],
  );
  assert.deepEqual(
    s.page.hitCalls.map((c) => c.sessionId),
    [undefined],
    "nothing is asked of the frame's session when the page's own element is on top",
  );
});

test("what is on top inside the frame is judged in the frame's session, against the element itself", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // The page shows the frame; inside it a consent layer covers the button.
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: 55 };
  s.page.judge = (params) =>
    params.arguments[0]?.objectId === `node-sf2-${F2_BUTTON}`
      ? { ok: false, reason: "covered", by: 'div#consent "Accept"' }
      : { ok: true };
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /is covered by "div#consent \\"Accept\\""/);
  assert.deepEqual(s.input(), []);
  assert.deepEqual(
    s.page.judged.map((j) => [j.objectId, j.sessionId, j.arguments[0]?.objectId]),
    [[`node-sf2-55`, "sf2", `node-sf2-${F2_BUTTON}`]],
    "the element is passed to the judge of its own frame and session",
  );
  // The element itself on top is a click that lands.
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_BUTTON };
  s.page.judge = { ok: true };
  const fine = await s.timed(s.call().click({ n: button }));
  assert.equal(fine.isError, undefined, fine.outcome);
  assert.equal(s.mouse().length, 3);
});

test("a frame of another site on top of the target covers it, and the target's object is not passed to a judge of another world", async () => {
  const s = setup();
  deepGeometry(s);
  const opened = await s.open();
  const third = ref(opened.body, "button", "Third button");
  // Something other than F6's button is on top inside F6 (the same frame id would pass the element; a node of another session must not).
  s.page.hits.sf6 = { frameId: "F6", backendNodeId: 9300 };
  s.page.judge = (params) => ({
    ok: false,
    reason: "covered",
    by: "node " + (params.arguments[0] ? "known" : "of another world"),
  });
  const result = await s.timed(s.call().click({ n: third }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /is covered by "node known"/);
  // A hit inside the frame (F2) around it is another frame and another session: the element is not handed over.
  const t = setup();
  deepGeometry(t);
  const again = await t.open();
  const third2 = ref(again.body, "button", "Third button");
  t.page.hits.sf2 = { frameId: "F2", backendNodeId: 9300 };
  t.page.judge = (params) => ({
    ok: false,
    reason: "covered",
    by: "node " + (params.arguments[0] ? "known" : "of another world"),
  });
  const other = await t.timed(t.call().click({ n: third2 }));
  assert.match(other.outcome, /is covered by "node of another world"/);
  assert.deepEqual(t.input(), []);
});

test("nothing found on top at the point is covered by nothing", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.page.hits.sf2 = null;
  const result = await s.timed(s.call().click({ n: button }));
  assert.match(result.outcome, /is covered by "nothing"/);
  assert.deepEqual(s.input(), []);
});

test("the frames around a frame of another process are measured again until two measurements agree: they scroll after the frame inside them does", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // The command that scrolled the element is answered when its own frame has scrolled: the page scrolls a little later. The first
  // measurement finds F2's element 100 px lower than it will be, the next ones where it settles.
  let measured = 0;
  s.page.boxes[at(undefined, F2_OWNER)] = () => {
    measured++;
    return measured === 1 ? box(40, 220, 524, 274, 15) : box(40, 120, 524, 274, 15);
  };
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, undefined, result.outcome);
  // The click is where the settled boxes put it, not where the first measurement did ((125, 276) there).
  assert.deepEqual([s.mouse()[0].params.x, s.mouse()[0].params.y], [125, 176]);
  // Measured, then again (it moved), then once more (it did not): three; one more for the hit test, and one just before the click.
  assert.equal(measured, 8);
});

test("a frame of another process whose element never stops moving is measured a bounded number of times, and is not clicked", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  let measured = 0;
  s.page.boxes[at(undefined, F2_OWNER)] = () => box(40, 120 + 10 * ++measured, 524, 274, 15);
  const before = s.clock.now();
  const result = await s.timed(s.call().click({ n: button }));
  assert.ok(measured <= 14, `measured ${measured} times`);
  assert.ok(measured >= 12, `measured ${measured} times`);
  assert.ok(s.clock.now() - before < 2_000, "it did not wait long");
  // Where it is cannot be said, so nothing is clicked on a guess, and the call does not say it clicked.
  assert.equal(result.isError, true);
  assert.equal(
    result.outcome,
    `click ${button} failed: [${button} button "Frame button"] kept moving while it was scrolled into view (the frames around it were still scrolling); click again`,
  );
  assert.deepEqual(s.input(), []);
});

test("a point that moved between the hit test and the click is not clicked: the element is measured once more just before", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // Two measurements 50 ms apart agree on where the element is (100 px too low), the frames around it start scrolling after that, and
  // the measurement before the click finds it where it settles. Calls: the two, the one that turns the point into the frame's, the last.
  let measured = 0;
  s.page.boxes[at(undefined, F2_OWNER)] = () => box(40, ++measured <= 3 ? 220 : 120, 524, 274, 15);
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(measured, 4);
  assert.equal(result.isError, true);
  assert.equal(
    result.outcome,
    `click ${button} failed: [${button} button "Frame button"] moved just before the click was to be sent; read the page and try again`,
  );
  assert.deepEqual(s.input(), [], "nothing was sent");
  // The same page, still: the point is the same, and it is clicked.
  s.page.boxes[at(undefined, F2_OWNER)] = box(40, 120, 524, 274, 15);
  const fine = await s.timed(s.call().click({ n: button }));
  assert.equal(fine.isError, undefined, fine.outcome);
  assert.deepEqual([s.mouse()[0].params.x, s.mouse()[0].params.y], [125, 176]);
});

test("a click is called a click only when the element heard it: armed before the press, read after it, and said when it did not", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  const before = s.dbg.commands.length;
  const heard = await s.timed(s.call().click({ n: button }));
  assert.equal(heard.isError, undefined, heard.outcome);
  assert.equal(heard.outcome, `clicked [${button} button "Frame button"] · same page`);
  // The listener was armed (in the frame's world and session) before the press went out, and read back after the release.
  const order = s.dbg.commands
    .slice(before)
    .map((c) =>
      c.method === "Runtime.callFunctionOn" && c.params.functionDeclaration.includes("jai:armClick")
        ? `arm ${c.sessionId}`
        : c.method === "Runtime.callFunctionOn" &&
            c.params.functionDeclaration.includes("jai:clickReceived")
          ? `read ${c.sessionId}`
          : c.method === "Input.dispatchMouseEvent"
            ? c.params.type
            : null,
    )
    .filter(Boolean);
  assert.deepEqual(order, ["mouseMoved", "arm sf2", "mousePressed", "mouseReleased", "read sf2"]);
  // The element did not hear it (the press went to something else): the click was sent, and the call says only that.
  s.dbg.click.received = false;
  const missed = await s.timed(s.call().click({ n: button }));
  assert.equal(missed.isError, true);
  assert.equal(
    missed.outcome.split(" · ")[0],
    `click ${button} failed: the click was sent, but [${button} button "Frame button"] did not report receiving it; read the page to see what it did`,
  );
  assert.doesNotMatch(missed.outcome, /^clicked/);
  assert.equal(s.mouse().length, 6, "it was sent");
});

test("a click on an element whose world went away as it was clicked is a click when its document changed, and unknown when it did not", async () => {
  for (const [changed, goneWith] of ["the page", "its frame", "nothing"].flatMap((changed) => [
    [changed, undefined],
    [changed, "Inspected target navigated or closed"],
  ])) {
    const s = setup();
    s.dbg.click.goneWith = goneWith;
    geometry(s);
    const opened = await s.open();
    const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
    s.dbg.click.received = "gone";
    const send = s.dbg.sendCommand.bind(s.dbg);
    s.dbg.sendCommand = (method, params, sessionId) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        if (changed === "the page") s.dbg.emit("Page.frameNavigated", { frame: { id: "MAIN" } });
        // The frame's own navigation, in its own session: the page's document stays.
        if (changed === "its frame")
          s.dbg.emit("Page.frameNavigated", { frame: { id: "F2" } }, "sf2");
      }
      return send(method, params, ...(sessionId === undefined ? [] : [sessionId]));
    };
    const result = await s.timed(s.call().click({ n: button }));
    if (changed !== "nothing") {
      assert.equal(result.isError, undefined, `${changed}: ${result.outcome}`);
      assert.match(result.outcome, /^clicked \[\d+ button "Frame button"\]/, changed);
    } else {
      assert.equal(result.isError, true);
      assert.match(result.outcome, /went away before it could report receiving it/);
      assert.doesNotMatch(result.outcome, /^clicked/);
    }
    assert.equal(s.mouse().length, 3);
  }
});

test("an element that is not on the page when the click is armed is gone, and nothing is sent", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.dbg.click.arm = false;
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /no press was sent/);
  assert.deepEqual(
    s.mouse().map((c) => c.params.type),
    ["mouseMoved"],
  );
});

test("a session that goes away while the point is followed is gone, not an error", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  s.page.hits.sf2 = () => {
    throw new Error("Session with given id not found.");
  };
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /^click \d+ failed: .* is gone \(the page changed\)/);
  assert.deepEqual(s.input(), []);
});

test("a frame of the page's own process is rechecked without scrolling", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const f1 = ref(opened.body, "button", "Frame button", '(iframe "Same origin frame"');
  s.page.quads[at(undefined, 27)] = [quad(100, 150, 200, 170)];
  let measured = 0;
  s.page.boxes[at(undefined, 17)] = () => {
    measured++;
    return box(8, 100, 400, 120);
  };
  s.page.hits[""] = { frameId: "F1", backendNodeId: 27 };
  const result = await s.timed(s.call().click({ n: f1 }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.equal(measured, 4);
});

test("a refusal that more scrolling would not change ends the settling at once; an element still out of view waits for it", async () => {
  // Transformed: two measurements agree, and the click is refused after those two, not after a dozen.
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  let measured = 0;
  s.page.boxes[at(undefined, F2_OWNER)] = () => {
    measured++;
    return { ...box(40, 120, 524, 274, 15), border: box(40, 120, 262, 137).border };
  };
  const refused = await s.timed(s.call().click({ n: button }));
  assert.match(refused.outcome, /is in a frame that is scaled, rotated or flipped/);
  assert.equal(measured, 2);
  // Offscreen: the frame may still be on its way, so it is measured on, and the last measurement is the answer.
  const t = setup();
  geometry(t);
  const again = await t.open();
  const second = ref(again.body, "button", "Frame button", '(iframe "Cross origin frame"');
  t.page.quads[at("sf2", F2_BUTTON)] = [quad(700, 30, 800, 52)];
  let waited = 0;
  t.page.boxes[at(undefined, F2_OWNER)] = () => {
    waited++;
    return box(40, 120, 524, 274, 15);
  };
  const offscreen = await t.timed(t.call().click({ n: second }));
  assert.match(offscreen.outcome, /is outside the part of the page that can be seen/);
  assert.ok(waited > 6, `measured ${waited} times`);
});

test("a frame that swaps to another process in the middle of a call is not taken for the one the field was prepared in", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  // While the field is being prepared in sf2, F2 moves to a process of its own again: the same frame id and the same node id, in sf9.
  const swapped = deep(loadCapture("iframe"));
  swapped.frames.f2.session = "sf9";
  s.page.type = () => {
    s.dbg.setPage(swapped);
    s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
    s.dbg.emit("Target.attachedToTarget", {
      sessionId: "sf9",
      targetInfo: { targetId: "F2", type: "iframe", url: "" },
    });
    s.page.focus = {
      MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
      "sf9/F2": { backendNodeId: F2_INPUT, localName: "input" },
    };
    return { ok: true, kind: "text" };
  };
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /^type \d+ failed: the page moved the focus away/);
  assert.deepEqual(
    s.page.typed,
    [],
    "the text was not sent: the focus is on a node of the new process",
  );
});

test("what is on top in a frame of the same id in another process is another node: the element is not handed to its judge", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  // While the point is being followed into F2, it swaps to a process of its own again (sf9): the same frame id, and the same node id.
  const swapped = deep(loadCapture("iframe"));
  swapped.frames.f2.session = "sf9";
  s.page.hits[""] = () => {
    s.dbg.setPage(swapped);
    s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
    s.dbg.emit("Target.attachedToTarget", {
      sessionId: "sf9",
      targetInfo: { targetId: "F2", type: "iframe", url: "" },
    });
    return { frameId: "MAIN", backendNodeId: F2_OWNER };
  };
  s.page.hits.sf9 = { frameId: "F2", backendNodeId: F2_BUTTON };
  s.page.judge = (params) =>
    params.arguments.length
      ? { ok: true }
      : { ok: false, reason: "covered", by: "a node of the new process" };
  const result = await s.timed(s.call().click({ n: button }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /is covered by "a node of the new process"/);
  assert.deepEqual(s.input(), []);
});

/* ---------- the objects of every session are released ---------- */

test("the objects an action resolved are released in every session that may hold some", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  const before = s.dbg.commands.length;
  await s.timed(s.call().click({ n: button }));
  await s.clock.run(s.clock.sleep(10));
  const released = s.dbg.commands
    .slice(before)
    .filter((c) => c.method === "Runtime.releaseObjectGroup")
    .map((c) => c.sessionId ?? "")
    .sort();
  assert.deepEqual(released, ["", "sf2", "sf6"]);
});

test("a session that detaches takes the sessions it attached with it: nothing is sent to them, and the frames in them are not found", async () => {
  const s = setup();
  await s.open();
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  s.dbg.attachChildren();
  const released = () => {
    const before = s.dbg.commands.length;
    session.releaseObjects("g");
    return s.dbg.commands
      .slice(before)
      .filter((c) => c.method === "Runtime.releaseObjectGroup")
      .map((c) => c.sessionId ?? "")
      .sort();
  };
  assert.deepEqual(released(), ["", "sf2", "sf6"]);
  // The browser tells of the outer one only: sf6 was attached by it and goes with it.
  s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  assert.deepEqual(released(), [""]);
  // What it had in flight goes with it: a request of a session that is gone never finishes, and must not keep the page "loading".
  s.dbg.attachChildren();
  s.dbg.emit("Network.requestWillBeSent", { requestId: "r6", type: "XHR" }, "sf6");
  assert.equal(session.activity(2_000).live, 1);
  s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  assert.equal(session.activity(2_000).live, 0);
  // An attach that is told after its outer session went (the events cross) is not a session to send anything to either.
  s.dbg.emit(
    "Target.attachedToTarget",
    { sessionId: "sf6", targetInfo: { targetId: "F6", type: "iframe", url: "" } },
    "sf2",
  );
  assert.deepEqual(released(), [""]);
  // F6 is no longer a frame of a session: the walk does not follow into a session that is gone (it cannot name what has the focus).
  s.page.focus = { MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F6" } };
  assert.deepEqual(await s.clock.run(session.activeElement("g")), { kind: "unknown" });
});

/* ---------- the focus walk ---------- */

test("the focus is followed from the page into a frame of another site, and on through the frames inside it", async () => {
  const s = setup();
  await s.open();
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  s.dbg.attachChildren();
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  const before = s.dbg.commands.length;
  assert.deepEqual(await s.clock.run(session.activeElement("g")), {
    kind: "element",
    sessionId: "sf2",
    frameId: "F2",
    backendNodeId: F2_INPUT,
    localName: "input",
  });
  // It went through the frame's own session.
  const walk = s.dbg.commands
    .slice(before)
    .filter((c) => c.method === "Runtime.evaluate" && c.params.expression === ACTIVE_ELEMENT);
  assert.deepEqual(
    walk.map((c) => [c.sessionId, s.dbg.frameOfContext(c.params.contextId)]),
    [
      [undefined, "MAIN"],
      ["sf2", "F2"],
    ],
  );
  // A frame of F2's own process (an element of F2 that holds F5) stays in that session.
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F5_OWNER, localName: "iframe", frameId: "F5" },
    "sf2/F5": { backendNodeId: 9103, localName: "input" },
  };
  assert.deepEqual(await s.clock.run(session.activeElement("g")), {
    kind: "element",
    sessionId: "sf2",
    frameId: "F5",
    backendNodeId: 9103,
    localName: "input",
  });
  // A frame of another site inside it: a session again.
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F6_OWNER, localName: "iframe", frameId: "F6" },
    "sf6/F6": { backendNodeId: F6_INPUT, localName: "input" },
  };
  assert.deepEqual(await s.clock.run(session.activeElement("g")), {
    kind: "element",
    sessionId: "sf6",
    frameId: "F6",
    backendNodeId: F6_INPUT,
    localName: "input",
  });
  // The same node id in the page's own session is not the same node: the session is part of the answer.
  s.page.focus = { MAIN: { backendNodeId: F2_INPUT, localName: "input" } };
  assert.deepEqual(await s.clock.run(session.activeElement("g")), {
    kind: "element",
    frameId: "MAIN",
    backendNodeId: F2_INPUT,
    localName: "input",
  });
});

test("a session that goes away while the focus is followed is a focus that cannot be named, not an error", async () => {
  const s = setup();
  await s.open();
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  s.dbg.attachChildren();
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  s.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  assert.deepEqual(await s.clock.run(session.activeElement("g")), { kind: "unknown" });
  // And a session that is still attached but answers "gone" in the middle of the walk.
  s.dbg.attachChildren();
  s.page.failOnce["Runtime.callFunctionOn"] = null;
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  const original = s.dbg.sendCommand.bind(s.dbg);
  s.dbg.sendCommand = (method, params, sessionId) =>
    method === "DOM.describeNode" && sessionId === "sf2" && params.objectId
      ? Promise.reject(new Error("Session with given id not found."))
      : original(method, params, ...(sessionId === undefined ? [] : [sessionId]));
  assert.deepEqual(await s.clock.run(session.activeElement("g")), { kind: "unknown" });
});

/* ---------- type ---------- */

test("type into a field of a frame from another site: its world and session, the focus followed into the session, the text to the page's own session", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^typed "4242" into \[\d+ textbox "Frame input"\] · same page/);
  const commands = s.dbg.commands.slice(before);
  // Prepared in the frame's world, in its session.
  assert.deepEqual(
    s.page.prepared.map((p) => [p.objectId, p.sessionId]),
    [[`node-sf2-${F2_INPUT}`, "sf2"]],
  );
  // The focus was read from the top, through both sessions, before the text went in.
  const walk = commands.filter(
    (c) => c.method === "Runtime.evaluate" && c.params.expression === ACTIVE_ELEMENT,
  );
  assert.deepEqual(
    walk.map((c) => [c.sessionId, s.dbg.frameOfContext(c.params.contextId)]),
    [
      [undefined, "MAIN"],
      ["sf2", "F2"],
      [undefined, "MAIN"],
      ["sf2", "F2"],
    ],
  );
  const insert = commands.findIndex((c) => c.method === "Input.insertText");
  assert.ok(commands.findIndex((c) => c.method === "Runtime.evaluate") < insert);
  assert.equal(commands[insert].sessionId, undefined, "text goes to the page's own session");
  assert.deepEqual(
    s.page.typed.map((t) => t.text),
    ["4242"],
  );
  // No click was needed: the field had the focus.
  assert.deepEqual(s.mouse(), []);
});

test("text is not sent when the focus is on the page's own field, or on a field of another frame, and no click is made for it", async () => {
  // The same node id as the frame's field, in the page's own document: the session tells them apart.
  for (const focus of [
    {
      MAIN: { backendNodeId: F2_INPUT, localName: "input" },
      "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
    },
    {
      MAIN: { backendNodeId: 17, localName: "iframe", frameId: "F1" },
      F1: { backendNodeId: 28, localName: "input" },
    },
    {
      MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
      "sf2/F2": { backendNodeId: F5_OWNER, localName: "iframe", frameId: "F5" },
      "sf2/F5": { backendNodeId: 9103, localName: "input" },
    },
  ]) {
    const s = setup();
    geometry(s);
    const opened = await s.open();
    const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
    s.page.focus = focus;
    const result = await s.timed(s.call().type({ n: field, text: "Ada" }));
    assert.equal(result.isError, true, JSON.stringify(focus));
    assert.match(
      result.outcome,
      /^type \d+ failed: the page moved the focus away from \[\d+ textbox "Frame input"\]/,
    );
    assert.deepEqual(s.page.typed, [], "no text was sent");
  }
});

test("when the focus stopped above the frame, a real click on the field moves it in, the field is prepared again, and then the text goes", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  // Nothing has the focus in the page (its body does), and el.focus() in the frame did not move the browser's focus into it.
  s.page.focus = { MAIN: { backendNodeId: 5, localName: "body" } };
  s.page.quads[at("sf2", F2_INPUT)] = [quad(20, 70, 220, 92)];
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_INPUT };
  // The click is what moves it: the page's focus is in the frame's field after the button goes up.
  const send = s.dbg.sendCommand.bind(s.dbg);
  s.dbg.sendCommand = (method, params, sessionId) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
      s.page.focus = {
        MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
        "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
      };
    return send(method, params, ...(sessionId === undefined ? [] : [sessionId]));
  };
  const before = s.dbg.commands.length;
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, undefined, result.outcome);
  const order = s.dbg.commands
    .slice(before)
    .map((c) =>
      c.method === "Runtime.callFunctionOn" &&
      c.params.functionDeclaration.includes("jai:prepareType")
        ? "prepare"
        : c.method === "Input.dispatchMouseEvent"
          ? "mouse " + c.params.type
          : c.method === "Input.insertText"
            ? "insert"
            : c.method === "Runtime.evaluate" && c.params.expression === ACTIVE_ELEMENT
              ? "focus"
              : null,
    );
  const sequence = order.filter(Boolean);
  // prepare, the walk (MAIN only: the focus is on the page's field), the click, prepare again, the walk (MAIN, sf2), the text.
  assert.deepEqual(sequence, [
    "prepare",
    "focus",
    "mouse mouseMoved",
    "mouse mousePressed",
    "mouse mouseReleased",
    "prepare",
    "focus",
    "focus",
    "focus",
    "focus",
    "insert",
  ]);
  // The click went to the point of the field (the content origin added), to the page's own session.
  assert.deepEqual(
    s.mouse().map((c) => [c.params.x, c.params.y, c.sessionId]),
    [
      [175, 216, undefined],
      [175, 216, undefined],
      [175, 216, undefined],
    ],
  );
  assert.deepEqual(
    s.page.typed.map((t) => t.text),
    ["4242"],
  );
});

test("a text that is stopped after the click that moved the focus in went out says that only the rest was not sent", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.focus = { MAIN: { backendNodeId: 5, localName: "body" } };
  s.page.quads[at("sf2", F2_INPUT)] = [quad(20, 70, 220, 92)];
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_INPUT };
  // The click moves the focus in, and the person takes the tab elsewhere as it is let go: the text is not sent to what is there now.
  const send = s.dbg.sendCommand.bind(s.dbg);
  s.dbg.sendCommand = (method, params, sessionId) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      s.page.focus = {
        MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
        "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
      };
      s.port.person({ kind: "navigated", url: "https://acme.com/" });
    }
    return send(method, params, ...(sessionId === undefined ? [] : [sessionId]));
  };
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^type \d+ stopped before the rest of its input was sent \(the page changed\); fresh page below/,
  );
  assert.equal(result.outcome.includes("4242"), false);
  assert.deepEqual(s.page.typed, [], "the text was not sent");
  assert.equal(s.mouse().length, 3, "the click had gone");
});

test("the click that moves the focus in is placed and checked like a click of the agent's: a covered field is not clicked, and nothing is typed", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.focus = { MAIN: { backendNodeId: 5, localName: "body" } };
  // A banner of the page is over the field.
  s.page.hits[""] = { frameId: "MAIN", backendNodeId: 99 };
  s.page.judge = { ok: false, reason: "covered", by: 'div#cover "Cookie banner"' };
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^type \d+ failed: .* is covered by "div#cover \\"Cookie banner\\""/,
  );
  assert.deepEqual(s.mouse(), []);
  assert.deepEqual(s.page.typed, []);
});

test("when the click did not move the focus in either, the text is not sent and the call says so", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.focus = { MAIN: { backendNodeId: 5, localName: "body" } };
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_INPUT };
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(
    result.outcome,
    /^type \d+ failed: the page moved the focus away from \[\d+ textbox "Frame input"\] as it was focused/,
  );
  assert.equal(s.mouse().length, 3, "the click was made once");
  assert.deepEqual(s.page.typed, [], "no text was sent");
  // The click was made, so what it did is part of the answer: the page is read and shown (a result with the page's header).
  assert.match(result.outcome, / · same page$/);
});

test("a field of the page that has the focus is not worked around: no click, no text", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  // The page may have taken the focus back: a click would only start a fight with it.
  s.page.focus = { MAIN: { backendNodeId: TOP_BUTTON, localName: "input" } };
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_INPUT };
  const result = await s.timed(s.call().type({ n: field, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /^type \d+ failed: the page moved the focus away from/);
  assert.equal(s.mouse().length, 0);
  assert.deepEqual(s.page.typed, []);
});

test("the focus stopped above a frame only when nothing in the page holds it, or the frame's own element does", async () => {
  const s = setup();
  await s.open();
  const session = createCdpSession(s.dbg, { clock: s.clock });
  await s.clock.run(session.attach());
  s.dbg.attachChildren();
  const target = { frameId: "F2", sessionId: "sf2" };
  const above = (active) => s.clock.run(session.focusStoppedAbove(active, target));
  const inMain = (backendNodeId, localName) => ({
    kind: "element",
    frameId: "MAIN",
    backendNodeId,
    localName,
  });
  assert.equal(await above(inMain(5, "body")), true);
  assert.equal(await above(inMain(5, "html")), true);
  assert.equal(await above(inMain(F2_OWNER, "iframe")), true, "the frame's own element");
  // A field of the page, or the element of another frame, is somebody's focus.
  assert.equal(await above(inMain(TOP_BUTTON, "input")), false);
  assert.equal(await above(inMain(17, "iframe")), false);
  // Inside the frame, or inside another one, it is not above it.
  assert.equal(
    await above({
      kind: "element",
      sessionId: "sf2",
      frameId: "F2",
      backendNodeId: 5,
      localName: "body",
    }),
    false,
  );
  assert.equal(
    await above({ kind: "element", frameId: "F1", backendNodeId: 5, localName: "body" }),
    false,
  );
  assert.equal(await above({ kind: "none" }), false);
});

test("a click that the field did not hear, or a field that cannot be prepared after the click, says what the click did to the page", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.focus = { MAIN: { backendNodeId: 5, localName: "body" } };
  s.page.hits.sf2 = { frameId: "F2", backendNodeId: F2_INPUT };
  // The press went elsewhere: the focus is not moved in, and the text is not sent.
  s.dbg.click.received = false;
  const missed = await s.timed(s.call().type({ n: field, text: "x" }));
  assert.equal(missed.isError, true);
  assert.match(
    missed.outcome,
    /^type \d+ failed: the click that was to move the focus into .* was not received by it/,
  );
  assert.match(missed.outcome, / · same page$/, "the click was sent: the page is read");
  assert.deepEqual(s.page.typed, []);
  // The click went in, and then the field cannot be prepared (it turned read-only): that too is after a click.
  s.dbg.click.received = "auto";
  let prepared = 0;
  s.page.type = () =>
    ++prepared === 1 ? { ok: true, kind: "text" } : { ok: false, reason: "readonly" };
  const readonly = await s.timed(s.call().type({ n: field, text: "x" }));
  assert.equal(readonly.isError, true);
  assert.match(readonly.outcome, /is read-only; use another element · same page$/);
  assert.deepEqual(s.page.typed, []);
});

test("a focus that went to another frame or was taken back is not worked around with a click", async () => {
  // The walk reaches a frame that is not above the field's: F1 of the page, or the field's own frame on another element.
  for (const focus of [
    {
      MAIN: { backendNodeId: 17, localName: "iframe", frameId: "F1" },
      F1: { backendNodeId: 28, localName: "input" },
    },
    {
      MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
      "sf2/F2": { backendNodeId: F2_SECRET, localName: "input" },
    },
  ]) {
    const s = setup();
    geometry(s);
    const opened = await s.open();
    const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
    s.page.focus = focus;
    const result = await s.timed(s.call().type({ n: field, text: "x" }));
    assert.equal(result.isError, true);
    assert.deepEqual(s.mouse(), [], JSON.stringify(focus));
    assert.deepEqual(s.page.typed, []);
  }
});

test("a password field in a frame from another site is refused: by the snapshot's attributes, by the page-side check, and when it reads as one after", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  assert.match(opened.body, /\[\d+ textbox "Card number" password\]/);
  const secret = ref(opened.body, "textbox", "Card number");
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_SECRET, localName: "input" },
  };
  const result = await s.timed(s.call().type({ n: secret, text: "4242" }));
  assert.equal(result.isError, true);
  assert.match(result.outcome, /is a password field, or may be one/);
  assert.deepEqual(s.page.prepared, [], "nothing ran on it");
  assert.deepEqual(s.page.typed, []);
  // A field the snapshot did not know for a password, which the page-side check refuses in the frame's world.
  const t = setup();
  geometry(t);
  const again = await t.open();
  const input = ref(again.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  t.page.type = { ok: false, reason: "password" };
  const refused = await t.timed(t.call().type({ n: input, text: "hunter2" }));
  assert.match(refused.outcome, /is a password field, or may be one/);
  assert.deepEqual(t.page.typed, []);
  // ...and once seen as one it stays one, whatever it is turned into.
  t.page.type = { ok: true, kind: "text" };
  const stays = await t.timed(t.call().type({ n: input, text: "hunter2" }));
  assert.match(stays.outcome, /is a password field, or may be one/);
  assert.deepEqual(t.page.typed, []);
  // A field that turns out to hold a secret after the text went in is refused and remembered.
  const u = setup();
  geometry(u);
  const third = await u.open();
  const late = ref(third.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  u.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  u.page.field = { secret: true };
  const secretAfter = await u.timed(u.call().type({ n: late, text: "x" }));
  assert.equal(secretAfter.isError, true);
  assert.match(secretAfter.outcome, /is a password field, or may be one/);
});

test("fill: a field of a frame from another site and one of the page go in one call, each in its own world and session", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const frameField = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  const innerField = ref(opened.body, "textbox", "Third input");
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  const first = await s.timed(s.call().fill({ fields: [{ n: frameField, text: "one" }] }));
  assert.equal(first.isError, undefined, first.outcome);
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F6_OWNER, localName: "iframe", frameId: "F6" },
    "sf6/F6": { backendNodeId: F6_INPUT, localName: "input" },
  };
  const second = await s.timed(
    s.call().fill({
      fields: [
        { n: innerField, text: "two" },
        { n: frameField, text: "three" },
      ],
    }),
  );
  // The second field is not the focused one any more: it is refused, after the first went in (nothing hides how far it got).
  assert.equal(second.isError, true);
  assert.match(second.outcome, /^fill stopped at field 2 \(\d+\)/);
  assert.match(second.outcome, /1 earlier field was filled/);
  assert.deepEqual(
    s.page.prepared.map((p) => p.sessionId),
    ["sf2", "sf6", "sf2"],
  );
});

/* ---------- Enter and the arrows ---------- */

test("with the focus in a frame from another site, press Enter asks that frame: refused for a select list, sent for anything else, refused only when the focus cannot be followed", async () => {
  const focusIn = { MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" } };
  // A select list in the frame of another site.
  const s = setup();
  await s.open();
  s.page.activeSelect = "frame";
  s.page.focus = { ...focusIn, "sf2/F2": { backendNodeId: F2_INPUT, localName: "select" } };
  const refused = await s.timed(s.call().press({ key: "Enter" }));
  assert.equal(refused.isError, true);
  assert.match(refused.outcome, /^press Enter failed: a select list has the focus/);
  assert.deepEqual(s.input(), []);
  // An input in it: the key goes.
  s.page.focus = { ...focusIn, "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" } };
  const sent = await s.timed(s.call().press({ key: "Enter" }));
  assert.equal(sent.isError, undefined, sent.outcome);
  assert.deepEqual(
    s.input().map((c) => [c.params.type, c.params.key]),
    [
      ["keyDown", "Enter"],
      ["keyUp", "Enter"],
    ],
  );
  // Nothing has the focus in it (a frame that has none): not a select list.
  s.page.focus = { ...focusIn };
  const none = await s.timed(s.call().press({ key: "ArrowDown" }));
  assert.equal(none.isError, undefined, none.outcome);
  // The frame's session went away: it cannot be followed, a select list cannot be ruled out, and the key is not sent.
  const t = setup();
  await t.open();
  t.page.activeSelect = "frame";
  t.page.focus = { ...focusIn, "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" } };
  t.dbg.emit("Target.detachedFromTarget", { sessionId: "sf2" });
  const gone = await t.timed(t.call().press({ key: "Enter" }));
  assert.equal(gone.isError, true);
  assert.match(
    gone.outcome,
    /^press Enter failed: the focus is in a frame that cannot be followed \(one that just went away, or nested deeper than the page reads\), where a select list cannot be ruled out/,
  );
  assert.deepEqual(t.input(), []);
});

test("type with submit presses Enter after typing into a frame from another site, unless a select list has the focus there", async () => {
  const s = setup();
  geometry(s);
  const opened = await s.open();
  const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
  s.page.activeSelect = "frame";
  s.page.focus = {
    MAIN: { backendNodeId: F2_OWNER, localName: "iframe", frameId: "F2" },
    "sf2/F2": { backendNodeId: F2_INPUT, localName: "input" },
  };
  const result = await s.timed(s.call().type({ n: field, text: "go", submit: true }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(result.outcome, /^typed "go" into \[\d+ textbox "Frame input"\] and pressed Enter/);
  assert.deepEqual(
    s
      .input()
      .filter((c) => c.method === "Input.dispatchKeyEvent")
      .map((c) => c.params.type),
    ["keyDown", "keyUp"],
  );
});

/* ---------- press with n ---------- */

test("press PageDown with an element in a frame from another site scrolls the box around it in that frame's world and session", async () => {
  const s = setup();
  const opened = await s.open();
  const button = ref(opened.body, "button", "Frame button", '(iframe "Cross origin frame"');
  const result = await s.timed(s.call().press({ key: "PageDown", n: button }));
  assert.equal(result.isError, undefined, result.outcome);
  assert.match(
    result.outcome,
    /^scrolled the box around \[\d+ button "Frame button"\] down 105 px/,
  );
  assert.deepEqual(s.page.scrolledFor, [{ objectId: `node-sf2-${F2_BUTTON}`, sessionId: "sf2" }]);
  assert.deepEqual(s.input(), [], "no input event was sent for a scroll");
  // A frame with no box that scrolls says so for the frame.
  s.page.box.found = false;
  const none = await s.timed(s.call().press({ key: "PageDown", n: button }));
  assert.match(none.outcome, /not inside a box of its frame that scrolls up and down/);
});

test("a field whose setting was cut short by a navigation is not called gone: an option may have been chosen", async () => {
  for (const verb of ["type", "fill"]) {
    const s = setup();
    geometry(s);
    const opened = await s.open();
    const field = ref(opened.body, "textbox", "Frame input", '(iframe "Cross origin frame"');
    const send = s.dbg.sendCommand.bind(s.dbg);
    s.dbg.sendCommand = (method, params, sessionId) =>
      params?.functionDeclaration?.includes("jai:prepareType")
        ? Promise.reject(new Error("Inspected target navigated or closed"))
        : send(method, params, ...(sessionId === undefined ? [] : [sessionId]));
    const call = s.call();
    const result = await s.timed(
      verb === "type"
        ? call.type({ n: field, text: "Ada" })
        : call.fill({ fields: [{ n: field, text: "Ada" }] }),
    );
    assert.equal(result.isError, true, verb);
    assert.match(result.outcome, /may have been chosen/, verb);
    assert.doesNotMatch(result.outcome, /is gone/, verb);
  }
});
