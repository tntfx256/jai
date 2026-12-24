import test, { after } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { stop } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { DeveloperLog } = await load("DeveloperLog");
await stop();
after(() => dom.close());

const at = new Date(2026, 0, 1, 9, 5, 7).getTime();
async function mounted(t, lines) {
  const calls = [];
  const api = {
    developerLog: async (request) => {
      calls.push(request);
      if (request.clear) lines = [];
      return lines;
    },
  };
  const view = await dom.mount(
    React.createElement(DeveloperLog, { plugin: { lineage: "local" }, api }),
  );
  t.after(() => view.unmount());
  await dom.settle();
  return calls;
}
const button = (name) =>
  [...dom.document.querySelectorAll("button")].find((item) => item.textContent === name);

test("the developer log shows, copies and clears what a local plugin printed", async (t) => {
  let copied;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => void (copied = text) },
  });
  const calls = await mounted(t, [
    { at, text: "— Starting 1.0.0 —" },
    { at, text: "<b>activate() failed</b>" },
  ]);
  const text = "09:05:07 — Starting 1.0.0 —\n09:05:07 <b>activate() failed</b>";
  assert.equal(dom.document.querySelector("pre").textContent, text);
  await dom.click(button("Copy Log"));
  await dom.settle();
  assert.equal(copied, text);
  assert.equal(dom.document.querySelector('[role="status"]').textContent, "Copied");
  await dom.click(button("Clear Log"));
  await dom.settle();
  assert.deepEqual(calls.at(-1), { lineage: "local", clear: true });
  assert.equal(dom.document.querySelector("pre"), null);
  assert.match(dom.document.body.textContent, /Nothing printed yet/);
  assert.equal(button("Clear Log").disabled, true);
});

test("a plugin JAI keeps no log for shows no log at all", async (t) => {
  await mounted(t, null);
  assert.equal(dom.document.querySelector('[aria-label="Developer log"]'), null);
});
