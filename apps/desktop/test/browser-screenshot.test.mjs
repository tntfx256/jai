import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserDriver } from "../src/browser-driver.ts";
import {
  PICTURE_PIECES,
  PICTURE_PIECE_HEIGHT,
  PICTURE_TIMEOUT_MS,
  createCdpSession,
} from "../src/browser-cdp.ts";
import { fakeClock } from "./fixtures/fake-clock.mjs";
import { fakeDebugger, loadCapture } from "./fixtures/fake-debugger.mjs";
import { fakePort } from "./fixtures/fake-browser-port.mjs";
import { agentSetup, signal } from "./fixtures/fake-drivers.mjs";

// The screenshot of an agent's tab over fakes: what is asked of the browser, what is said of it, and what fails. That the pictures are the
// page is for browser-screenshot-electron.test.mjs.
const URL_ = "http://127.0.0.1:8790/form.html";
const layout = ({ top = 0, height = 800, page = 2000, width = 1280 } = {}) => ({
  "Page.getLayoutMetrics": () => ({
    cssVisualViewport: { pageX: 0, pageY: top, clientWidth: width, clientHeight: height },
    cssContentSize: { x: 0, y: 0, width, height: page },
  }),
  "Runtime.evaluate": () => ({ result: { value: 2 } }),
  "Page.captureScreenshot": ({ clip }) => ({ data: `png@${clip.y}` }),
});
function setup({ plan = {}, handlers = layout(), ...port_ } = {}) {
  const clock = fakeClock();
  const port = fakePort({
    clock,
    handlers,
    ...port_,
    script: () => ({ loadMs: 100, title: "Form", capture: loadCapture("form"), ...plan }),
  });
  const driver = createBrowserDriver({ port, clock });
  const run = (promise) => clock.run(promise);
  const call = (at = signal()) => driver.forCall(at);
  const shots = () =>
    port.debuggerLike.commands
      .filter((c) => c.method === "Page.captureScreenshot")
      .map((c) => c.params);
  return { clock, port, driver, call, run, shots };
}

test("by default the part on screen is taken where the page is scrolled to, at one pixel for each CSS pixel, without laying the page out anew", async () => {
  const { call, run, shots } = setup({ handlers: layout({ top: 300 }) });
  await run(call().open({ url: URL_ }));
  const result = await run(call().screenshot({}));
  assert.equal(result.isError, undefined);
  assert.equal(result.outcome, "took a screenshot");
  assert.equal(result.url, URL_);
  assert.equal(result.title, "Form");
  assert.equal(result.status, "loaded · the page is 1280x2000 px");
  assert.equal(result.body, "picture 1: 300 to 1100 px from the top of the page");
  assert.deepEqual(result.pictures, ["png@300"]);
  assert.deepEqual(shots(), [
    { format: "png", clip: { x: 0, y: 300, width: 1280, height: 800, scale: 0.5 } },
  ]);
});

test("full takes the page from its top in pieces, the last as high as what is left", async () => {
  const { call, run, shots } = setup({ handlers: layout({ top: 900, page: 3500 }) });
  await run(call().open({ url: URL_ }));
  const result = await run(call().screenshot({ full: true }));
  assert.deepEqual(result.pictures, ["png@0", "png@1600", "png@3200"]);
  assert.deepEqual(
    shots().map((s) => [s.captureBeyondViewport, s.clip.y, s.clip.height]),
    [
      [true, 0, 1600],
      [true, 1600, 1600],
      [true, 3200, 300],
    ],
  );
  assert.match(result.body, /picture 3: 3200 to 3500 px from the top of the page$/);
});

test("full stops after six pieces and says how much is not shown", async () => {
  const { call, run } = setup({ handlers: layout({ page: 12000 }) });
  await run(call().open({ url: URL_ }));
  const result = await run(call().screenshot({ full: true }));
  assert.equal(result.pictures.length, PICTURE_PIECES);
  const left = 12000 - PICTURE_PIECES * PICTURE_PIECE_HEIGHT;
  assert.match(result.body, new RegExp(`goes on for ${left} px more that are not shown\\.$`));
});

test("a page shorter than its viewport is taken whole", async () => {
  const { call, run } = setup({ handlers: layout({ page: 200 }) });
  await run(call().open({ url: URL_ }));
  const result = await run(call().screenshot({ full: true }));
  assert.equal(result.body, "picture 1: 0 to 800 px from the top of the page");
});

test("before a page is open, on one that did not load, and on one that gives no picture in time, it fails and says why", async () => {
  const none = setup();
  const before = await none.run(none.call().screenshot({}));
  assert.equal(before.isError, true);
  assert.match(before.outcome, /no page is open yet/);

  const broken = setup({ plan: { failure: { kind: "offline", url: URL_ } } });
  await broken.run(broken.call().open({ url: URL_ }));
  const failed = await broken.run(broken.call().screenshot({}));
  assert.equal(failed.isError, true);
  assert.match(failed.outcome, /did not load/);
  assert.deepEqual(broken.shots(), []);

  const hung = setup({ hang: ["Page.captureScreenshot"] });
  await hung.run(hung.call().open({ url: URL_ }));
  // The debugger session's own timers are real ones: the limit of a picture is brought near.
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) =>
    real(fn, ms === PICTURE_TIMEOUT_MS ? 20 : ms, ...rest);
  try {
    await assert.rejects(
      hung.run(hung.call().screenshot({})),
      /did not answer Page\.captureScreenshot in 8 s/,
    );
  } finally {
    globalThis.setTimeout = real;
  }
});

test("a size asked for while pictures are taken waits for them, so no two pieces are of two layouts", async () => {
  const order = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const dbg = fakeDebugger({
    capture: loadCapture("form"),
    handlers: {
      ...layout({ page: 3200 }),
      "Page.captureScreenshot": async ({ clip }) => {
        order.push(`picture ${clip.y}`);
        if (clip.y === 0) await held;
        return { data: "x" };
      },
      "Emulation.setDeviceMetricsOverride": ({ width }) => (order.push(`size ${width}`), {}),
    },
  });
  const session = createCdpSession(dbg, { clock: fakeClock() });
  await session.attach();
  const pictures = session.pictures(true);
  const sized = session.setViewport({ width: 600, height: 500 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["picture 0"]);
  release();
  await Promise.all([pictures, sized]);
  assert.deepEqual(order, ["picture 0", "picture 1600", "size 600"]);
});

test("in a tab the person is looking at, full is the part on screen and the result says so; in any other it is the page", async () => {
  const env = agentSetup();
  await env.open("chat");
  const asked = [];
  const [driver] = env.drivers;
  const { forCall } = driver;
  driver.forCall = (at) => ({
    ...forCall(at),
    screenshot: async (request) => (
      asked.push(request),
      { outcome: "took a screenshot", pictures: ["x"] }
    ),
  });
  const take = (request) => env.manager.agent("chat", signal()).screenshot(request);
  const hidden = await take({ full: true });
  assert.equal(hidden.outcome, "took a screenshot");
  env.manager.setViewport({
    chatId: "chat",
    owner: "agent",
    rect: { x: 0, y: 0, width: 400, height: 300 },
    visible: true,
    still: false,
  });
  const shown = await take({ full: true });
  assert.match(
    shown.outcome,
    /the user is looking at this tab, so only the part on screen was taken/,
  );
  assert.equal((await take({})).outcome, "took a screenshot");
  assert.deepEqual(asked, [{ full: true }, { full: false }, { full: false }]);
});

test("a part on screen taller than one picture is sliced too, from where the page is scrolled to", async () => {
  const { call, run, shots } = setup({ handlers: layout({ page: 5000, height: 3300 }) });
  await run(call().open({ url: URL_ }));
  const result = await run(call().screenshot({}));
  assert.equal(result.pictures.length, 3);
  assert.deepEqual(
    shots().map((shot) => shot.clip.height),
    [1600, 1600, 100],
  );
});
