import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./fixtures/fake-views.mjs";
import { agentSetup } from "./fixtures/fake-drivers.mjs";

// The page's view is square. Its bottom corners follow the container's, which the window cannot do for a native view (Electron's
// setBorderRadius rounds all four or none), so the manager asks for two small covers over them (`Deps.corners`) while the view is shown.
// What the covers are and where they sit is browser-host.test.mjs; what the pane sends is browser-corners-dom.test.mjs. Here: when the
// manager asks for them, where, in what colours, and when it takes them away.

const RECT = { x: 100, y: 50, width: 400, height: 500 };
const GROUND = "#f6f6f7";
const HAIRLINE = "#dddddf";
const pane = (extra = {}) => ({
  chatId: "c",
  rect: RECT,
  radius: 7,
  ground: GROUND,
  hairline: HAIRLINE,
  visible: true,
  still: false,
  ...extra,
});
const spec = (extra = {}) => ({
  bounds: RECT,
  radius: 7,
  ring: 1,
  ground: GROUND,
  hairline: HAIRLINE,
  ...extra,
});
function corners(options = {}) {
  const asked = [];
  const env = setup({ corners: (wanted) => asked.push(wanted), ...options });
  env.manager.openUrl("c", "https://example.com/");
  return { ...env, asked, last: () => asked.at(-1) };
}

test("the page's own view is never rounded: it is square, and the corners are asked for apart from it", () => {
  const { manager, views, asked } = corners();
  manager.setViewport(pane());
  assert.deepEqual(views[0].bounds, RECT);
  assert.equal(views[0].radius, null, "setBorderRadius would round all four corners");
  assert.deepEqual(asked, [spec()]);
});

test("the corners are asked for once for a place, and again when the place, the size or a colour changes", () => {
  const { manager, asked, setZoom } = corners();
  manager.setViewport(pane());
  manager.setViewport(pane());
  assert.equal(asked.length, 1, "the same message changes nothing");
  manager.setViewport(pane({ rect: { ...RECT, width: 420 } }));
  assert.deepEqual(asked.at(-1), spec({ bounds: { ...RECT, width: 420 } }));
  manager.setViewport(pane({ rect: { ...RECT, width: 420 }, radius: 6 }));
  assert.equal(asked.at(-1).radius, 6);
  // The theme changed: the same page, the same place, the other colours (redrawn).
  manager.setViewport(
    pane({ rect: { ...RECT, width: 420 }, radius: 6, ground: "#2f2f30", hairline: "#444445" }),
  );
  assert.deepEqual(
    [asked.at(-1).ground, asked.at(-1).hairline, asked.length],
    ["#2f2f30", "#444445", 4],
  );
  // The window's page zoom scales the rectangle, the radius and the hairline with it.
  setZoom(2);
  manager.setViewport(
    pane({ rect: { ...RECT, width: 420 }, radius: 6, ground: "#2f2f30", hairline: "#444445" }),
  );
  assert.deepEqual(asked.at(-1), {
    bounds: { x: 200, y: 100, width: 840, height: 1000 },
    radius: 12,
    ring: 2,
    ground: "#2f2f30",
    hairline: "#444445",
  });
});

test("the corners are taken away whenever the page's view is not shown", () => {
  const { manager, asked, last } = corners();
  const shown = () => {
    manager.setViewport(pane());
    assert.deepEqual(last(), spec());
  };
  // An overlay over the pane: the view is hidden and a still stands in for it.
  shown();
  manager.setViewport(pane({ still: true }));
  assert.equal(last(), null, "a still");
  shown();
  manager.setViewport(pane({ visible: false }));
  assert.equal(last(), null, "the pane is closed");
  shown();
  manager.setViewport(pane({ chatId: "other" }));
  assert.equal(last(), null, "another chat's pane");
  shown();
  manager.setViewport(pane({ owner: "agent" }));
  assert.equal(last(), null, "the other tab of the chat");
  shown();
  manager.hideViews();
  assert.equal(last(), null, "the window's page reloaded or crashed");
  shown();
  manager.dispose();
  assert.equal(last(), null, "the manager is gone");
  const before = asked.length;
  manager.setViewport(pane());
  assert.equal(asked.length, before, "and asks for nothing after it");
});

test("a page with nothing to show (closed, or not loaded) has no corners", () => {
  const { manager, last } = corners();
  manager.setViewport(pane());
  assert.deepEqual(last(), spec());
  manager.close("c");
  assert.equal(last(), null);
});

test("no corners where the pane says its bottom is square or has not said its colours", () => {
  const { manager, asked } = corners();
  // A strip under the page, or no rounded container: the pane sends no radius.
  manager.setViewport(pane({ radius: 0 }));
  manager.setViewport(pane({ radius: undefined }));
  manager.setViewport(pane({ radius: "7" }));
  assert.deepEqual(
    asked,
    [],
    "a view that is square at the bottom needs nothing and asks for nothing",
  );
  for (const missing of ["ground", "hairline"]) {
    const unsaid = corners();
    unsaid.manager.setViewport(pane({ [missing]: undefined }));
    assert.deepEqual(unsaid.asked, [], `no ${missing}: a pair of colours is both or none`);
  }
});

test("the colours are put in a page, so only #rrggbb gets through; anything else leaves the last good ones", () => {
  const { manager, last } = corners();
  manager.setViewport(pane());
  assert.deepEqual(last(), spec());
  for (const bad of [
    "red",
    "#fff",
    "#f6f6f7;background:url(//evil)",
    "rgb(1,2,3)",
    "</style><script>",
    7,
    null,
  ]) {
    manager.setViewport(pane({ ground: bad, hairline: bad }));
    assert.deepEqual(last(), spec(), `${String(bad)} leaves the last good colours`);
  }
  // A radius beyond what a container has is cut, as before.
  manager.setViewport(pane({ radius: 99 }));
  assert.equal(last().radius, 32);
});

test("an agent's view in the pane has the corners too, and loses them in the holder", async () => {
  const asked = [];
  const env = agentSetup({ corners: (wanted) => asked.push(wanted) });
  await env.open("chat");
  const show = (extra = {}) =>
    env.manager.setViewport({
      chatId: "chat",
      owner: "agent",
      rect: RECT,
      radius: 7,
      ground: GROUND,
      hairline: HAIRLINE,
      visible: true,
      still: false,
      ...extra,
    });
  show();
  assert.deepEqual(asked.at(-1), spec());
  assert.equal(env.views[0].radius, null);
  show({ still: true });
  assert.equal(asked.at(-1), null);
  assert.equal(env.views[0].where, "holder");
});

/* ---------- A click in a corner ---------- */

// A corner is a cover, and a click on it gives it the keyboard (Electron has no unfocusable view). It goes back to whoever had it: the page
// on show, if the page had it, as after a press in the page; the app's own page otherwise, and always while the address is being typed.
function clicked(options = {}) {
  let gives = 0;
  let active = true;
  const clock = { t: 10_000 };
  const env = corners({
    keyboard: { held: () => false, give: () => gives++, active: () => active },
    now: () => clock.t,
    ...options,
  });
  env.manager.setViewport(pane());
  const page = env.views[0].webContents;
  return { ...env, page, clock, gives: () => gives, inactive: () => (active = false) };
}

test("a click in a corner of the page that had the keyboard gives the keyboard back to that page", () => {
  // The page loses it as the cover takes it (blur, then the cover's focus)...
  const a = clicked();
  a.page.emit("focus");
  a.page.emit("blur");
  a.clock.t += 20;
  a.manager.cornerFocused();
  assert.deepEqual([a.page.focusCalls, a.gives()], [1, 0]);
  // ...or the cover's focus comes first.
  const b = clicked();
  b.page.emit("focus");
  b.manager.cornerFocused();
  assert.deepEqual([b.page.focusCalls, b.gives()], [1, 0]);
});

test("the keyboard goes to the app's page when the page did not have it, or lost it long ago", () => {
  const never = clicked();
  never.manager.cornerFocused();
  assert.deepEqual([never.page.focusCalls, never.gives()], [0, 1]);
  const old = clicked();
  old.page.emit("focus");
  old.page.emit("blur");
  old.clock.t += 5000;
  old.manager.cornerFocused();
  assert.deepEqual([old.page.focusCalls, old.gives()], [0, 1], "the composer had it since");
});

test("while the address is being typed the keyboard goes back to the field, never to the page", () => {
  const typing = clicked();
  typing.page.emit("focus");
  typing.page.emit("blur");
  typing.manager.setViewport(pane({ editing: true }));
  const before = typing.gives();
  typing.manager.cornerFocused();
  assert.deepEqual([typing.page.focusCalls, typing.gives() - before], [0, 1]);
});

test("while JAI's card asks for the page the keyboard stays with the card; once it is answered a click in a corner is the page's again", () => {
  const asked = clicked();
  asked.page.focused = true;
  asked.page.emit("focus");
  // The card takes the keyboard from the page, whose covers are still up until the still stands in for it.
  asked.manager.pageDialog(
    asked.page,
    { type: "confirm", message: "Sure?", origin: "https://example.com", embedded: false },
    () => {},
  );
  asked.page.focused = false;
  asked.page.emit("blur");
  const card = asked.events.findLast((event) => event.type === "dialog");
  assert.ok(card, "the card is shown");
  assert.notEqual(asked.last(), null, "the covers are up");
  const before = asked.gives();
  asked.clock.t += 100;
  asked.manager.cornerFocused();
  assert.deepEqual([asked.page.focusCalls, asked.gives() - before], [0, 1]);
  asked.manager.answerDialog("c", card.dialog.id, true, false);
  asked.page.emit("focus");
  asked.manager.cornerFocused();
  assert.deepEqual([asked.page.focusCalls, asked.gives() - before], [1, 1]);
});

test("a page is not given the keyboard while the app is not the active window, and a page that is not on show is not given it at all", () => {
  const away = clicked();
  away.page.emit("focus");
  away.page.emit("blur");
  away.inactive();
  away.manager.cornerFocused();
  assert.deepEqual(
    [away.page.focusCalls, away.gives()],
    [0, 1],
    "give() does nothing for a window that is not active",
  );
  const closed = clicked();
  closed.page.emit("focus");
  closed.manager.setViewport(pane({ chatId: "other" }));
  closed.manager.cornerFocused();
  assert.deepEqual([closed.page.focusCalls, closed.gives()], [0, 1]);
  const none = corners({ keyboard: undefined });
  assert.doesNotThrow(() => none.manager.cornerFocused());
});
