import test from "node:test";
import assert from "node:assert/strict";
import { BROWSER_DEVICES, browserSize } from "../../../packages/plugin-api/src/browser.ts";
import {
  DEVICES,
  DEVICE_CLEAR,
  canRotate,
  deviceBounds,
  deviceCommands,
  deviceMenu,
  deviceScale,
  deviceShape,
  parseDevice,
  rotateDevice,
} from "../src/browser-devices.ts";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual}`);

test("a choice from outside is a known preset or two sides from 100 to 8,192, and nothing else", () => {
  assert.deepEqual(parseDevice({ id: "iphone-18-pro" }), { id: "iphone-18-pro" });
  assert.deepEqual(parseDevice({ id: "ipad", landscape: true }), { id: "ipad", landscape: true });
  assert.deepEqual(parseDevice({ id: "ipad", landscape: false }), { id: "ipad" });
  assert.deepEqual(parseDevice({ width: 100, height: 8192 }), { width: 100, height: 8192 });
  for (const bad of [
    null,
    "iphone-18-pro",
    [],
    {},
    { id: "toString" },
    { id: "iphone" },
    { id: "laptop", landscape: true },
    { id: "ipad", landscape: "yes" },
    { id: "ipad", width: 400, height: 400 },
    { width: 99, height: 400 },
    { width: 400, height: 8193 },
    { width: 400.5, height: 400 },
    { width: "400", height: 400 },
    { width: 400 },
    { width: 400, height: 400, landscape: true },
  ])
    assert.equal(parseDevice(bad), null, JSON.stringify(bad));
});

test("turning: a preset to its measured other way, a size of one's own by swapping, a computer not at all", () => {
  const turned = rotateDevice({ id: "iphone-18-pro" });
  assert.deepEqual(turned, { id: "iphone-18-pro", landscape: true });
  assert.deepEqual(rotateDevice(turned), { id: "iphone-18-pro" });
  assert.deepEqual(rotateDevice({ width: 300, height: 700 }), { width: 700, height: 300 });
  assert.deepEqual(rotateDevice({ id: "laptop" }), { id: "laptop" });
  assert.equal(canRotate({ id: "laptop" }), false);
  assert.equal(canRotate({ id: "pixel-10" }), true);
  assert.equal(canRotate({ width: 300, height: 700 }), true);
});

test("a preset carries its screen, ratio and user agent; a computer or a size of one's own only the size", () => {
  const phone = deviceShape({ id: "iphone-18-pro", landscape: true });
  assert.equal(`${phone.width}x${phone.height}`, "874x338");
  assert.deepEqual(phone.screen, { width: 402, height: 874 });
  assert.equal(phone.ratio, 3);
  assert.equal(phone.landscape, true);
  assert.match(phone.agent.userAgent, /iPhone/);
  for (const shape of [deviceShape({ id: "desktop" }), deviceShape({ width: 500, height: 900 })]) {
    assert.equal(shape.ratio, 0);
    assert.equal(shape.handheld, false);
    assert.equal(shape.agent, undefined);
    assert.equal(shape.screen, undefined);
  }
});

test("a device is never scaled up, and is scaled until the whole of it is in the pane", () => {
  const area = { width: 420, height: 700 };
  assert.equal(deviceScale(area, { width: 402, height: 600 }), 1);
  near(deviceScale(area, { width: 402, height: 874 }), 700 / 874);
  near(deviceScale(area, { width: 1440, height: 900 }), 420 / 1440);
  near(deviceScale(area, { width: 402, height: 8192 }), 700 / 8192);
  for (const bad of [
    [
      { width: 0, height: 700 },
      { width: 402, height: 874 },
    ],
    [area, { width: Number.NaN, height: 874 }],
  ])
    assert.equal(deviceScale(...bad), 1);
});

test("the view is centred in the pane, a very tall one too", () => {
  const pane = { x: 10, y: 20, width: 420, height: 800 };
  assert.deepEqual(deviceBounds(pane, { width: 402, height: 714 }), {
    bounds: { x: 19, y: 63, width: 402, height: 714 },
    scale: 1,
  });
  const tall = deviceBounds(pane, { width: 402, height: 8000 });
  assert.equal(tall.scale, 0.1);
  assert.deepEqual(tall.bounds, { x: 200, y: 20, width: 40, height: 800 });
});

test("the commands set all three things for a phone, and for a computer take touch and user agent away", () => {
  const [metrics, touch, agent] = deviceCommands(deviceShape({ id: "pixel-10" }), 0.5, "156");
  assert.equal(metrics[0], "Emulation.setDeviceMetricsOverride");
  assert.deepEqual(metrics[1], {
    width: 360,
    height: 732,
    deviceScaleFactor: 3,
    mobile: true,
    scale: 0.5,
    screenWidth: 360,
    screenHeight: 808,
    screenOrientation: { type: "portraitPrimary", angle: 0 },
  });
  assert.deepEqual(touch[1], { enabled: true, maxTouchPoints: 5 });
  assert.match(agent[1].userAgent, /Chrome\/156\.0\.0\.0 Mobile/);
  assert.equal(agent[1].userAgentMetadata.mobile, true);
  const computer = deviceCommands(deviceShape({ id: "laptop" }), 1, "156");
  assert.deepEqual(computer[0][1], {
    width: 1440,
    height: 900,
    deviceScaleFactor: 0,
    mobile: false,
    scale: 1,
  });
  assert.deepEqual(computer[1][1], { enabled: false });
  assert.deepEqual(computer[2][1], { userAgent: "" });
  assert.deepEqual(
    DEVICE_CLEAR.map(([method]) => method),
    computer.map(([method]) => method.replace("setDeviceMetrics", "clearDeviceMetrics")),
  );
});

test("every preset is a valid choice, each way up", () => {
  for (const id of Object.keys(DEVICES)) {
    assert.ok(parseDevice({ id }), id);
    if (canRotate({ id })) assert.ok(parseDevice({ id, landscape: true }), id);
  }
});

test("the browser tool offers exactly these devices, and the pane", () => {
  assert.deepEqual([...BROWSER_DEVICES], ["pane", ...Object.keys(DEVICES)]);
});

test("every size the browser tool takes is a choice the browser takes", () => {
  for (const name of BROWSER_DEVICES.slice(1)) {
    const asked = browserSize(name);
    assert.ok(parseDevice({ id: asked.device }), name);
    const turned = browserSize(`${name}-landscape`);
    assert.equal(Boolean(turned), canRotate({ id: name }), name);
  }
  assert.ok(parseDevice(browserSize("402x8192")));
});

test("the Device Size menu: the pane, every preset and a size of one's own, with the tab's checked", () => {
  const checked = (choice) =>
    deviceMenu(choice)
      .filter((row) => row.checked)
      .map((row) => row.name);
  assert.deepEqual(
    deviceMenu(null).map((row) => row.name),
    ["pane", ...Object.keys(DEVICES), "custom"],
  );
  assert.deepEqual(checked(undefined), ["pane"]);
  assert.deepEqual(checked({ id: "pixel-10", landscape: true }), ["pixel-10"]);
  assert.deepEqual(checked({ width: 500, height: 600 }), ["custom"]);
});
