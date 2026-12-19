import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createBrowserManager, hasCredentials, isLoadable, watchMainPage } from "../src/browser.ts";
import { CLOSED_BY_USER, CLOSED_NOTE } from "../src/browser-port.ts";
import { FakeView, setup } from "./fixtures/fake-views.mjs";
import { FakeItem, finish, startDownload } from "./fixtures/fake-downloads.mjs";
import { agentSetup, signal } from "./fixtures/fake-drivers.mjs";

// The browser manager's agent tabs: where their views live, how many there are, what closes them, and the port the driver stands on.
// Unit tests over fake views (fixtures/fake-views.mjs) and, where the manager and the driver meet, the real driver over a fake debugger.
// The same things against real Electron are in browser-agent-electron.test.mjs.

const flush = () => new Promise((resolve) => setImmediate(resolve));
/** Moves the fake clock on in steps of a poll, letting what each step wakes run before the next. */
async function advance(t, ms) {
  for (let left = ms; left > 0; left -= 250) {
    t.mock.timers.tick(Math.min(250, left));
    await flush();
  }
}
const PAGE = "https://example.com/";
const PANE = { x: 100, y: 50, width: 420, height: 262.5 };

const driverFor = (env, index) => env.drivers[index];
/** What a call that names no tab says when the agent has none, and is not `open`. */
const NO_TAB = {
  outcome: "no tab of yours is open; use open, or tabs to list the open ones",
  isError: true,
};

/* ---------- Addresses ---------- */

test("credentials in an address are told apart from a web address", () => {
  assert.equal(hasCredentials("https://user:pw@example.com/"), true);
  assert.equal(hasCredentials("http://user@example.com/"), true);
  assert.equal(hasCredentials("https://:pw@example.com/"), true);
  assert.equal(hasCredentials("https://example.com/user:pw@x"), false);
  assert.equal(hasCredentials("https://example.com/?next=https://u:p@evil.test/"), false);
  assert.equal(hasCredentials("not a url"), false);
  assert.equal(isLoadable("https://example.com/"), true);
  assert.equal(
    isLoadable("http://192.168.1.20:8080/admin"),
    true,
    "a page on the local network may load",
  );
  assert.equal(isLoadable("http://127.0.0.1:3000/"), true);
  assert.equal(isLoadable("http://localhost:3000/"), true);
  assert.equal(isLoadable("https://u:p@example.com/"), false);
  assert.equal(isLoadable("file:///etc/passwd"), false);
  assert.equal(isLoadable("javascript:1"), false);
});

for (const owner of ["user", "agent"]) {
  test(`${owner} tab: an address with a user name or password is refused, whether it is given, followed or redirected to`, async () => {
    const env = agentSetup();
    const { manager, views, events } = env;
    const credentialed = "https://user:pass@example.com/secret";
    // Given: nothing is made, nothing loads.
    assert.deepEqual(manager.openUrl("c", credentialed, owner), {
      ok: false,
      reason: "credentials",
    });
    assert.equal(views.length, 0);
    assert.equal(manager.go("c", credentialed, owner).ok, false);
    assert.equal(views.length, 0);
    // Followed or redirected to, in a tab that shows a page: stopped, and said.
    assert.equal(manager.openUrl("c", PAGE, owner).ok, true);
    const contents = views[0].webContents;
    // Typed into the address field of a tab that exists: refused, and the page stays.
    assert.equal(manager.go("c", credentialed, owner).ok, false);
    assert.equal(manager.go("c", "https://user:pass@example.org/", owner).reason, "invalid");
    assert.deepEqual(contents.loads, [PAGE]);
    for (const event of ["will-navigate", "will-redirect", "will-frame-navigate"]) {
      for (const isMainFrame of [true, false])
        assert.equal(
          contents.navigate(event, credentialed, isMainFrame).defaultPrevented,
          true,
          `${event} main=${isMainFrame}`,
        );
      // A redirect through a credentialed address to a good one is stopped at the credentialed hop.
      assert.equal(
        contents.navigate(event, "https://u@example.org/", true).defaultPrevented,
        true,
        `${event} user only`,
      );
      assert.equal(contents.navigate(event, "https://example.org/", true).defaultPrevented, false);
    }
    const blocked = events.filter((event) => event.type === "notice" && event.kind === "blocked");
    assert.ok(blocked.length > 0);
    assert.equal(blocked.at(-1).owner, owner);
    assert.match(
      events.filter((event) => event.type === "notice" && event.text.includes("user name")).at(-1)
        .text,
      /^Blocked an address with a user name or password in it\.$/,
    );
    // A pop-up to one is not loaded.
    contents.openHandler({ url: credentialed, disposition: "new-window" });
    await Promise.resolve();
    assert.deepEqual(contents.loads, [PAGE]);
    assert.match(
      events.filter((event) => event.type === "notice").at(-1).text,
      /user name or password/,
    );
  });

  test(`${owner} tab: other schemes are refused by redirect as before; loopback and the local network are let through`, () => {
    const { manager, views } = agentSetup();
    manager.openUrl("c", "http://192.168.1.20:8080/", owner);
    const contents = views[0].webContents;
    for (const url of ["file:///etc/passwd", "javascript:1", "zoommtg://x", "data:text/html,x"])
      assert.equal(contents.navigate("will-redirect", url, true).defaultPrevented, true, url);
    for (const url of [
      "http://127.0.0.1:3000/",
      "http://localhost/",
      "http://10.0.0.5/x",
      "http://[::1]:8080/",
    ])
      assert.equal(contents.navigate("will-redirect", url, true).defaultPrevented, false, url);
  });
}

/* ---------- Where an agent's view lives ---------- */

test("an agent's view is made in the holder, never hidden, and moves into the pane and back; the driver is told its size each time", async () => {
  const env = agentSetup();
  const { manager, views, placements } = env;
  await env.open("chat");
  const view = views[0];
  assert.equal(view.owner, "agent");
  assert.equal(view.where, "holder");
  const driver = driverFor(env, 0);
  assert.deepEqual(
    driver.sizes.slice(-1),
    [{ width: 1280, height: 800 }],
    "never shown: the default size",
  );
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1280, height: 800 });
  const visible = (v) => v.calls.filter(([kind]) => kind === "visible");
  assert.deepEqual(visible(view), [], "an agent's view is never told to show or hide");

  const show = (rect, extra = {}) =>
    manager.setViewport({
      chatId: "chat",
      owner: "agent",
      rect,
      visible: true,
      still: false,
      ...extra,
    });
  show(PANE);
  assert.equal(view.where, "pane");
  assert.deepEqual(view.bounds, { x: 100, y: 50, width: 420, height: 263 });
  assert.deepEqual(
    driver.sizes.at(-1),
    { width: 420, height: 263 },
    "the pane's own size, whole pixels",
  );
  const sizesAfterShow = driver.sizes.length;
  show(PANE);
  assert.equal(driver.sizes.length, sizesAfterShow, "the same rectangle changes nothing");

  show({ x: 100, y: 50, width: 320, height: 200 });
  assert.deepEqual(driver.sizes.at(-1), { width: 320, height: 200 });
  assert.deepEqual(view.bounds, { x: 100, y: 50, width: 320, height: 200 });

  // Every way a view leaves the pane puts it back in the holder at the size it had in the pane, which is not laid out again, still visible.
  for (const leave of [
    () =>
      manager.setViewport({
        chatId: "chat",
        owner: "agent",
        rect: PANE,
        visible: true,
        still: true,
      }),
    () =>
      manager.setViewport({
        chatId: "other",
        owner: "agent",
        rect: PANE,
        visible: true,
        still: false,
      }),
    () =>
      manager.setViewport({
        chatId: "chat",
        owner: "user",
        rect: PANE,
        visible: true,
        still: false,
      }),
    () =>
      manager.setViewport({
        chatId: "chat",
        owner: "agent",
        rect: PANE,
        visible: false,
        still: false,
      }),
    () => manager.hideViews(),
  ]) {
    show(PANE);
    assert.equal(view.where, "pane");
    const told = driver.sizes.length;
    leave();
    assert.equal(view.where, "holder");
    assert.deepEqual(view.bounds, { x: 0, y: 0, width: 420, height: 263 });
    assert.deepEqual(driver.sizes.at(-1), { width: 420, height: 263 });
    assert.equal(driver.sizes.length, told, "leaving the pane does not lay the page out again");
  }
  assert.deepEqual(visible(view), [], "still never hidden");
  assert.deepEqual(
    placements.map((p) => p.where),
    placements.map((_, i) => (i % 2 === 0 ? "pane" : "holder")),
    "the view alternates between the pane and the holder, and is placed only when it moves",
  );
});

test("a pane with no room does not show an agent's view, and a size out of range is bounded", async () => {
  const env = agentSetup();
  await env.open("chat");
  const driver = driverFor(env, 0);
  env.manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: { x: 0, y: 0, width: 0, height: 300 },
    visible: true,
    still: false,
  });
  assert.equal(env.views[0].where, "holder");
  assert.ok(driver.sizes.every((size) => size.width >= 100 && size.height >= 100));
  // A page much bigger than the pane's limit is laid out at the limit.
  env.manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: { x: 0, y: 0, width: 90_000, height: 90_000 },
    visible: true,
    still: false,
  });
  assert.deepEqual(driver.sizes.at(-1), { width: 8192, height: 8192 });
});

test("a tab that no pane has shown takes the size the pane last had, once; a tab keeps its size in the holder", async () => {
  const env = agentSetup();
  const { manager, views } = env;
  const show = (chatId, rect, owner = "agent") =>
    manager.setViewport({ chatId, owner, rect, visible: true, still: false });
  // No pane yet: the default.
  await env.open("first");
  assert.deepEqual(driverFor(env, 0).sizes.at(-1), { width: 1280, height: 800 });
  // The pane shows a person's tab at 500 x 300, then hides (it says no rectangle): a tab made now takes 500 x 300.
  show("first", { x: 0, y: 0, width: 500, height: 300 }, "user");
  manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
  await env.open("second");
  assert.deepEqual(driverFor(env, 1).sizes.at(-1), { width: 500, height: 300 });
  assert.deepEqual(views.at(-1).bounds, { x: 0, y: 0, width: 500, height: 300 });
  // The pane moves on to another size; the tab waiting in the holder is not laid out again, and keeps the size it had.
  show("first", { x: 0, y: 0, width: 700, height: 400 }, "user");
  assert.deepEqual(driverFor(env, 1).sizes, [{ width: 500, height: 300 }]);
  // Shown, it takes the pane's; away again, it keeps that.
  show("second", { x: 0, y: 0, width: 700, height: 400 });
  assert.deepEqual(driverFor(env, 1).sizes.at(-1), { width: 700, height: 400 });
  manager.setViewport({ chatId: null, rect: null, visible: false, still: false });
  assert.deepEqual(driverFor(env, 1).sizes.at(-1), { width: 700, height: 400 });
  assert.equal(driverFor(env, 1).sizes.length, 2);
});

const show = (env, rect) =>
  env.manager.setViewport({ chatId: "chat", owner: "agent", rect, visible: true, still: false });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a size the driver failed at is told once more after a moment, not by every event; another size goes at once", async () => {
  mock.method(console, "error", () => {});
  try {
    const env = agentSetup({ sizeRetryMs: 80 });
    await env.open("chat");
    const driver = driverFor(env, 0);
    let failing = true;
    driver.setViewport = async (size) => {
      driver.sizes.push(size);
      if (failing) throw new Error("the browser did not answer");
    };
    const before = driver.sizes.length;
    const rect = { x: 0, y: 0, width: 400, height: 300 };
    show(env, rect);
    await flush();
    assert.equal(driver.sizes.length - before, 1);
    // Events on the page that does not answer (the pane says its place again and again) send nothing.
    for (let i = 0; i < 5; i++) show(env, rect);
    await flush();
    assert.equal(driver.sizes.length - before, 1, "not re-sent by each event");
    // Once more after the delay, and that one fails too: no more for this size.
    await wait(160);
    assert.equal(driver.sizes.length - before, 2, "one retry");
    for (let i = 0; i < 5; i++) show(env, rect);
    await wait(160);
    assert.equal(driver.sizes.length - before, 2, "and no more");
    // Another size is sent at once; the retry that then succeeds is the last word, and the size is not sent again.
    failing = false;
    show(env, { ...rect, width: 450 });
    await flush();
    assert.deepEqual(driver.sizes.at(-1), { width: 450, height: 300 });
    assert.equal(driver.sizes.length - before, 3);
    show(env, { ...rect, width: 450 });
    await wait(160);
    assert.equal(driver.sizes.length - before, 3);
    // A quiet page whose first try failed and whose retry works: back at the size, and the same size does not fail afterwards.
    failing = true;
    show(env, rect);
    await flush();
    failing = false;
    await wait(160);
    assert.equal(driver.sizes.length - before, 5, "the retry of a quiet page");
    show(env, rect);
    await wait(100);
    assert.equal(driver.sizes.length - before, 5);
  } finally {
    mock.restoreAll();
  }
});

/** A manager with an agent tab on show whose view's capture answers, and the driver that says when its size is applied. */
async function stillSetup() {
  const env = agentSetup();
  await env.open("chat");
  const driver = driverFor(env, 0);
  const contents = env.views[0].webContents;
  contents.capturePage = async () => {
    contents.onCapture?.();
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([1, 2, 3]) };
  };
  show(env, { x: 0, y: 0, width: 400, height: 300 });
  await flush();
  return { env, driver, contents };
}
const STILL = "data:image/jpeg;base64,AQID";

test("a still is not taken of a page that is between two layouts: while the driver has not applied the size, and across a size change", async () => {
  const { env, driver, contents } = await stillSetup();
  assert.equal(
    await env.manager.still("chat", "agent"),
    STILL,
    "control: taken when the page is at the size",
  );
  // The size was told and the driver has not answered: the view and the page are two layouts apart.
  let release;
  driver.setViewport = (size) => (
    driver.sizes.push(size),
    new Promise((resolve) => (release = resolve))
  );
  show(env, { x: 0, y: 0, width: 420, height: 300 });
  assert.equal(await env.manager.still("chat", "agent"), null, "not while the size is on its way");
  release();
  await flush();
  assert.equal(await env.manager.still("chat", "agent"), STILL, "taken once it has answered");
  // The pane is resized while the capture is being taken (the capture is of a view that changed under it): it is let go.
  contents.onCapture = () => show(env, { x: 0, y: 0, width: 480, height: 300 });
  driver.setViewport = async (size) => void driver.sizes.push(size);
  assert.equal(await env.manager.still("chat", "agent"), null, "not one taken across a resize");
  contents.onCapture = null;
  await flush();
  assert.equal(await env.manager.still("chat", "agent"), STILL);
});

test("a drag tells the driver every size once (the driver keeps the last), and no still is taken until it has answered", async () => {
  const env = agentSetup({ stillRefreshMs: 5 });
  await env.open("chat");
  const driver = driverFor(env, 0);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  driver.setViewport = async (size) => {
    driver.sizes.push(size);
    await held;
  };
  env.manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: { x: 0, y: 0, width: 400, height: 300 },
    visible: true,
    still: false,
  });
  const before = driver.sizes.length;
  for (let width = 410; width <= 450; width += 10)
    env.manager.setViewport({
      chatId: "chat",
      owner: "agent",
      rect: { x: 0, y: 0, width, height: 300 },
      visible: true,
      still: false,
    });
  assert.equal(driver.sizes.length - before, 5);
  assert.deepEqual(driver.sizes.at(-1), { width: 450, height: 300 });
  // Between the view's layout and the page's, a view of the page is not taken.
  let captured = 0;
  env.views[0].webContents.capturePage = async () => (
    captured++,
    { isEmpty: () => false, toJPEG: () => new Uint8Array([1]) }
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(captured, 0);
  release();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(captured > 0, "taken once the page has caught up");
});

test("a person's views keep being hidden and shown as before, and an agent's view is not drawn for a person's pane", async () => {
  const env = agentSetup();
  const { manager, views } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat");
  const [mine, agents] = views;
  assert.equal(mine.owner, "user");
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  assert.equal(mine.visible, true);
  assert.equal(
    agents.where,
    "holder",
    "the pane shows the person's tab of the chat, not the agent's",
  );
  manager.setViewport({ chatId: "chat", rect: PANE, visible: false, still: false });
  assert.equal(mine.visible, false);
  assert.deepEqual(
    agents.calls.filter(([kind]) => kind === "visible"),
    [],
  );
  assert.equal(manager.shown(), null);
  manager.setViewport({ chatId: "chat", owner: "agent", rect: PANE, visible: true, still: false });
  assert.equal(manager.shown().owner, "agent");
  assert.equal(mine.visible, false);
  assert.equal(agents.where, "pane");
});

test("views that are not shown are muted, from the moment they are made, and a shown one is not", async () => {
  const env = agentSetup();
  const { manager, views } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat");
  for (const view of views) {
    assert.equal(view.webContents.muted, true);
    assert.equal(
      view.webContents.muteCalls[0],
      true,
      "muted before anything could load: the first call mutes",
    );
  }
  const [mine, agents] = views;
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  assert.equal(mine.webContents.muted, false);
  assert.equal(agents.webContents.muted, true, "only the shown tab is heard");
  const calls = mine.webContents.muteCalls.length;
  manager.setViewport({ chatId: "chat", rect: { ...PANE, x: 5 }, visible: true, still: false });
  assert.equal(mine.webContents.muteCalls.length, calls, "no call when nothing changed");
  // A still stands in for the page while an overlay is up (⌘K): the view is hidden, and the page behind it is not cut off.
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: true });
  assert.equal(mine.visible, false);
  assert.equal(mine.webContents.muted, false, "a video does not cut out when an overlay opens");
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  assert.equal(mine.visible, true);
  assert.equal(mine.webContents.muted, false);
  // Another chat's tab in the pane, or no pane, silences it.
  manager.setViewport({ chatId: "other", rect: PANE, visible: true, still: false });
  assert.equal(mine.webContents.muted, true);
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  manager.setViewport({ chatId: "chat", rect: PANE, visible: false, still: false });
  assert.equal(mine.webContents.muted, true);
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: true });
  assert.equal(mine.webContents.muted, false);
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  manager.hideViews();
  assert.equal(mine.webContents.muted, true);
  manager.setViewport({ chatId: "chat", owner: "agent", rect: PANE, visible: true, still: false });
  assert.equal(agents.webContents.muted, false);
  // Behind a still it is heard too, and with no room in the pane it is not.
  manager.setViewport({ chatId: "chat", owner: "agent", rect: PANE, visible: true, still: true });
  assert.equal(agents.webContents.muted, false);
  assert.equal(agents.where, "holder", "the view itself waits in the holder behind the still");
  manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: { ...PANE, width: 0 },
    visible: true,
    still: false,
  });
  assert.equal(agents.webContents.muted, true);
  manager.hideViews();
  assert.equal(agents.webContents.muted, true);
});

test("a view made while the pane is showing its chat is silent until the layout shows it", () => {
  const { manager, views } = agentSetup();
  manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
  manager.openUrl("chat", PAGE);
  // Made muted, shown and unmuted in the same turn: the first call was the mute.
  assert.deepEqual(views[0].webContents.muteCalls, [true, false]);
});

/* ---------- The cap ---------- */

async function threeTabs(env) {
  for (const chat of ["a", "b", "c"]) await env.open(chat, `https://${chat}.example/`);
}

test("a fourth agent tab takes the place of the oldest tab that is idle", async () => {
  const env = agentSetup();
  await threeTabs(env);
  assert.equal(env.manager.agentViews(), 3);
  // `b` was used last before `d` comes: `a` is the oldest.
  await env.open("b", "https://b.example/2");
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.agentViews(), 3);
  assert.equal(env.manager.state("a", "agent").page, "empty");
  assert.equal(env.manager.state("a", "agent").evicted, true);
  assert.equal(env.manager.state("a", "agent").url, "https://a.example/", "its address stays");
  for (const chat of ["b", "c", "d"])
    assert.equal(env.manager.state(chat, "agent").page, "page", chat);
  assert.deepEqual(driverFor(env, 0).gone, ["evicted"]);
  assert.deepEqual(driverFor(env, 1).gone, []);
  assert.equal(env.removed.length, 1);
});

test("a tab whose chat is working, and a tab with a call in flight, are never given up", async () => {
  const env = agentSetup({ agentWaitMs: 1_000 });
  await threeTabs(env);
  env.working.add("a");
  // The oldest working, the next in flight: the third is the one.
  let release;
  driverFor(env, 1).hold = new Promise((resolve) => (release = resolve));
  const inFlight = env.open("b", "https://b.example/2");
  await flush();
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "page");
  assert.equal(env.manager.state("b", "agent").page, "page");
  assert.equal(env.manager.state("c", "agent").page, "empty");
  assert.deepEqual(driverFor(env, 2).gone, ["evicted"]);
  release();
  await inFlight;
});

test("with every tab in use the fourth waits, then fails with how many there are; a person's tabs are not touched", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup({ maxViews: 8 });
  for (let i = 0; i < 8; i++) env.manager.openUrl(`user${i}`, `https://u${i}.example/`);
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const userViews = env.manager.liveViews() - env.manager.agentViews();
  assert.equal(userViews, 8, "the people's 8 views and the agent's 3 are counted apart");
  let failure = null;
  const fourth = env.open("d", "https://d.example/").catch((error) => (failure = error));
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  assert.equal(failure, null, "it waits about 5 s");
  t.mock.timers.tick(1_500);
  await fourth;
  assert.equal(failure.message, "3 browser tabs are in use; finish or try again");
  assert.equal(env.manager.agentViews(), 3);
  assert.equal(env.manager.liveViews() - env.manager.agentViews(), 8);
  for (const chat of ["a", "b", "c"]) assert.equal(env.manager.state(chat, "agent").page, "page");
  for (let i = 0; i < 8; i++) assert.equal(env.manager.state(`user${i}`).page, "page");
});

test("a tab that waits for a place takes it as soon as a tab frees, and not before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  let done = false;
  const fourth = env.open("d", "https://d.example/").then(() => (done = true));
  await flush();
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(done, false);
  // The chat of `b` stops working: the next look finds a tab to give up.
  env.working.delete("b");
  t.mock.timers.tick(300);
  await fourth;
  assert.equal(env.manager.state("b", "agent").page, "empty");
  assert.equal(env.manager.state("d", "agent").page, "page");
});

test(
  "a call stopped while its tab waits for a place ends the wait: no view is made and no tab is given up",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const env = agentSetup();
    await threeTabs(env);
    for (const chat of ["a", "b", "c"]) env.working.add(chat);
    const controller = new AbortController();
    const fourth = env.open("d", "https://d.example/", controller.signal);
    const outcome = fourth.then(
      () => "opened",
      (error) => error.name,
    );
    await flush();
    t.mock.timers.tick(1_000);
    controller.abort();
    assert.equal(await outcome, "AbortError");
    // Places free up afterwards, and the time the wait would have had runs out: still nothing is made.
    env.working.clear();
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(env.views.length, 3, "no fourth view");
    assert.equal(env.manager.agentViews(), 3);
    assert.equal(env.manager.viewOf("d", "agent"), null);
    for (const chat of ["a", "b", "c"])
      assert.equal(env.manager.state(chat, "agent").page, "page", chat);
    for (const index of [0, 1, 2]) assert.deepEqual(driverFor(env, index).gone, [], `tab ${index}`);
    assert.equal(env.removed.length, 0);
  },
);

test("a call stopped in the moment a place frees takes nothing: the poll that would have given up a tab does not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const controller = new AbortController();
  const outcome = env.open("d", "https://d.example/", controller.signal).then(
    () => "opened",
    (error) => error.name,
  );
  await flush();
  // `a` stops working: the next look would give it up for `d`. The call is stopped first.
  env.working.delete("a");
  controller.abort();
  t.mock.timers.tick(300);
  await flush();
  assert.equal(await outcome, "AbortError");
  assert.equal(env.manager.state("a", "agent").page, "page", "a is not given up");
  assert.deepEqual(driverFor(env, 0).gone, []);
  assert.equal(env.views.length, 3);
  assert.equal(env.manager.agentViews(), 3);
});

test("after a stopped wait the chat's next call starts afresh and gets a place", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const controller = new AbortController();
  const stoppedCall = env.open("d", "https://d.example/", controller.signal).then(
    () => "opened",
    (error) => error.name,
  );
  await flush();
  controller.abort();
  assert.equal(await stoppedCall, "AbortError");
  env.working.delete("a");
  const again = env.open("d", "https://d.example/again");
  await flush();
  t.mock.timers.tick(300);
  await again;
  assert.equal(env.manager.state("d", "agent").page, "page");
  assert.equal(env.manager.state("d", "agent").url, "https://d.example/again");
  assert.equal(env.manager.state("a", "agent").page, "empty", "now the idle tab gives way");
  assert.equal(env.manager.agentViews(), 3);
});

test("a stopped wait ends at once, not at the next look", { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const controller = new AbortController();
  env.open("d", "https://d.example/", controller.signal).catch(() => {});
  await flush();
  // The attempt itself, as the port gives it: it is the one waiting.
  const attempt = driverFor(env, 3)
    .port.ready()
    .then(
      () => "made a tab",
      (error) => error.message,
    );
  controller.abort();
  await flush();
  assert.equal(
    await Promise.race([attempt, flush().then(() => "still waiting")]),
    "the wait for a browser tab was stopped",
  );
});

test("a call that follows a stopped one in the same moment does not inherit its stopped wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const controller = new AbortController();
  env.open("d", "https://d.example/", controller.signal).catch(() => {});
  await flush();
  controller.abort();
  // No time passes between the stop and the chat's next call.
  const next = env.open("d", "https://d.example/next");
  env.working.delete("a");
  await flush();
  t.mock.timers.tick(300);
  await next;
  assert.equal(env.manager.state("d", "agent").url, "https://d.example/next");
  assert.equal(env.manager.state("a", "agent").page, "empty");
  assert.equal(env.manager.agentViews(), 3);
});

test("the signal of a call that is over does nothing", async () => {
  const env = agentSetup();
  const controller = new AbortController();
  await env.open("a", PAGE, controller.signal);
  controller.abort();
  await flush();
  assert.equal(env.manager.state("a", "agent").page, "page");
  assert.deepEqual(driverFor(env, 0).gone, []);
  assert.equal(env.manager.agentViews(), 1);
});

test("the same with the real driver: a stopped call makes no view and gives up no tab once places free", async () => {
  const env = setup({ chatWorking: () => true, agentWaitMs: 2_000 });
  for (const chat of ["a", "b", "c"])
    env.manager.openUrl(chat, `https://${chat}.example/`, "agent");
  // Each chat's turn has called the tool, which is what makes its working count for its tab.
  for (const chat of ["a", "b", "c"])
    await env.manager
      .agent(chat, new AbortController().signal)
      .read({})
      .catch(() => {});
  assert.equal(env.manager.agentViews(), 3);
  const controller = new AbortController();
  const started = Date.now();
  const outcome = env.manager
    .agent("d", controller.signal)
    .open({ url: "https://d.example/" })
    .then(
      () => "opened",
      (error) => error.name,
    );
  await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  assert.equal(await outcome, "AbortError");
  assert.ok(Date.now() - started < 1_500, "it did not wait out the five seconds");
  // The chats stop working, and the time the wait would have had goes by.
  env.manager.close("c", "agent");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(env.views.length, 3, "no view was made for the stopped call");
  assert.equal(env.manager.viewOf("d", "agent"), null);
  assert.equal(env.manager.state("a", "agent").page, "page");
  assert.equal(env.manager.state("b", "agent").page, "page");
});

/** Starts a call to open a page and records how it ended, by chat. */
function opening(env, results, chat) {
  return env.open(chat, `https://${chat}.example/`).then(
    () => (results[chat] = "opened"),
    (error) => (results[chat] = error.message),
  );
}
const IN_USE = "3 browser tabs are in use; finish or try again";

test("two calls waiting for one place that a close frees: one takes it, the other goes on waiting for the rest of its time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  // Every chat here is in the middle of its turn, so none of the tabs may be given up for another except as the test frees them.
  for (const chat of ["a", "b", "c", "d", "e"]) env.working.add(chat);
  const results = {};
  // `d` starts waiting at 0 s (it would give up at 5 s), `e` at 1 s (at 6 s).
  const d = opening(env, results, "d");
  await flush();
  await advance(t, 1_000);
  const e = opening(env, results, "e");
  await flush();
  env.manager.close("b", "agent");
  await flush();
  assert.deepEqual(results, { d: "opened" }, "d took the place, and e did not fail for it");
  assert.equal(env.manager.agentViews(), 3);
  await advance(t, 4_000);
  assert.deepEqual(results, { d: "opened" }, "e is still waiting past the time d would have had");
  await advance(t, 900);
  assert.deepEqual(results, { d: "opened" }, "and until its own time is up");
  await advance(t, 300);
  await Promise.all([d, e]);
  assert.deepEqual(results, { d: "opened", e: IN_USE });
  assert.equal(env.manager.state("d", "agent").page, "page");
  assert.equal(env.manager.viewOf("e", "agent"), null);
});

test("the one that went on waiting gets the next place that frees", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  // Every chat here is in the middle of its turn, so none of the tabs may be given up for another except as the test frees them.
  for (const chat of ["a", "b", "c", "d", "e"]) env.working.add(chat);
  const results = {};
  const d = opening(env, results, "d");
  const e = opening(env, results, "e");
  await flush();
  env.manager.close("b", "agent");
  await flush();
  assert.deepEqual(results, { d: "opened" });
  await advance(t, 2_000);
  env.manager.close("c", "agent");
  await flush();
  await Promise.all([d, e]);
  assert.deepEqual(results, { d: "opened", e: "opened" });
  assert.equal(env.manager.agentViews(), 3);
  for (const chat of ["a", "d", "e"])
    assert.equal(env.manager.state(chat, "agent").page, "page", chat);
});

test("two calls whose polls fall on the same tick, with one place free: one takes it, the other goes on waiting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  // Every chat here is in the middle of its turn, so none of the tabs may be given up for another except as the test frees them.
  for (const chat of ["a", "b", "c", "d", "e"]) env.working.add(chat);
  const results = {};
  const d = opening(env, results, "d");
  const e = opening(env, results, "e");
  await flush();
  // `a` stops working: its tab may be given up. Both polls come due in this one tick of the clock, before either call looks again.
  env.working.delete("a");
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual(results, { d: "opened" });
  assert.equal(
    env.manager.state("a", "agent").page,
    "empty",
    "a gave way to d, and to no one else",
  );
  assert.equal(env.manager.agentViews(), 3);
  // e is not failed by the next looks either; it takes the next place that frees.
  await advance(t, 1_000);
  assert.deepEqual(results, { d: "opened" });
  env.working.delete("b");
  await advance(t, 250);
  await Promise.all([d, e]);
  assert.deepEqual(results, { d: "opened", e: "opened" });
  assert.equal(env.manager.state("b", "agent").page, "empty");
  assert.equal(env.manager.agentViews(), 3);
});

test(
  "a tab is not driven before its first committed blank page: the debugger and navigation refuse until then",
  { timeout: 5_000 },
  async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const env = agentSetup({
      // The blank page of a new tab is slow to commit; every other load answers at once.
      viewHook: (view) => {
        view.webContents.loadBehavior = (url) => (url === "about:blank" ? gate : Promise.resolve());
      },
    });
    const port = env.manager.agentPort("chat");
    const ready = port.ready();
    await flush();
    assert.equal(env.views.length, 1, "the view exists, and its blank page is still loading");
    assert.throws(() => port.debugger(), /tab closed; open again/);
    assert.deepEqual(await port.navigate(PAGE), { ok: false, reason: "tab closed; open again" });
    assert.deepEqual(await port.back(), { ok: false, reason: "tab closed; open again" });
    assert.equal(env.views[0].webContents.loads.includes(PAGE), false, "nothing was loaded in it");
    assert.equal(
      env.views[0].webContents.debugger.calls.length,
      0,
      "and nothing was attached to it",
    );
    release();
    await ready;
    assert.doesNotThrow(() => port.debugger());
    assert.deepEqual(await port.navigate(PAGE), { ok: true });
  },
);

test("a tab closed while another waits frees its place at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const fourth = env.open("d", "https://d.example/");
  await flush();
  env.manager.close("c", "agent");
  await fourth;
  assert.equal(env.manager.agentViews(), 3);
  assert.equal(env.manager.state("c", "agent"), null);
});

test("agent tabs and a person's views do not take each other's places", async () => {
  const env = agentSetup({ maxViews: 2 });
  // The agent's tabs first, so they are the first a careless count would give up.
  await threeTabs(env);
  env.manager.openUrl("u1", "https://u1.example/");
  env.manager.openUrl("u2", "https://u2.example/");
  assert.equal(env.manager.liveViews(), 5);
  // A third person's view gives up a person's, not an agent's.
  env.manager.openUrl("u3", "https://u3.example/");
  assert.equal(env.manager.agentViews(), 3);
  assert.equal(
    ["u1", "u2", "u3"].filter((chat) => env.manager.state(chat).page === "page").length,
    2,
  );
  for (const chat of ["a", "b", "c"]) assert.equal(env.manager.state(chat, "agent").page, "page");
});

test("a tab with a call in flight is not given up even when it is the only one that could be", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  env.working.add("b");
  env.working.add("c");
  let release;
  driverFor(env, 0).hold = new Promise((resolve) => (release = resolve));
  const inFlight = env.open("a", "https://a.example/2");
  await flush();
  let failure = null;
  const fourth = env.open("d", "https://d.example/").catch((error) => (failure = error));
  await flush();
  t.mock.timers.tick(6_000);
  await fourth;
  assert.match(failure.message, /3 browser tabs are in use/);
  assert.equal(env.manager.state("a", "agent").page, "page");
  release();
  await inFlight;
});

test("an agent tab given up comes back on the next open, with a fresh view", async () => {
  const env = agentSetup();
  await threeTabs(env);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "empty");
  await env.open("a", "https://a.example/again");
  assert.equal(env.manager.state("a", "agent").page, "page");
  assert.equal(env.manager.state("a", "agent").url, "https://a.example/again");
  assert.equal(env.manager.agentViews(), 3);
});

/* ---------- The port ---------- */

test("the port brings a tab to a committed blank page once, and again after the tab is gone", async () => {
  const env = agentSetup();
  const { manager, views } = env;
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  assert.deepEqual(views[0].webContents.loads, ["about:blank", PAGE]);
  await port.ready();
  assert.equal(views[0].webContents.loads.length, 2, "an up tab is not loaded again");
  manager.close("chat", "agent");
  assert.throws(() => port.debugger(), { message: CLOSED_BY_USER });
});

test("a call on a tab that is closed or given up says so: the navigation and the debugger", async () => {
  const env = agentSetup();
  await threeTabs(env);
  await env.open("d", "https://d.example/");
  const evicted = driverFor(env, 0).port;
  assert.deepEqual(await evicted.navigate("https://a.example/x"), {
    ok: false,
    reason: "tab closed; open again",
  });
  assert.deepEqual(await evicted.back(), { ok: false, reason: "tab closed; open again" });
  assert.throws(() => evicted.debugger(), /tab closed; open again/);
  env.manager.close("b", "agent");
  const closed = driverFor(env, 1).port;
  assert.deepEqual(await closed.navigate("https://b.example/x"), {
    ok: false,
    reason: CLOSED_BY_USER,
  });
  assert.deepEqual(driverFor(env, 1).gone, ["closed-by-user"]);
});

test("navigation: it resolves when the page loaded; a failure is in the tab's failure, not an error", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  const contents = env.views[0].webContents;
  assert.deepEqual(await port.navigate("https://example.org/ok"), { ok: true });
  assert.equal(port.failure(), null);
  contents.loadBehavior = () => {
    const error = Object.assign(new Error("ERR_CONNECTION_REFUSED (-102) loading"), {
      errno: -102,
    });
    contents.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      "https://down.example/",
      true,
    );
    return Promise.reject(error);
  };
  assert.deepEqual(await port.navigate("https://down.example/"), { ok: true });
  assert.deepEqual(port.failure(), { kind: "failed", url: "https://down.example/" });
  contents.loadBehavior = () => {
    contents.emit(
      "did-fail-load",
      {},
      -106,
      "ERR_INTERNET_DISCONNECTED",
      "https://off.example/",
      true,
    );
    return Promise.reject(Object.assign(new Error("offline"), { errno: -106 }));
  };
  await port.navigate("https://off.example/");
  assert.equal(port.failure().kind, "offline");
  contents.loadBehavior = () => {
    contents.emit(
      "did-fail-load",
      {},
      -202,
      "ERR_CERT_AUTHORITY_INVALID",
      "https://bad.example/",
      true,
    );
    return Promise.reject(Object.assign(new Error("cert"), { errno: -202 }));
  };
  await port.navigate("https://bad.example/");
  assert.equal(port.failure().kind, "certificate");
  // A load that failed with nothing in the tab to say why is reported.
  contents.loadBehavior = () => Promise.reject(Object.assign(new Error("odd"), { errno: -2 }));
  assert.deepEqual(await port.navigate("https://odd.example/"), {
    ok: false,
    reason: "the page could not be loaded",
  });
});

test("navigation refuses what the manager refuses, with a reason the driver can show", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  const refused = await port.navigate("https://u:p@example.org/");
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /user name or password/);
  assert.equal((await port.navigate("file:///etc/passwd")).ok, false);
  assert.equal(env.views[0].webContents.loads.at(-1), PAGE, "nothing was loaded");
  // A redirect the manager stopped: the load is aborted, and the reason says why.
  const contents = env.views[0].webContents;
  contents.loadBehavior = () => {
    contents.navigate("will-redirect", "file:///etc/passwd", true);
    return Promise.reject(
      Object.assign(new Error("ERR_ABORTED (-3)"), { errno: -3, code: "ERR_ABORTED" }),
    );
  };
  const redirected = await port.navigate("https://example.org/redirects");
  assert.equal(redirected.ok, false);
  assert.match(redirected.reason, /not allowed/);
});

test("a load reported as aborted after the page was left (beforeunload accepted) is a navigation, not a failure", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  const contents = env.views[0].webContents;
  // What Electron does: loadURL rejects ERR_ABORTED while the page is still loading, and the navigation commits a moment later.
  contents.loadBehavior = (url) => {
    contents.loading = true;
    setTimeout(() => {
      contents.commit(url, "Next");
      contents.loading = false;
      contents.emit("did-stop-loading");
    }, 5);
    return Promise.reject(
      Object.assign(new Error("ERR_ABORTED (-3)"), { errno: -3, code: "ERR_ABORTED" }),
    );
  };
  assert.deepEqual(await port.navigate("https://example.org/next"), { ok: true });
  assert.equal(port.url(), "https://example.org/next");
  assert.equal(port.failure(), null);
  // The page did not let go: nothing committed, loading ended.
  contents.loadBehavior = () => {
    contents.loading = true;
    setTimeout(() => {
      contents.loading = false;
      contents.emit("did-stop-loading");
    }, 5);
    return Promise.reject(Object.assign(new Error("ERR_ABORTED (-3)"), { errno: -3 }));
  };
  const stayed = await port.navigate("https://example.org/blocked");
  assert.equal(stayed.ok, false);
  assert.match(stayed.reason, /did not let go/);
  // Aborted and not loading at once, nothing committed: no wait for a stop that will not come.
  contents.loadBehavior = () =>
    Promise.reject(Object.assign(new Error("ERR_ABORTED (-3)"), { errno: -3 }));
  assert.equal((await port.navigate("https://example.org/replaced")).ok, false);
});

test("a navigation in flight when the tab goes returns at once", { timeout: 5_000 }, async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  env.views[0].webContents.loadBehavior = () => new Promise(() => {});
  const pending = port.navigate("https://slow.example/");
  await flush();
  env.manager.releaseChats(["chat"]);
  assert.deepEqual(await pending, { ok: false, reason: "tab closed; open again" });
  // And a wait for the page to stop loading, after an abort.
  const again = agentSetup();
  await again.open("chat", PAGE);
  const second = driverFor(again, 0).port;
  const contents = again.views[0].webContents;
  const stopListeners = contents.listenerCount("did-stop-loading");
  contents.loadBehavior = () => {
    contents.loading = true;
    return Promise.reject(Object.assign(new Error("ERR_ABORTED"), { errno: -3 }));
  };
  const waiting = second.navigate("https://slow.example/");
  await flush();
  again.manager.close("chat", "agent");
  assert.deepEqual(await waiting, { ok: false, reason: CLOSED_BY_USER });
  assert.equal(
    contents.listenerCount("did-stop-loading"),
    stopListeners,
    "the wait took its listener off",
  );
});

test(
  "back: not to the blank page a tab starts on; to the page before, when it has loaded",
  { timeout: 5_000 },
  async () => {
    const env = agentSetup();
    await env.open("chat", "https://one.example/");
    const port = driverFor(env, 0).port;
    const contents = env.views[0].webContents;
    assert.deepEqual(await port.back(), { ok: false, reason: "there is no earlier page" });
    await env.open("chat", "https://two.example/");
    contents.navigationHistory.goBack = () => {
      contents.index--;
      contents.url = contents.history[contents.index];
      contents.loading = true;
      contents.emit("did-start-loading");
      setTimeout(() => {
        contents.loading = false;
        contents.emit("did-stop-loading");
      }, 5);
    };
    assert.deepEqual(await port.back(), { ok: true });
    assert.equal(port.url(), "https://one.example/");
    assert.equal(
      contents.listenerCount("did-stop-loading") <= 1,
      true,
      "its listeners are taken off again",
    );
    assert.deepEqual(await port.back(), { ok: false, reason: "there is no earlier page" });
  },
);

test("the debugger goes to an agent's view only, and an empty session id is not passed on", async () => {
  const env = agentSetup();
  env.manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const [mine, agents] = env.views;
  const port = driverFor(env, 0).port;
  const debuggerLike = port.debugger();
  debuggerLike.attach("1.3");
  await debuggerLike.sendCommand("Page.enable");
  await debuggerLike.sendCommand("Page.enable", { a: 1 }, "");
  await debuggerLike.sendCommand("Page.enable", { a: 1 }, undefined);
  await debuggerLike.sendCommand("Page.enable", { a: 1 }, "child-1");
  assert.deepEqual(agents.webContents.debugger.commands, [
    ["Page.enable", undefined],
    ["Page.enable", { a: 1 }],
    ["Page.enable", { a: 1 }],
    ["Page.enable", { a: 1 }, "child-1"],
  ]);
  assert.deepEqual(agents.webContents.debugger.calls, [["attach", "1.3"]]);
  assert.deepEqual(mine.webContents.debugger.calls, [], "the person's tab is never attached to");
  assert.deepEqual(mine.webContents.debugger.commands, []);
  assert.equal(debuggerLike.isAttached(), true);
  // After the view is gone it is not asked, and detaching does not throw.
  env.manager.close("chat", "agent");
  assert.equal(debuggerLike.isAttached(), false);
  assert.doesNotThrow(() => debuggerLike.detach());
  assert.doesNotThrow(() => debuggerLike.removeListener("message", () => {}));
});

test("what the manager does on an agent's behalf reaches the port as well as the pane", async () => {
  const env = agentSetup();
  const { manager, views, sessions, events } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const [mine, agents] = views;
  const driver = driverFor(env, 0);
  const session = sessions.get("persist:jai-browser");
  const noticeEvents = () => events.filter((event) => event.type === "notice");

  agents.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  session.handlers.request(agents.webContents, "geolocation", () => {});
  const item = new FakeItem("x.dmg");
  startDownload(session, item, agents.webContents);
  agents.webContents.navigate("will-navigate", "file:///etc/passwd", true);
  // The agent hears that the download began; the pane says nothing of a download until it has ended.
  assert.deepEqual(
    driver.notices.map((notice) => notice.kind),
    ["popup", "permission", "download", "blocked"],
  );
  assert.deepEqual(
    noticeEvents().map((event) => [event.owner, event.kind]),
    [
      ["agent", "popup"],
      ["agent", "permission"],
      ["agent", "blocked"],
    ],
    "and the pane hears the rest too",
  );
  assert.match(driver.notices[1].text, /geolocation/);
  // The end is said to both, in the words of each, and the driver can tell which beginning it ends.
  await finish(item);
  assert.deepEqual(noticeEvents().at(-1), {
    type: "notice",
    chatId: "chat",
    owner: "agent",
    kind: "saved",
    text: "Saved “x.dmg” to Downloads.",
    file: "/Users/test/Downloads/x.dmg",
  });
  assert.deepEqual(driver.notices.slice(2, 3).concat(driver.notices.slice(4)), [
    {
      kind: "download",
      text: 'a download of "x.dmg" started; the outcome of a later call says how it ended',
      download: { id: driver.notices[2].download.id, phase: "started" },
    },
    {
      kind: "saved",
      text: 'a download was saved to "/Users/test/Downloads/x.dmg"',
      download: { id: driver.notices[2].download.id, phase: "ended" },
    },
  ]);
  // A person's tab has no port: its notices go to the pane only.
  mine.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  const theirs = new FakeItem("mine.dmg");
  startDownload(session, theirs, mine.webContents);
  await finish(theirs);
  assert.equal(driver.notices.length, 5);
  assert.equal(noticeEvents().length, 6);
});

test("an agent is told in its own words that a download failed, and that one was cancelled", async () => {
  const env = agentSetup();
  const { manager, views, sessions } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const agents = views[1];
  const driver = driverFor(env, 0);
  const session = sessions.get("persist:jai-browser");
  const broken = new FakeItem("big.zip");
  startDownload(session, broken, agents.webContents);
  broken.end("interrupted");
  const stopped = new FakeItem("stopped.zip");
  startDownload(session, stopped, agents.webContents);
  stopped.end("cancelled");
  const resumable = new FakeItem("flaky.zip");
  startDownload(session, resumable, agents.webContents);
  resumable.update("interrupted");
  resumable.end("cancelled");
  assert.deepEqual(
    driver.notices.filter((n) => n.download?.phase === "ended").map((n) => [n.kind, n.text]),
    [
      ["download", 'a download failed: "big.zip" was not saved'],
      ["download", 'a download was cancelled: "stopped.zip" was not saved'],
      ["download", 'a download failed: "flaky.zip" was not saved'],
    ],
    "the cancel the manager made of a broken transfer is not told again",
  );
  // A download that could not be given a path never began: only how it ended is told.
  const refused = new FakeItem("nope.bin");
  refused.failToSave = true;
  startDownload(session, refused, agents.webContents);
  assert.deepEqual(
    driver.notices.slice(-1).map((n) => [n.text, n.download.phase]),
    [['a download failed: "nope.bin" was not saved', "ended"]],
  );
});

test("an agent hears a pop-up in its own words, the pane keeps the person's, and both say the same thing happened", async () => {
  const env = agentSetup();
  const { manager, views, events } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://www.agent.example/start");
  const [, agents] = views;
  const driver = driverFor(env, 0);
  const paneNotices = () => events.filter((event) => event.type === "notice").map((e) => e.text);
  const popup = (details) =>
    agents.webContents.openHandler({ disposition: "new-window", ...details });

  popup({ url: "https://pop.example/" });
  popup({ url: "https://user:pw@pop.example/" });
  popup({ url: "about:blank" });
  popup({ url: "https://pop.example/pay", postBody: { data: [] } });
  assert.deepEqual(
    driver.notices.map((notice) => notice.text),
    [
      "a pop-up replaced this page (from agent.example); earlier element numbers are gone",
      "a pop-up whose address has a user name or password was blocked (the page is unchanged)",
      "a page tried to open a window without a web address; it was blocked (the page is unchanged)",
      "a form tried to open its result in a new window with POST; that is not supported (the page is unchanged)",
    ],
  );
  assert.deepEqual(paneNotices(), [
    "A pop-up from agent.example opened in this tab.",
    "A pop-up with a user name or password in its address was blocked.",
    "A page tried to open a window. JAI Browser blocked it.",
    "A form tried to open its result in a new window. JAI Browser can’t do that, so the page was left as it is.",
  ]);
  // Only the first of the four loads anything, and only the pop-up whose address is a web address.
  await Promise.resolve();
  assert.deepEqual(agents.webContents.loads.slice(-1), ["https://pop.example/"]);
  assert.equal(agents.webContents.loads.filter((url) => url.includes("/pay")).length, 0);
  // A notice that is not about a pop-up reads the same to both.
  const session = env.sessions.get("persist:jai-browser");
  session.handlers.request(agents.webContents, "geolocation", () => {});
  assert.equal(driver.notices.at(-1).text, paneNotices().at(-1));
});

test("a file that could not be marked is told to the agent as a download that failed, with the path of nothing", async () => {
  const env = agentSetup();
  const { manager, views, sessions, files } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const driver = driverFor(env, 0);
  files.markBehavior = () => Promise.reject(new Error("xattr failed"));
  const item = new FakeItem("tool.pkg");
  startDownload(sessions.get("persist:jai-browser"), item, views[1].webContents);
  await finish(item);
  assert.deepEqual(files.removed, ["/Users/test/Downloads/tool.pkg"]);
  assert.deepEqual(
    driver.notices.map((n) => [n.kind, n.text, n.download.phase]),
    [
      [
        "download",
        'a download of "tool.pkg" started; the outcome of a later call says how it ended',
        "started",
      ],
      ["download", 'a download failed: "tool.pkg" was not saved', "ended"],
    ],
  );
});

test("after a stop the page is the person's: what they do with it is told to the pane and not to the agent, until the agent's next call", async () => {
  const env = agentSetup();
  const { manager, views, events } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const agents = views[1];
  const driver = driverFor(env, 0);
  const session = env.sessions.get("persist:jai-browser");
  const paneNotices = () => events.filter((event) => event.type === "notice").length;
  const popup = () =>
    agents.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  const download = (name) => {
    const item = new FakeItem(name);
    startDownload(session, item, agents.webContents);
    return item;
  };

  // While the agent works: both hear it.
  popup();
  assert.equal(driver.notices.length, 1);
  const before = paneNotices();
  // A download the agent began, and one that is still running when it is stopped.
  const agents1 = download("agents.bin");
  assert.equal(driver.notices.length, 2, "told it began");
  // Stopped: the page stays, and the person uses it. The pane hears what happens; the agent does not.
  manager.chatsStopped(["chat"], "stopped");
  popup();
  const persons = download("persons.bin");
  agents.webContents.openHandler({
    url: "https://pop.example/pay",
    disposition: "new-window",
    postBody: { data: [] },
  });
  assert.equal(driver.notices.length, 2, "the agent is told nothing of what the person did");
  await finish(persons);
  assert.equal(
    paneNotices(),
    before + 3,
    "the pane still hears them (a download when it has ended)",
  );
  assert.equal(driver.notices.length, 2, "nor of the person's file");
  // The agent's own download ends after the stop: it began as the agent's and it is told how it ended.
  await finish(agents1);
  assert.deepEqual(
    driver.notices.slice(2).map((n) => [n.kind, n.download.phase]),
    [["saved", "ended"]],
  );
  assert.equal(paneNotices(), before + 4);
  // A download the person began while the agent was stopped is theirs for good: the agent's next call, which ends the stop, does not make
  // it the agent's, and neither its beginning nor its end is told.
  const lingering = download("lingering.bin");
  await manager.agent("chat", signal()).read({});
  await finish(lingering);
  assert.equal(driver.notices.length, 3, "still only the agent's own");
  assert.equal(paneNotices(), before + 5, "though the pane says it was saved");
  // The agent's next call started: it is told again.
  popup();
  download("later.bin");
  assert.deepEqual(
    driver.notices.map((notice) => notice.kind),
    ["popup", "download", "saved", "popup", "download"],
  );
});

test("a download that ends after its tab was closed and made again is not told to the new tab or its agent", async () => {
  const env = agentSetup();
  const { manager, views, events, sessions } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", "https://agent.example/");
  const session = sessions.get("persist:jai-browser");
  const item = new FakeItem("old.bin");
  startDownload(session, item, views[1].webContents);
  assert.equal(driverFor(env, 0).notices.length, 1);
  manager.close("chat", "agent");
  await env.open("chat", "https://agent.example/second");
  const noticesBefore = events.filter((event) => event.type === "notice").length;
  assert.equal(env.drivers.length, 2, "the tab is made again, with a driver of its own");
  await assert.doesNotReject(finish(item));
  assert.equal(driverFor(env, 1).notices.length, 0, "the new agent has not begun a download");
  assert.equal(
    driverFor(env, 0).notices.length,
    1,
    "and the old one is gone, and told nothing more",
  );
  assert.equal(events.filter((event) => event.type === "notice").length, noticesBefore);
});

test("an agent's pop-up notice names the host the URL parser gives, cut and escaped: never a word of the page", async () => {
  const env = agentSetup();
  const { manager, views } = env;
  manager.openUrl("chat", PAGE);
  await env.open("chat", `https://${"a".repeat(80)}.example/start`);
  const agents = views[1];
  const driver = driverFor(env, 0);
  const popup = () =>
    agents.webContents.openHandler({ url: "https://pop.example/", disposition: "new-window" });
  popup();
  assert.match(
    driver.notices[0].text,
    /^a pop-up replaced this page \(from a{59}…\); earlier element numbers are gone$/,
  );
  assert.ok(driver.notices[0].text.length < 160, "what the driver keeps of a note holds all of it");
  // An address that is not one gives no host, and says "a page".
  agents.webContents.getURL = () => "not an address";
  popup();
  assert.match(driver.notices[1].text, /\(from a page\)/);
  // A host in brackets (IPv6) is what the parser gives; the escape leaves it alone, since it is not shaped like a ref.
  agents.webContents.getURL = () => "http://[::1]:8080/x";
  popup();
  assert.match(driver.notices[2].text, /\(from \[::1\]:8080\)/);
});

test("the port hears about each page the tab commits, in the same document or not", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const driver = driverFor(env, 0);
  const contents = env.views[0].webContents;
  driver.navigated.length = 0;
  contents.emit("did-navigate", {}, "https://example.org/two", 200);
  contents.emit("did-navigate-in-page", {}, "https://example.org/two#x", true);
  contents.emit("did-navigate-in-page", {}, "https://frame.example/", false);
  assert.deepEqual(driver.navigated, [
    { url: "https://example.org/two", inPage: false },
    { url: "https://example.org/two#x", inPage: true },
  ]);
});

test("the port's address, title and failure are the tab's", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const port = driverFor(env, 0).port;
  const contents = env.views[0].webContents;
  contents.commit("https://example.org/page", "A page");
  assert.equal(port.url(), "https://example.org/page");
  assert.equal(port.title(), "A page");
  contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://nope.example/", true);
  assert.deepEqual(port.failure(), { kind: "failed", url: "https://nope.example/" });
  const off = port.on("notice", () => {});
  off();
  assert.equal(typeof off, "function");
});

/* ---------- A page that died ---------- */

test("a page whose renderer crashed closes its dead view, tells the port, and the next open makes a fresh tab", async () => {
  const env = agentSetup();
  const { manager, views, events } = env;
  await env.open("chat", PAGE);
  const driver = driverFor(env, 0);
  views[0].webContents.url = "https://crashy.example/";
  views[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.deepEqual(driver.gone, ["crashed"]);
  assert.equal(env.removed.length, 1);
  assert.equal(views[0].webContents.closed, true);
  assert.deepEqual(
    driver.notices.map((notice) => notice.kind),
    ["crashed"],
  );
  assert.equal(manager.state("chat", "agent").page, "failed");
  assert.equal(manager.state("chat", "agent").url, "https://crashy.example/");
  assert.equal(events.filter((e) => e.type === "notice" && e.kind === "crashed").length, 1);
  // Not closed for good: the driver is not disposed, and the next call makes a fresh view.
  assert.equal(driver.disposed, false);
  // While the fresh tab starts, it shows its blank page, not the failure of the one before.
  let release;
  driver.hold = new Promise((resolve) => (release = resolve));
  const reopening = env.open("chat", "https://fresh.example/");
  await flush();
  assert.equal(manager.state("chat", "agent").page, "page");
  assert.equal(driver.port.failure(), null);
  release();
  await reopening;
  assert.equal(views.length, 2);
  assert.equal(manager.state("chat", "agent").page, "page");
  assert.deepEqual(views[1].webContents.loads, ["about:blank", "https://fresh.example/"]);
  // A person's tab that crashes keeps its view and shows the failure, as it did.
  manager.openUrl("mine", PAGE);
  const mine = views.at(-1);
  mine.webContents.emit("render-process-gone", {});
  assert.equal(mine.webContents.closed, false);
  assert.equal(manager.state("mine").page, "failed");
});

test("a page the driver found stuck is closed the same way", async () => {
  const env = agentSetup();
  await env.open("chat", PAGE);
  const driver = driverFor(env, 0);
  driver.options.onStuck();
  assert.deepEqual(driver.gone, ["stuck"]);
  assert.equal(env.views[0].webContents.closed, true);
  assert.equal(env.manager.state("chat", "agent").page, "failed");
  // Reported again with the view already gone: nothing more happens.
  driver.options.onStuck();
  assert.deepEqual(driver.gone, ["stuck"]);
  await env.open("chat", "https://fresh.example/");
  assert.equal(env.views.length, 2);
  assert.equal(env.manager.agentViews(), 1);
  assert.equal(env.manager.state("chat", "agent").page, "page");
});

/* ---------- Lifecycle ---------- */

test("removed closes the agent tabs of those chats; stopped and scheduled close nothing", async () => {
  for (const reason of ["removed"]) {
    const env = agentSetup();
    env.manager.openUrl("a", PAGE);
    await env.open("a");
    await env.open("b");
    await env.open("c");
    env.manager.chatsStopped(["a", "b", "other"], reason);
    assert.equal(env.manager.state("a", "agent"), null, reason);
    assert.equal(env.manager.state("b", "agent"), null, reason);
    assert.equal(
      env.manager.state("c", "agent").page,
      "page",
      `${reason}: other chats keep theirs`,
    );
    assert.equal(
      env.manager.state("a").page,
      "page",
      `${reason}: a person's tab is not an agent's`,
    );
    assert.deepEqual(driverFor(env, 0).gone, ["released"], reason);
    assert.equal(driverFor(env, 0).disposed, true, reason);
    assert.equal(driverFor(env, 2).disposed, false, reason);
    assert.equal(env.manager.agentViews(), 1, reason);
  }
  for (const reason of ["stopped", "scheduled"]) {
    const env = agentSetup();
    await env.open("a");
    await env.open("b");
    env.manager.chatsStopped(["a", "b"], reason);
    assert.equal(env.manager.state("a", "agent").page, "page", reason);
    assert.equal(env.manager.state("b", "agent").page, "page", reason);
    assert.deepEqual(driverFor(env, 0).gone, [], reason);
    assert.equal(env.manager.agentViews(), 2, reason);
  }
});

test(
  "a call in flight when its chat is released is rejected at once, with the real driver attached to a page that does not answer",
  { timeout: 5_000 },
  async () => {
    const asked = [];
    const { manager, views } = setup({
      // The page's debugger never answers: the call is stuck in attaching.
      viewHook: (view) => {
        view.webContents.debugger.sendCommand = (...args) => {
          asked.push(args[0]);
          return new Promise(() => {});
        };
      },
    });
    const started = Date.now();
    const pending = manager.agent("chat", signal()).open({ url: PAGE });
    pending.catch(() => {});
    for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(asked, ["Page.enable"], "the driver is attached and waiting for the page");
    manager.releaseChats(["chat"]);
    await assert.rejects(pending, /tab closed; open again/);
    assert.ok(Date.now() - started < 3_000, "it did not wait out a command timeout");
    assert.equal(manager.state("chat", "agent"), null);
    assert.equal(
      views[0].webContents.debugger.isAttached(),
      false,
      "and the debugger was detached",
    );
  },
);

test("the same for a crash, and for dispose", { timeout: 5_000 }, async () => {
  for (const end of [
    (env) => env.views[0].webContents.emit("render-process-gone", {}),
    (env) => env.manager.dispose(),
  ]) {
    const asked = [];
    const env = setup({
      viewHook: (view) => {
        view.webContents.debugger.sendCommand = (...args) => {
          asked.push(args[0]);
          return new Promise(() => {});
        };
      },
    });
    const pending = env.manager.agent("chat", signal()).open({ url: PAGE });
    pending.catch(() => {});
    for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    end(env);
    await assert.rejects(pending, /tab closed; open again/);
  }
});

test("releasing, or closing, an agent's tab emits its gone to the port and the pane's empty state", async () => {
  const env = agentSetup();
  await env.open("chat");
  const before = env.events.length;
  env.manager.releaseChats(["chat"]);
  assert.deepEqual(driverFor(env, 0).gone, ["released"]);
  const state = env.events.slice(before).find((event) => event.type === "state");
  assert.equal(state.tab.owner, "agent");
  assert.equal(state.tab.page, "empty");
  assert.equal(env.manager.agentViews(), 0);
  // A chat with no tab, or released twice: nothing.
  env.manager.releaseChats(["chat", "nobody"]);
  assert.deepEqual(driverFor(env, 0).gone, ["released"]);
});

test("an idle agent tab closes five minutes after its last call, unless its chat is working", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  const driver = driverFor(env, 0);
  t.mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal(env.manager.state("chat", "agent").page, "page", "not before five minutes");
  // Another call starts the five minutes again.
  await env.open("chat", "https://example.org/");
  t.mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal(env.manager.state("chat", "agent").page, "page");
  env.working.add("chat");
  t.mock.timers.tick(2_000);
  assert.equal(env.manager.state("chat", "agent").page, "page", "a working chat's tab stays");
  t.mock.timers.tick(5 * 60_000);
  assert.equal(env.manager.state("chat", "agent").page, "page", "and is looked at again later");
  env.working.delete("chat");
  t.mock.timers.tick(5 * 60_000);
  assert.equal(env.manager.state("chat", "agent"), null);
  assert.deepEqual(driver.gone, ["closed"]);
  assert.equal(driver.disposed, true);
  assert.equal(env.removed.length, 1);
});

test("a chat's later turn that does not browse does not keep its tab open: the tab closes five minutes after its last call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  env.working.add("chat");
  await env.open("chat");
  // The turn that browsed ends; the next turn works for a long time and never calls the tool.
  env.working.delete("chat");
  env.manager.refreshAgents();
  env.working.add("chat");
  t.mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal(env.manager.state("chat", "agent").page, "page", "not before five minutes");
  t.mock.timers.tick(2_000);
  assert.equal(env.manager.state("chat", "agent"), null);
  assert.deepEqual(driverFor(env, 0).gone, ["closed"]);
});

test("a tab whose chat works a turn that never used it gives way to another; one that did use it does not", async () => {
  const env = agentSetup({ agentWaitMs: 300 });
  await threeTabs(env);
  // Every chat's turn that opened its tab has ended, and the next turn of each is working without the tool.
  env.manager.refreshAgents();
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "empty", "the oldest tab gave way at once");
  assert.equal(env.manager.state("d", "agent").page, "page");
  // `b` and `c` now call the tool in their turns, and so does `d`: all three are held, and the next tab has to wait and then fails.
  env.working.add("d");
  await env.open("b", "https://b.example/2");
  await env.open("c", "https://c.example/2");
  await assert.rejects(env.open("e", "https://e.example/"), /3 browser tabs are in use/);
  assert.equal(env.manager.agentViews(), 3);
});

test("a tab with a call in flight is not idle however long the call takes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  let release;
  driverFor(env, 0).hold = new Promise((resolve) => (release = resolve));
  const call = env.open("chat", "https://slow.example/");
  await flush();
  t.mock.timers.tick(30 * 60_000);
  assert.equal(env.manager.state("chat", "agent").page, "page");
  release();
  await call;
  t.mock.timers.tick(4 * 60_000);
  assert.equal(
    env.manager.state("chat", "agent").page,
    "page",
    "five minutes after the call ended",
  );
  t.mock.timers.tick(61_000);
  assert.equal(env.manager.state("chat", "agent"), null);
});

/** The fake clock on in steps of a minute, so a timer that sets itself again is set again at each of its own times. */
const minutes = (t, count) => {
  for (let i = 0; i < count; i++) t.mock.timers.tick(60_000);
};
/** The pane shows this chat's agent tab (or none: another chat's, so the tab is not on show). */
const showing = (env, chatId) =>
  env.manager.setViewport({ chatId, owner: "agent", rect: PANE, visible: true, still: false });

test("a tab the person used is never closed for being idle: a key, a click, an address or Reload each keep it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const used = {
    "a key": (env) =>
      env.views[0].webContents.emit(
        "before-input-event",
        { preventDefault() {} },
        { type: "keyDown", key: "a" },
      ),
    "a click": (env) =>
      env.views[0].webContents.emit(
        "before-mouse-event",
        { preventDefault() {} },
        { type: "mouseDown" },
      ),
    "an address typed": (env) => env.manager.go("chat", "https://example.org/", "agent"),
    Reload: (env) => env.manager.reload("chat", "agent"),
  };
  for (const [how, act] of Object.entries(used)) {
    const env = agentSetup();
    await env.open("chat");
    t.mock.timers.tick(4 * 60_000);
    act(env);
    // Not closed after the five minutes an unused tab has, nor after an hour: the agent leaves it at five minutes, its page goes at ten off
    // show (below), as any tab's, and the tab stays.
    minutes(t, 4);
    assert.equal(
      env.manager.state("chat", "agent").evicted,
      undefined,
      `${how}: its page is there`,
    );
    minutes(t, 60);
    assert.equal(env.manager.state("chat", "agent").evicted, true, `${how}: it is still a tab`);
    assert.deepEqual(
      driverFor(env, 0).gone,
      ["released"],
      `${how}: the agent left it, and it was not closed`,
    );
  }
});

test("a tab the person used gives its page up after ten minutes off show, as their own tab does, and keeps the tab", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const env = agentSetup();
  await env.open("chat");
  env.views[0].webContents.emit(
    "before-input-event",
    { preventDefault() {} },
    { type: "keyDown", key: "a" },
  );
  showing(env, "chat");
  minutes(t, 30);
  assert.equal(env.manager.state("chat", "agent").page, "page", "on show: its page stays");
  showing(env, "other");
  minutes(t, 9);
  assert.equal(env.manager.state("chat", "agent").page, "page", "not before ten minutes");
  minutes(t, 2);
  const given = env.manager.state("chat", "agent");
  assert.deepEqual(
    [given.page, given.evicted, given.url],
    ["empty", true, PAGE],
    "the page went, the address stayed",
  );
  assert.deepEqual(driverFor(env, 0).gone, ["released"], "the agent had left it");
  minutes(t, 120);
  assert.notEqual(env.manager.state("chat", "agent"), null, "and the tab stays");
  // What is working is not given up: the page waits until its chat has stopped.
  const busy = agentSetup();
  await busy.open("chat");
  busy.views[0].webContents.emit(
    "before-input-event",
    { preventDefault() {} },
    { type: "keyDown", key: "a" },
  );
  busy.working.add("chat");
  minutes(t, 30);
  assert.equal(busy.manager.state("chat", "agent").page, "page", "a working chat's page stays");
  busy.working.delete("chat");
  minutes(t, 11);
  assert.equal(busy.manager.state("chat", "agent").evicted, true);
});

test("a used tab left on the Blocked page gives up the page it was on, and does not vanish", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const env = agentSetup();
  await env.open("chat");
  env.views[0].webContents.emit(
    "before-input-event",
    { preventDefault() {} },
    { type: "keyDown", key: "a" },
  );
  // They typed an address that is not a web page: the Blocked page is shown over the page the view is on.
  assert.equal(env.manager.go("chat", "file:///etc/passwd", "agent").ok, false);
  assert.equal(env.manager.state("chat", "agent").page, "blocked");
  minutes(t, 11);
  const given = env.manager.state("chat", "agent");
  assert.notEqual(given, null, "the tab is still there");
  assert.deepEqual([given.evicted, given.page, given.url], [true, "empty", PAGE]);
});

test("an address typed in a tab with no page at a full cap is use, though nothing opens: the tab is never closed for being idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").evicted, true);
  // Every place is held by a chat that works: there is no room to load it.
  for (const chat of ["b", "c", "d"]) env.working.add(chat);
  assert.deepEqual(env.manager.go("a", "https://a.example/next", "agent"), {
    ok: false,
    reason: "busy",
  });
  minutes(t, 60);
  assert.notEqual(env.manager.state("a", "agent"), null, "it stays");
});

test("Reload in a tab with no page at a full cap says it is refused, and is use", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").evicted, true);
  for (const chat of ["b", "c", "d"]) env.working.add(chat);
  assert.equal(env.manager.reload("a", "agent"), "busy");
  minutes(t, 60);
  assert.notEqual(env.manager.state("a", "agent"), null, "it stays");
  // With room, it loads and says nothing.
  for (const chat of ["b", "c", "d"]) env.working.delete(chat);
  assert.equal(env.manager.reload("a", "agent"), undefined);
});

test("a tab says when it was opened: a number that rises with each tab made, stays through its pages, and is new for a tab made again", async () => {
  const env = agentSetup();
  env.manager.openUrl("chat", PAGE);
  await env.open("a", "https://a.example/");
  await env.open("b", "https://b.example/");
  const stamp = (chat, owner) => env.manager.state(chat, owner).opened;
  const mine = stamp("chat", "user");
  const [a, b] = [stamp("a", "agent"), stamp("b", "agent")];
  assert.ok(Number.isInteger(mine) && mine < a && a < b, `${mine} < ${a} < ${b}`);
  // A new page, and what the events say, do not change it.
  await env.open("a", "https://a.example/2");
  env.manager.go("chat", "https://example.org/");
  assert.deepEqual([stamp("chat", "user"), stamp("a", "agent")], [mine, a]);
  assert.equal(
    env.events
      .filter((event) => event.type === "state")
      .every((event) => Number.isInteger(event.tab.opened)),
    true,
    "every state event carries it",
  );
  // A tab closed and made again is the newest.
  env.manager.close("a", "agent");
  await env.open("a", "https://a.example/3");
  assert.ok(stamp("a", "agent") > b);
});

test("the tab on show never gives its page up for another: the oldest tab that is not on show does, and when there is none the call waits and fails", async () => {
  const env = agentSetup({ agentWaitMs: 300 });
  await threeTabs(env);
  // `a` is the oldest, and on show.
  showing(env, "a");
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "page", "the tab on show kept its page");
  assert.equal(env.manager.state("b", "agent").evicted, true, "the next oldest gave its page up");
  // Every other tab works, so nothing may go: the call waits and fails as it always did.
  env.working.add("c");
  env.working.add("d");
  await assert.rejects(env.open("e", "https://e.example/"), /3 browser tabs are in use/);
  assert.equal(env.manager.state("a", "agent").page, "page");
  assert.equal(env.manager.agentViews(), 3);
});

test("a mouse move or a wheel turn is not use: the tab still closes five minutes after the agent's last call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  const contents = env.views[0].webContents;
  contents.emit("before-mouse-event", { preventDefault() {} }, { type: "mouseMove" });
  contents.emit("before-mouse-event", { preventDefault() {} }, { type: "mouseWheel" });
  t.mock.timers.tick(5 * 60_000 + 1_000);
  assert.equal(env.manager.state("chat", "agent"), null);
});

test("a tab on show is not closed for being idle, and closes five minutes after it leaves the pane", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  showing(env, "chat");
  minutes(t, 60);
  assert.equal(env.manager.state("chat", "agent").page, "page", "an hour on show");
  // Another tab is shown: the five minutes begin when this one left, not at some earlier moment.
  showing(env, "other");
  t.mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal(env.manager.state("chat", "agent").page, "page", "not before five minutes");
  t.mock.timers.tick(2_000);
  assert.equal(env.manager.state("chat", "agent"), null);
  assert.deepEqual(driverFor(env, 0).gone, ["closed"]);
});

test("a tab whose view was given up is held to the same rules: idle from when it left the pane, and never closed once the person used it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // `a` is given up for `d`: it is a tab with an address and no view.
  const evicted = async () => {
    const env = agentSetup();
    await threeTabs(env);
    await env.open("d", "https://d.example/");
    assert.equal(env.manager.state("a", "agent").evicted, true);
    return env;
  };
  // On show with no view: not closed for being idle; five minutes after it leaves the pane, it is.
  const env = await evicted();
  minutes(t, 4);
  showing(env, "a");
  minutes(t, 60);
  assert.equal(env.manager.state("a", "agent").evicted, true, "an hour on show");
  showing(env, "other");
  t.mock.timers.tick(4 * 60_000 + 59_000);
  assert.notEqual(env.manager.state("a", "agent"), null, "not before five minutes");
  t.mock.timers.tick(2_000);
  assert.equal(env.manager.state("a", "agent"), null);
  // The person's address or Reload in it counts as use, with no view to tell.
  for (const [how, act] of [
    ["an address typed", (e) => e.manager.go("a", "https://a.example/next", "agent")],
    ["Reload", (e) => e.manager.reload("a", "agent")],
  ]) {
    const used = await evicted();
    act(used);
    minutes(t, 60);
    assert.notEqual(used.manager.state("a", "agent"), null, `${how}: it stays`);
  }
});

test("a stopped agent's tab stays while it is on show; one that is not on show, and that the person has not used, still closes five minutes after the agent's last call", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("shown");
  await env.open("away");
  env.manager.chatsStopped(["shown", "away"], "stopped");
  showing(env, "shown");
  minutes(t, 60);
  assert.equal(env.manager.state("shown", "agent").page, "page", "on show: it stays");
  assert.equal(env.manager.state("away", "agent"), null, "not on show and unused: it closed");
});

test("a pane that is closed leaves the tab not on show: it closes five minutes later unless the person used it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  showing(env, "chat");
  env.manager.setViewport({
    chatId: null,
    owner: "user",
    rect: null,
    visible: false,
    still: false,
  });
  t.mock.timers.tick(5 * 60_000 + 1_000);
  assert.equal(env.manager.state("chat", "agent"), null);
});

test("an agent tab that was given up is forgotten once it has been idle too", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  await env.open("d", "https://d.example/");
  assert.equal(env.manager.state("a", "agent").page, "empty");
  t.mock.timers.tick(6 * 60_000);
  assert.equal(env.manager.state("a", "agent"), null);
});

test("the root chat is found once, when the tab is made, and stays on its state", async () => {
  const asked = [];
  const env = agentSetup({
    rootChatId: (chatId) => {
      asked.push(chatId);
      return `root-of-${chatId}`;
    },
  });
  await env.open("agent-1");
  await env.open("agent-1", "https://example.org/");
  assert.deepEqual(asked, ["agent-1"]);
  assert.equal(env.manager.state("agent-1", "agent").rootChatId, "root-of-agent-1");
  assert.equal(
    env.events.filter((event) => event.type === "state").at(-1).tab.rootChatId,
    "root-of-agent-1",
  );
  // A person's tab has none.
  env.manager.openUrl("agent-1", PAGE);
  assert.equal("rootChatId" in env.manager.state("agent-1"), false);
});

test("a root chat that cannot be found makes no tab, and the call says why", async () => {
  const env = agentSetup({
    rootChatId: () => {
      throw new Error("Chat not found");
    },
  });
  await assert.rejects(env.open("ghost"), /Chat not found/);
  assert.equal(env.manager.state("ghost", "agent"), null);
  assert.equal(env.views.length, 0);
});

/* ---------- The person closes an agent's tab ---------- */

/** A manager whose real driver is attached to a page that never answers: a call that is in flight stays so. */
function stuckCall() {
  const asked = [];
  const env = setup({
    viewHook: (view) => {
      view.webContents.debugger.sendCommand = (...args) => {
        asked.push(args[0]);
        return new Promise(() => {});
      };
    },
  });
  return { ...env, asked };
}
const attached = async (asked) => {
  for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(asked, ["Page.enable"], "the driver is attached and waiting for the page");
};

test(
  "a call in flight, and one queued behind it, end with the sentence for the person's close, and only then is the agent told",
  { timeout: 5_000 },
  async () => {
    const { manager, asked, views } = stuckCall();
    const running = manager.agent("chat", signal()).open({ url: PAGE });
    const queued = manager.agent("chat", signal()).read({});
    running.catch(() => {});
    queued.catch(() => {});
    await attached(asked);
    manager.close("chat", "agent");
    await assert.rejects(running, { message: CLOSED_BY_USER });
    await assert.rejects(queued, { message: CLOSED_BY_USER });
    assert.equal(views[0].webContents.debugger.isAttached(), false, "the debugger let go");
    // The calls carried it: the next call is not told again, and says what a chat with no page says.
    assert.deepEqual(await manager.agent("chat", signal()).read({}), NO_TAB);
  },
);

test("with no call running, the next call that is not open fails once with the sentence and makes no tab; open makes a fresh one", async () => {
  const env = agentSetup();
  await env.open("chat");
  const before = env.views.length;
  env.manager.close("chat", "agent");
  const told = await env.manager.agent("chat", signal()).click({ n: 1 });
  assert.deepEqual(told, { outcome: CLOSED_BY_USER, isError: true });
  assert.equal(env.manager.state("chat", "agent"), null, "told, and no tab was made for it");
  assert.equal(env.views.length, before);
  // Once: the next call is the agent's own (the fake driver answers it).
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), NO_TAB);
});

test("an agent that starts over with open gets a fresh tab, and its result carries the sentence as one more line: told exactly once", async () => {
  const env = agentSetup();
  await env.open("chat");
  env.manager.close("chat", "agent");
  assert.deepEqual(await env.open("chat", "https://example.org/"), {
    outcome: `opened · ${CLOSED_BY_USER}`,
    isError: false,
  });
  assert.equal(env.manager.state("chat", "agent").page, "page");
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), { outcome: "read" });
  // A close that nobody asked about again later is told again, once.
  env.manager.close("chat", "agent");
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
});

test("an open that fails still carries the sentence; one that throws leaves it owed to the next call", async () => {
  const env = agentSetup({
    agentWaitMs: 100,
    viewHook: (view) => {
      view.webContents.loadBehavior = (url) =>
        url.startsWith("https://bad.") ? Promise.reject(new Error("boom")) : Promise.resolve();
    },
  });
  // A page that does not load: the result is a failure, and it is told in it.
  await env.open("chat");
  env.manager.close("chat", "agent");
  const failed = await env.open("chat", "https://bad.example/");
  assert.equal(failed.isError, true);
  assert.equal(failed.outcome, `failed: the page could not be loaded · ${CLOSED_BY_USER}`);
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), { outcome: "read" });
  // No place to open in: the call throws, the agent was told nothing, and its next call is.
  await threeTabs(env);
  env.manager.close("a", "agent");
  await env.open("d", "https://d.example/");
  for (const chat of ["b", "c", "d"]) env.working.add(chat);
  await assert.rejects(env.open("a", "https://a.example/again"), /3 browser tabs are in use/);
  assert.deepEqual(await env.manager.agent("a", signal()).read({}), {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
});

test("a call that was stopped before it began does not use the sentence up", async () => {
  const env = agentSetup();
  await env.open("chat");
  env.manager.close("chat", "agent");
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(env.manager.agent("chat", stopped.signal).read({}));
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
});

test("a call waiting for a place when the person closes its tab ends with the sentence, and the place is not taken", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await threeTabs(env);
  for (const chat of ["a", "b", "c"]) env.working.add(chat);
  const waiting = env.open("d", "https://d.example/");
  waiting.catch(() => {});
  await flush();
  env.manager.close("d", "agent");
  await assert.rejects(waiting, { message: CLOSED_BY_USER });
  env.working.clear();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(env.views.length, 3, "no view was made for it afterwards");
  assert.equal(env.manager.state("d", "agent"), null);
});

test("the person's close does not outlive its chat: a released chat's next call is nobody's to tell", async () => {
  const env = agentSetup();
  await env.open("chat");
  env.manager.close("chat", "agent");
  env.manager.releaseChats(["chat"]);
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), NO_TAB);
  // Closing a tab that is not there tells nobody anything.
  env.manager.close("nobody", "agent");
  assert.deepEqual(await env.manager.agent("nobody", signal()).read({}), NO_TAB);
});

test("a call that ends after the person closed the tab does not bring the tab back into the pane", async () => {
  const env = agentSetup();
  await env.open("chat");
  let release;
  driverFor(env, 0).hold = new Promise((resolve) => (release = resolve));
  const running = env.manager.agent("chat", signal()).read({});
  await flush();
  env.manager.close("chat", "agent");
  release();
  await running;
  await flush();
  const states = env.events.filter(
    (event) => event.type === "state" && event.tab.owner === "agent" && event.tab.chatId === "chat",
  );
  assert.equal(
    states.at(-1).tab.page,
    "empty",
    "the last thing said of the tab is that it is gone",
  );
  assert.equal(states.at(-1).tab.url, "");
  assert.equal(env.manager.state("chat", "agent"), null);
});

test("an idle close keeps its own words: the port says the plain ones and no sentence is owed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  await env.open("chat");
  const port = driverFor(env, 0).port;
  t.mock.timers.tick(5 * 60_000 + 1_000);
  assert.equal(env.manager.state("chat", "agent"), null);
  assert.deepEqual(driverFor(env, 0).gone, ["closed"]);
  assert.throws(() => port.debugger(), { message: "tab closed; open again" });
  assert.deepEqual(await port.navigate(PAGE), { ok: false, reason: "tab closed; open again" });
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), NO_TAB);
});

/* ---------- The note for the engine: the person's close, told to the model without a call ---------- */

test("the person's close with no call running is a note owed to the engine, offered until the engine says it told it; then the agent's next call is its own", async () => {
  const env = agentSetup();
  await env.open("chat");
  assert.deepEqual(env.manager.hostNotes("chat"), [], "nothing was closed");
  env.manager.close("chat", "agent");
  const [note, ...others] = env.manager.hostNotes("chat");
  assert.equal(
    CLOSED_NOTE,
    "the user closed your browser tab. You can go on without it, answer, or ask why in your reply. Open a page again only if the task still needs one.",
  );
  assert.equal(note.text, CLOSED_NOTE);
  assert.deepEqual(others, []);
  // Offering is not telling: asked again it is offered again, and a call that comes first is still told by its own result.
  assert.equal(env.manager.hostNotes("chat").length, 1);
  note.told();
  assert.deepEqual(env.manager.hostNotes("chat"), []);
  // It was told once, by the note: the call that follows is not told again.
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), NO_TAB);
  assert.deepEqual(env.manager.hostNotes("chat"), []);
});

test("a call that told the agent first clears the note, whichever call it was", async () => {
  const env = agentSetup();
  await env.open("chat");
  env.manager.close("chat", "agent");
  const stale = env.manager.hostNotes("chat");
  assert.deepEqual(await env.manager.agent("chat", signal()).click({ n: 1 }), {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
  assert.deepEqual(
    env.manager.hostNotes("chat"),
    [],
    "the note is not offered after the call told",
  );
  // An offer taken before the call and told after it changes nothing: the agent was told once, by the call.
  stale[0].told();
  assert.deepEqual(await env.manager.agent("chat", signal()).read({}), NO_TAB);
  // An open that starts over carries the sentence in its result: that told it too.
  await env.open("chat");
  env.manager.close("chat", "agent");
  assert.deepEqual(await env.open("chat", "https://example.org/"), {
    outcome: `opened · ${CLOSED_BY_USER}`,
    isError: false,
  });
  assert.deepEqual(env.manager.hostNotes("chat"), []);
});

test("a close with a call in flight is told by that call, and the note is owed only when no call is left that could tell it", async () => {
  const env = agentSetup();
  await env.open("chat");
  let release;
  driverFor(env, 0).hold = new Promise((resolve) => (release = resolve));
  const running = env.manager.agent("chat", signal()).read({});
  await flush();
  env.manager.close("chat", "agent");
  assert.deepEqual(env.manager.hostNotes("chat"), [], "a call is in flight: not now");
  release();
  // This call ended with its own result, which did not tell the agent: now nothing is in flight and the agent is still untold.
  assert.deepEqual(await running, { outcome: "read" });
  assert.equal(env.manager.hostNotes("chat").length, 1);
});

test("a call that is told by its failure leaves no note behind", { timeout: 5_000 }, async () => {
  const { manager, asked } = stuckCall();
  const running = manager.agent("chat", signal()).open({ url: PAGE });
  running.catch(() => {});
  await attached(asked);
  manager.close("chat", "agent");
  assert.deepEqual(manager.hostNotes("chat"), []);
  await assert.rejects(running, { message: CLOSED_BY_USER });
  assert.deepEqual(manager.hostNotes("chat"), []);
});

test("nothing is owed for a tab that was not closed by the person, that is not there, or whose chat is gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  // Closing a tab that is not there tells nobody anything.
  env.manager.close("nobody", "agent");
  assert.deepEqual(env.manager.hostNotes("nobody"), []);
  // An idle close keeps its own words: no sentence, and no note.
  await env.open("idle");
  t.mock.timers.tick(5 * 60_000 + 1_000);
  assert.deepEqual(env.manager.hostNotes("idle"), []);
  // The person's own tab is not the agent's.
  env.manager.openUrl("mine", PAGE);
  env.manager.close("mine");
  assert.deepEqual(env.manager.hostNotes("mine"), []);
  // A removed chat's note goes with its tab state, and so does everyone's when the app quits.
  await env.open("gone");
  env.manager.close("gone", "agent");
  assert.equal(env.manager.hostNotes("gone").length, 1);
  env.manager.releaseChats(["gone"]);
  assert.deepEqual(env.manager.hostNotes("gone"), []);
  await env.open("quit");
  env.manager.close("quit", "agent");
  assert.equal(env.manager.hostNotes("quit").length, 1);
  env.manager.dispose();
  assert.deepEqual(env.manager.hostNotes("quit"), []);
});

test("a stop keeps the note, as it keeps the closed tab's mark: the agent is still untold, by the note or the next call; a removal drops it, an undoable delete does not", async () => {
  const env = agentSetup();
  await env.open("chat");
  env.manager.close("chat", "agent");
  env.manager.chatsStopped(["chat"], "scheduled");
  assert.equal(env.manager.hostNotes("chat").length, 1, "Undo brings the chat back as it was");
  env.manager.chatsStopped(["chat"], "stopped");
  assert.equal(env.manager.hostNotes("chat").length, 1, "a Stop does not tell the agent anything");
  // The agent's next call is told, once, and then nothing is owed.
  assert.deepEqual(await env.manager.agent("chat", signal()).click({ n: 1 }), {
    outcome: CLOSED_BY_USER,
    isError: true,
  });
  assert.deepEqual(env.manager.hostNotes("chat"), []);
  // Or the engine tells it first, and the next call is its own.
  await env.open("other");
  env.manager.close("other", "agent");
  env.manager.chatsStopped(["other"], "stopped");
  env.manager.hostNotes("other")[0].told();
  assert.deepEqual(await env.manager.agent("other", signal()).read({}), NO_TAB);
  // A removal takes the tab's state, the note with it.
  await env.open("gone");
  env.manager.close("gone", "agent");
  env.manager.chatsStopped(["gone"], "stopped");
  env.manager.chatsStopped(["gone"], "removed");
  assert.deepEqual(env.manager.hostNotes("gone"), []);
});

test("with two calls of one chat in flight the note is owed only when both are over", async () => {
  const env = agentSetup();
  await env.open("chat");
  let release;
  driverFor(env, 0).hold = new Promise((resolve) => (release = resolve));
  const first = new AbortController();
  const one = env.manager.agent("chat", first.signal).read({});
  const two = env.manager.agent("chat", signal()).read({});
  one.catch(() => {});
  await flush();
  env.manager.close("chat", "agent");
  assert.deepEqual(env.manager.hostNotes("chat"), []);
  first.abort();
  await assert.rejects(one);
  assert.deepEqual(env.manager.hostNotes("chat"), [], "the other call is still in flight");
  release();
  await two;
  assert.equal(env.manager.hostNotes("chat").length, 1, "neither told the agent: the note is owed");
});

/* ---------- Quitting ---------- */

test("after dispose every call rejects, nothing is made, and timers and tabs are gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const env = agentSetup();
  env.manager.openUrl("mine", PAGE);
  await env.open("a");
  await env.open("b");
  const events = env.events.length;
  env.manager.dispose();
  assert.equal(env.manager.liveViews(), 0);
  assert.deepEqual(driverFor(env, 0).gone, ["quit"]);
  assert.equal(driverFor(env, 0).disposed, true);
  assert.equal(
    env.views.every((view) => view.webContents.closed),
    true,
  );
  assert.equal(env.events.length, events, "quitting says nothing to a window that is closing");
  await assert.rejects(env.open("a"), /tab closed; open again/);
  await assert.rejects(env.manager.agent("c", signal()).read({}), /tab closed; open again/);
  assert.equal(env.views.length, 3, "no view was made");
  assert.deepEqual(env.manager.openUrl("mine", PAGE), { ok: false, reason: "closed" });
  assert.equal(env.manager.go("mine", "example.com").ok, false);
  // Releasing after dispose changes nothing: the engine reports a delete after the window is gone.
  env.manager.releaseChats(["a", "b"]);
  env.manager.chatsStopped(["a"], "removed");
  assert.deepEqual(driverFor(env, 0).gone, ["quit"]);
  env.manager.setViewport({ chatId: "mine", rect: PANE, visible: true, still: false });
  env.manager.dispose();
  t.mock.timers.tick(60 * 60_000);
  assert.equal(env.events.length, events);
});

test(
  "dispose rejects a call in flight, and one waiting for a place, at once",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const env = agentSetup();
    await threeTabs(env);
    for (const chat of ["a", "b", "c"]) env.working.add(chat);
    const waiting = env.open("d", "https://d.example/");
    await flush();
    env.manager.dispose();
    await assert.rejects(waiting, /tab closed; open again/);
  },
);

test(
  "a call that is waiting for a place when its chat is released fails; it does not make a view afterwards",
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const env = agentSetup();
    await threeTabs(env);
    for (const chat of ["a", "b", "c"]) env.working.add(chat);
    const waiting = env.open("d", "https://d.example/");
    await flush();
    env.manager.releaseChats(["d"]);
    await assert.rejects(waiting, /tab closed; open again/);
    env.working.clear();
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(env.views.length, 3);
    assert.equal(env.manager.state("d", "agent"), null);
  },
);

/* ---------- The main window's page ---------- */

test("a committed reload or a crash of the main window's page hides every view; a navigation that only starts does not", async () => {
  const env = agentSetup();
  env.manager.openUrl("chat", PAGE);
  await env.open("chat");
  const [mine, agents] = env.views;
  const page = new EventEmitter();
  const off = watchMainPage(page, () => env.manager.hideViews());
  const showMine = () => {
    env.manager.setViewport({ chatId: "chat", rect: PANE, visible: true, still: false });
    assert.equal(mine.visible, true);
  };
  // A navigation starts, and the app cancels it (main.ts does not let the window navigate): nothing has changed, and the pane is where it
  // was. The renderer sends the viewport again only when it changes, so hiding here would leave the pane blank for good.
  showMine();
  page.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: false,
    url: "https://x.example/",
  });
  page.emit("did-start-navigation", {}, "https://x.example/", false, true);
  assert.equal(mine.visible, true, "a navigation that has only started hides nothing");
  // A new page committed in the main frame (a reload): the pane it had is gone.
  page.emit("did-navigate", {}, "file:///app", 200, "OK");
  assert.equal(mine.visible, false);
  // A crash.
  showMine();
  page.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(mine.visible, false);
  // A change within the page, and a frame: nothing.
  showMine();
  page.emit("did-navigate-in-page", {}, "file:///app#x", true);
  page.emit("did-frame-navigate", {}, "https://frame.example/", 200, "OK", false);
  assert.equal(mine.visible, true);
  // An agent's view that was shown goes back to the holder, and is not hidden.
  env.manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: PANE,
    visible: true,
    still: false,
  });
  assert.equal(agents.where, "pane");
  page.emit("render-process-gone", {}, { reason: "killed" });
  assert.equal(agents.where, "holder");
  assert.deepEqual(
    agents.calls.filter(([kind]) => kind === "visible"),
    [],
  );
  assert.equal(env.manager.shown(), null);
  off();
  for (const event of ["did-navigate", "did-start-navigation", "render-process-gone"])
    assert.equal(page.listenerCount(event), 0, event);
});

/* ---------- The manager alone ---------- */

test("a manager with no agent tabs behaves as before: the agent options cost nothing", () => {
  const sessions = new EventEmitter();
  sessions.setPermissionRequestHandler = () => {};
  sessions.setPermissionCheckHandler = () => {};
  sessions.setDevicePermissionHandler = () => {};
  sessions.setDisplayMediaRequestHandler = () => {};
  const views = [];
  const manager = createBrowserManager({
    partition: "persist:jai-browser",
    getSession: () => sessions,
    createView: () => {
      const view = new FakeView();
      views.push(view);
      return view;
    },
    placeView: () => assert.fail("a view no agent has is never placed"),
    removeView: () => {},
    zoomFactor: () => 1,
    emit: () => {},
    background: () => "#ffffff",
  });
  const { tabId } = manager.openUrl("c", PAGE);
  manager.setViewport({ chatId: "c", tabId, rect: PANE, visible: true, still: false });
  manager.setViewport({ chatId: "c", tabId, rect: PANE, visible: false, still: false });
  assert.deepEqual(
    views[0].calls.filter(([kind]) => kind === "visible"),
    [
      ["visible", false],
      ["visible", true],
      ["visible", false],
    ],
  );
  manager.dispose();
});
