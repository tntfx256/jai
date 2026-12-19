import test from "node:test";
import assert from "node:assert/strict";
import { SCROLL_AT, SCROLL_STATE } from "../src/browser-page.ts";

// The page-side code of `press` with an element number (src/browser-page.ts), run as the page runs it, against a small stand-in for
// the DOM: elements that know their parent, their overflow and their scroll size, and record the scroll calls they are given. The
// driver's tests fake this code's answers; these are where which box scrolls, and by how much, is decided and checked.

const document = { documentElement: null, body: null, scrollingElement: null };

/** An element of the stand-in page. `scrollBy` and `scrollTo` move `scrollTop` the way a browser clamps it, and are recorded. */
function element(
  name,
  {
    parent = null,
    overflowY = "visible",
    scrollHeight = 0,
    clientHeight = 0,
    display = "block",
    flexDirection = "row",
    // A box that overflows upward (a column-reverse chat history): its offsets run from minus its extent (the top) to 0 (the bottom).
    upward = false,
  } = {},
) {
  /** The offsets the box can have, as a browser clamps them. */
  const clamp = (node, top) => {
    const extent = Math.max(0, node.scrollHeight - node.clientHeight);
    return Math.max(upward ? -extent : 0, Math.min(upward ? 0 : extent, top));
  };
  const node = {
    name,
    nodeType: 1,
    isConnected: true,
    ownerDocument: document,
    parentElement: parent,
    assignedSlot: null,
    overflowY,
    display,
    flexDirection,
    scrollHeight,
    clientHeight,
    scrollTop: 0,
    calls: [],
    getRootNode: () => node.root ?? document,
    scrollBy(options) {
      node.calls.push(["scrollBy", options]);
      node.scrollTop = clamp(node, node.scrollTop + options.top);
    },
    scrollTo(options) {
      node.calls.push(["scrollTo", options]);
      node.scrollTop = clamp(node, options.top);
    },
    // Scrolling the element into view would scroll the page too: the code must never ask.
    scrollIntoView() {
      throw new Error("scrollIntoView scrolls the page");
    },
  };
  return node;
}

/**
 * A page: html > body, where the page itself overflows (a page that scrolls is not a box). The root's overflow-y is visible, as it is
 * unless the page says otherwise, so the body's goes to the viewport (`root` changes that).
 */
function page({ root = "visible" } = {}) {
  const html = element("html", { overflowY: root, scrollHeight: 5000, clientHeight: 800 });
  const body = element("body", {
    parent: html,
    overflowY: "auto",
    scrollHeight: 5000,
    clientHeight: 800,
  });
  document.documentElement = html;
  document.body = body;
  document.scrollingElement = html;
  return { html, body };
}
const box = (name, parent, extra = {}) =>
  element(name, { parent, overflowY: "auto", scrollHeight: 640, clientHeight: 200, ...extra });
const run = (source, node, ...args) =>
  new Function("getComputedStyle", "document", `return (${source})`)(
    (target) => ({
      overflowY: target.overflowY,
      display: target.display,
      flexDirection: target.flexDirection,
    }),
    document,
  ).apply(node, args);
const scrollAt = (node, key) => run(SCROLL_AT, node, key);

test("the box that scrolls is the element itself when it scrolls, and a page of it is 0.875 of its height, scrolled in one step", () => {
  const { body } = page();
  const list = box("list", body);
  const result = scrollAt(list, "PageDown");
  assert.deepEqual(result, {
    ok: true,
    self: true,
    before: 0,
    after: 175,
    scrollHeight: 640,
    clientHeight: 200,
  });
  assert.deepEqual(list.calls, [["scrollBy", { top: 175, behavior: "instant" }]]);
});

test("the box that scrolls is the nearest one around the element, and the page is not scrolled", () => {
  const { html, body } = page();
  const outer = box("outer", body);
  const inner = box("inner", outer, { clientHeight: 100, scrollHeight: 300 });
  const row = element("row", { parent: element("li", { parent: inner }) });
  const result = scrollAt(row, "PageDown");
  assert.equal(result.ok, true);
  assert.equal(result.self, false);
  assert.deepEqual(inner.calls, [["scrollBy", { top: 87.5, behavior: "instant" }]]);
  assert.equal(inner.scrollTop, 87.5);
  assert.deepEqual(outer.calls, []);
  assert.deepEqual([html.calls, body.calls], [[], []]);
});

test("a box with nothing to scroll, or that does not scroll for a person, is passed over for the one around it", () => {
  for (const overflowY of ["visible", "hidden", "clip"]) {
    const { body } = page();
    const outer = box("outer", body);
    const inner = box("inner", outer, { overflowY });
    const row = element("row", { parent: inner });
    assert.equal(scrollAt(row, "PageDown").ok, true, overflowY);
    assert.deepEqual(inner.calls, [], overflowY);
    assert.equal(outer.calls.length, 1, overflowY);
  }
  // Auto, but everything fits.
  const { body } = page();
  const outer = box("outer", body);
  const fits = box("fits", outer, { scrollHeight: 200, clientHeight: 200 });
  scrollAt(element("row", { parent: fits }), "PageDown");
  assert.deepEqual(fits.calls, []);
  assert.equal(outer.calls.length, 1);
  // "scroll" and "overlay" count as boxes too.
  for (const overflowY of ["scroll", "overlay"]) {
    const { body } = page();
    const list = box("list", body, { overflowY });
    assert.equal(scrollAt(element("row", { parent: list }), "PageDown").ok, true, overflowY);
  }
});

test("nothing scrolls at an element that no box holds: the page (html, body, the scrolling element) is never taken for a box", () => {
  const { html, body } = page();
  const paragraph = element("p", { parent: body });
  assert.deepEqual(scrollAt(paragraph, "PageDown"), { ok: false, reason: "none" });
  assert.deepEqual(scrollAt(body, "End"), { ok: false, reason: "none" });
  assert.deepEqual(scrollAt(html, "End"), { ok: false, reason: "none" });
  // Quirks mode: the body is the scrolling element.
  document.scrollingElement = body;
  assert.deepEqual(scrollAt(paragraph, "Home"), { ok: false, reason: "none" });
  assert.deepEqual([html.calls, body.calls, paragraph.calls], [[], [], []]);
});

test("Home goes to the top and End to the end of the box, in one step; PageUp goes up a page", () => {
  const { body } = page();
  const list = box("list", body);
  list.scrollTop = 300;
  assert.equal(scrollAt(list, "PageUp").after, 125);
  assert.deepEqual(list.calls.at(-1), ["scrollBy", { top: -175, behavior: "instant" }]);
  assert.equal(scrollAt(list, "End").after, 440);
  assert.deepEqual(list.calls.at(-1), ["scrollTo", { top: 640, behavior: "instant" }]);
  const home = scrollAt(list, "Home");
  assert.equal(home.after, 0);
  assert.equal(home.before, 440);
  // Home is asked for as far above the top as the box is long: the browser clamps it to the top, whichever way offsets count.
  assert.deepEqual(list.calls.at(-1), ["scrollTo", { top: -640, behavior: "instant" }]);
});

test("a box inside a shadow root, or slotted into one, is found through its host", () => {
  const { body } = page();
  const host = box("host", body);
  const shadow = { host };
  const inside = element("inside");
  inside.root = shadow;
  assert.equal(scrollAt(inside, "PageDown").ok, true);
  assert.equal(host.calls.length, 1);
  const slot = element("slot", { parent: box("panel", body) });
  const slotted = element("slotted", { parent: body });
  slotted.assignedSlot = slot;
  assert.equal(scrollAt(slotted, "PageDown").ok, true);
  assert.equal(slot.parentElement.calls.length, 1);
});

test("an element that is not on the page any more is gone, and an unknown key scrolls nothing", () => {
  const { body } = page();
  const list = box("list", body);
  const row = element("row", { parent: list });
  row.isConnected = false;
  assert.deepEqual(scrollAt(row, "PageDown"), { ok: false, reason: "gone" });
  assert.deepEqual(run(SCROLL_STATE, row), { ok: false, reason: "gone" });
  const live = element("live", { parent: list });
  assert.deepEqual(scrollAt(live, "ArrowDown"), { ok: false, reason: "key" });
  assert.deepEqual(list.calls, []);
});

test("the state of the box is read without scrolling it", () => {
  const { body } = page();
  const list = box("list", body);
  list.scrollTop = 120;
  const row = element("row", { parent: list });
  assert.deepEqual(run(SCROLL_STATE, row), {
    ok: true,
    self: false,
    after: 120,
    min: 0,
    max: 440,
  });
  assert.deepEqual(run(SCROLL_STATE, list).self, true);
  assert.deepEqual(run(SCROLL_STATE, body), { ok: false, reason: "none" });
  assert.deepEqual(list.calls, []);
});

test("a box that is at its end or its top stays where it is: the press is not handed on to the box around it", () => {
  const { html, body } = page();
  const outer = box("outer", body);
  const inner = box("inner", outer, { clientHeight: 100, scrollHeight: 300 });
  const row = element("row", { parent: element("li", { parent: inner }) });
  inner.scrollTop = 200;
  for (const key of ["PageDown", "End"]) {
    const result = scrollAt(row, key);
    assert.equal(result.ok, true, key);
    assert.equal(result.before, 200, key);
    assert.equal(result.after, result.before, key);
  }
  inner.scrollTop = 0;
  for (const key of ["PageUp", "Home"]) {
    const result = scrollAt(row, key);
    assert.equal(result.ok, true, key);
    assert.equal(result.after, result.before, key);
  }
  // The inner box was asked each time, and nothing else was: not the box around it, not the page.
  assert.equal(inner.calls.length, 4);
  assert.deepEqual([outer.calls, body.calls, html.calls], [[], [], []]);
  assert.equal(outer.scrollTop, 0);
  // The same when the element is the box itself.
  inner.scrollTop = 200;
  assert.equal(scrollAt(inner, "PageDown").after, 200);
  assert.deepEqual(outer.calls, []);
});

test("a box with no height is not a box, and the one that scrolls above it is found", () => {
  const { body } = page();
  const outer = box("outer", body);
  const collapsed = element("collapsed", {
    parent: outer,
    overflowY: "auto",
    scrollHeight: 50,
    clientHeight: 0,
  });
  const row = element("row", { parent: collapsed });
  const result = scrollAt(row, "PageDown");
  assert.equal(result.ok, true);
  assert.equal(result.self, false);
  assert.deepEqual(collapsed.calls, []);
  assert.equal(outer.calls.length, 1);
  assert.deepEqual(scrollAt(element("lone", { parent: collapsed }), "Home").ok, true);
});

test("the body is the page's while its overflow goes to the viewport, and a box of its own when the root keeps its overflow", () => {
  // The root's overflow-y is visible: the body's overflow propagates, so a press at an element in it has no box.
  const propagated = page();
  const text = element("p", { parent: propagated.body });
  assert.deepEqual(scrollAt(text, "PageDown"), { ok: false, reason: "none" });
  assert.deepEqual(propagated.body.calls, []);
  // `html { overflow: hidden } body { overflow: auto; height: 100% }`: the body scrolls, and it is a box.
  for (const root of ["hidden", "auto", "scroll", "clip"]) {
    const kept = page({ root });
    const paragraph = element("p", { parent: kept.body });
    const result = scrollAt(paragraph, "PageDown");
    assert.equal(result.ok, true, root);
    assert.equal(result.self, false, root);
    assert.equal(kept.body.calls.length, 1, root);
    assert.deepEqual(kept.html.calls, [], root);
    assert.equal(scrollAt(kept.body, "End").self, true, root);
  }
  // The html element itself is never a box, nor the scrolling element.
  const kept = page({ root: "hidden" });
  assert.deepEqual(scrollAt(kept.html, "End"), { ok: false, reason: "none" });
});

test("the state is read from the box that was scrolled, also when the page has changed which box is nearest", () => {
  const { body } = page();
  const outer = box("outer", body);
  // A wrapper that fits its list: not a box.
  const wrapper = element("wrapper", {
    parent: outer,
    overflowY: "auto",
    scrollHeight: 200,
    clientHeight: 200,
  });
  const row = element("row", { parent: wrapper });
  const scrolled = scrollAt(row, "PageDown");
  assert.equal(scrolled.self, false);
  assert.equal(outer.scrollTop, 175);
  // The lazy list grows, and now the wrapper has more than it shows: a walk from the row would stop at the wrapper.
  wrapper.scrollHeight = 2000;
  wrapper.clientHeight = 100;
  assert.deepEqual(run(SCROLL_STATE, row), {
    ok: true,
    self: false,
    after: 175,
    min: 0,
    max: 440,
  });
  assert.deepEqual(wrapper.calls, []);
  // The next press looks again, and scrolls the wrapper.
  assert.equal(scrollAt(row, "PageDown").clientHeight, 100);
  assert.equal(wrapper.calls.length, 1);
  assert.equal(run(SCROLL_STATE, row).max, 1900);
  // The box that was scrolled is gone from the page: there is no state to read.
  wrapper.isConnected = false;
  assert.deepEqual(run(SCROLL_STATE, row), { ok: false, reason: "gone" });
});

test("a box that overflows upward (a column-reverse chat history) is scrolled up and down, and Home and End go to its true top and bottom", () => {
  const { body } = page();
  const chat = box("chat", body, {
    upward: true,
    display: "flex",
    flexDirection: "column-reverse",
  });
  const message = element("message", { parent: chat });
  // Its extent is 440: offsets run from -440 (the top) to 0 (the bottom, where it starts).
  assert.equal(scrollAt(message, "PageUp").after, -175);
  assert.deepEqual(chat.calls.at(-1), ["scrollBy", { top: -175, behavior: "instant" }]);
  assert.deepEqual(run(SCROLL_STATE, message), {
    ok: true,
    self: false,
    after: -175,
    min: -440,
    max: 0,
  });
  assert.equal(scrollAt(message, "PageUp").after, -350);
  assert.equal(scrollAt(message, "PageUp").after, -440);
  assert.deepEqual(run(SCROLL_STATE, message), {
    ok: true,
    self: false,
    after: -440,
    min: -440,
    max: 0,
  });
  assert.equal(scrollAt(message, "PageDown").after, -265);
  // End is the bottom (offset 0) and Home the top (-440), the other way round from an ordinary box's 440 and 0.
  const end = scrollAt(message, "End");
  assert.deepEqual([end.before, end.after], [-265, 0]);
  assert.deepEqual(run(SCROLL_STATE, message), {
    ok: true,
    self: false,
    after: 0,
    min: -440,
    max: 0,
  });
  const home = scrollAt(message, "Home");
  assert.deepEqual([home.before, home.after], [0, -440]);
  assert.deepEqual(chat.calls.at(-1), ["scrollTo", { top: -640, behavior: "instant" }]);
  assert.equal(run(SCROLL_STATE, message).after, run(SCROLL_STATE, message).min);
});

test("a box is taken to overflow upward from its offset when that is negative, and from column-reverse when it is at 0; other boxes are ordinary", () => {
  const { body } = page();
  const state = (node) => {
    const { min, max } = run(SCROLL_STATE, element("row", { parent: node }));
    return [min, max];
  };
  // At the bottom of a column-reverse flex box (and inline-flex): offset 0, and still upward.
  for (const display of ["flex", "inline-flex"])
    assert.deepEqual(
      state(box("chat", body, { display, flexDirection: "column-reverse" })),
      [-440, 0],
      display,
    );
  // Any other flow at 0 is an ordinary box: a plain column, a row-reverse, a column-reverse that is not a flex container.
  assert.deepEqual(state(box("a", body, { display: "flex", flexDirection: "column" })), [0, 440]);
  assert.deepEqual(
    state(box("b", body, { display: "flex", flexDirection: "row-reverse" })),
    [0, 440],
  );
  assert.deepEqual(
    state(box("c", body, { display: "block", flexDirection: "column-reverse" })),
    [0, 440],
  );
  // A negative offset says it overflows upward whatever the style says.
  const other = box("other", body, { upward: true });
  other.scrollTop = -100;
  assert.deepEqual(state(other), [-440, 0]);
  // A positive offset says it does not, even for column-reverse.
  const scrolled = box("scrolled", body, { display: "flex", flexDirection: "column-reverse" });
  scrolled.scrollTop = 100;
  assert.deepEqual(state(scrolled), [0, 440]);
});
