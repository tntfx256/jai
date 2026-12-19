// The device bar as a person uses it: the real BrowserHost, BrowserPane and DeviceBar in a DOM, with a fake of the main process's browser API
// that records what it is asked. The bar is there only for a tab drawn as a device, and every control asks the main process.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
import { createBrowserTabs } from "../renderer/src/mac/browserTabs.ts";

const { BrowserHost } = await load("BrowserHost");
await stopEsbuild();
const { click, run, settle } = dom;

const mounted = [];
afterEach(async () => {
  while (mounted.length) await mounted.pop().unmount();
});
after(() => dom.close());

async function pane(extra = {}) {
  const asked = [];
  const record = async (...args) => void asked.push(args);
  const api = {
    open: async () => ({ ok: true }),
    go: async () => ({ ok: true }),
    nav: (chatId, action) => record("nav", action),
    close: async () => {},
    still: async () => null,
    menu: async () => null,
    device: (chatId, tabId, choice) => record("device", chatId, tabId, choice),
    viewport: () => {},
    onEvent: () => () => {},
    onCommand: () => () => {},
    onKey: () => () => {},
    tabs: async () => [],
  };
  window.jai = { browser: api, openLinkWith: async () => {} };
  const store = createBrowserTabs();
  store.connect(api);
  const tab = {
    chatId: "root",
    tabId: "t1",
    opened: 1,
    url: "https://example.com/",
    title: "Example",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    security: "secure",
    page: "page",
    ...extra,
  };
  const say = (next) => store.dispatch({ type: "event", event: { type: "state", tab: next } });
  say(tab);
  const view = await dom.mount(
    React.createElement(BrowserHost, {
      chatId: "root",
      tabs: store,
      stopAgent: async () => ({}),
      locationRequest: 0,
    }),
  );
  mounted.push(view);
  await settle(5);
  const q = (selector) => view.container.querySelector(selector);
  return {
    asked,
    q,
    view,
    tab,
    say,
    bar: () => q(".br-device-bar"),
    labelled: (label) => q(`.br-device-bar [aria-label="${label}"]`),
  };
}

const select = (element, value) =>
  run(() => {
    element.value = value;
    element.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
  });

test("a tab at the pane's own size has no device bar", async () => {
  const p = await pane();
  assert.equal(p.bar(), null);
});

test("a tab drawn as a device says which, its size and its scale", async () => {
  const p = await pane({
    device: { id: "iphone-18-pro" },
    box: { x: 0, y: 0, width: 201, height: 357, scale: 0.5 },
  });
  assert.equal(p.labelled("Device").value, "iphone-18-pro");
  assert.equal(p.labelled("Width").value, "402");
  assert.equal(p.labelled("Height").value, "714");
  assert.equal(p.q(".br-device-scale").textContent, "50%");
  assert.equal(p.bar().textContent.includes("Reload for This Device"), false);
});

test("the list picks a preset, Custom from the size on show, or the pane", async () => {
  const p = await pane({ device: { id: "iphone-18-pro" } });
  for (const value of ["ipad", "custom", ""]) await select(p.labelled("Device"), value);
  assert.deepEqual(
    p.asked.map((call) => call.at(-1)),
    [{ id: "ipad" }, { width: 402, height: 714 }, null],
  );
});

test("Rotate asks for the other way up, a typed size for itself, ✕ for the pane, and Reload reloads", async () => {
  const p = await pane({ device: { id: "iphone-18-pro" }, reload: true });
  await click(p.labelled("Rotate"));
  await dom.type(p.labelled("Width"), "500");
  await dom.key(p.labelled("Width"), "Enter");
  await click(p.labelled("Fit Pane"));
  await click(
    [...p.bar().querySelectorAll("button")].find((b) => b.textContent.includes("Reload")),
  );
  assert.deepEqual(
    p.asked.map((call) => [call[0], call.at(-1)]),
    [
      ["device", { id: "iphone-18-pro", landscape: true }],
      ["device", { width: 500, height: 714 }],
      ["device", null],
      ["nav", "reload"],
    ],
  );
  assert.deepEqual(p.asked[0].slice(1, 3), ["root", "t1"]);
});

test("what was typed for one tab is not on another of the same size", async () => {
  const p = await pane({ device: { id: "iphone-18-pro" } });
  await run(() => p.say({ ...p.tab, tabId: "t2", opened: 2 }));
  await settle(5);
  await dom.type(p.labelled("Width"), "50");
  await dom.key(p.labelled("Width"), "Enter");
  assert.equal(p.q(".br-device-error") !== null, true);
  const tabs = [...p.view.container.querySelectorAll('[role="tab"]')];
  const other = tabs.find((element) => element.getAttribute("aria-selected") !== "true");
  await click(other);
  await settle(5);
  assert.equal(p.labelled("Width").value, "402");
  assert.equal(p.q(".br-device-error"), null);
});
