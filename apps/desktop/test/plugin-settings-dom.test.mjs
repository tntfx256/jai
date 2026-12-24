import test, { after } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { stop } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { PluginSettings } = await load("PluginSettings");
await stop();
after(() => dom.close());
const doc = dom.document;

const choices = [
  { value: "eu", label: "Europe" },
  { value: "us", label: "United States" },
];
const declared = [
  { id: "token", type: "secret", title: "API key", help: "From your account page.", needed: true },
  { id: "team", type: "string", title: "Team", needed: true },
  { id: "region", type: "string", title: "Region", choices, default: "eu" },
  { id: "tier", type: "number", title: "Tier", choices: [{ value: 2, label: "Two" }] },
  { id: "loud", type: "boolean", title: "Loud" },
  { id: "limit", type: "number" },
];
async function mounted(
  t,
  { settings = declared, kinds = ["skills"], refuse = false, stored = "missing" } = {},
) {
  const calls = [];
  const values = { team: null, region: "eu", tier: null, loud: false, limit: null };
  const keys = { token: stored };
  const api = {
    settings: async (lineage) => {
      assert.equal(lineage, "one");
      return { values: { ...values }, keys: { ...keys } };
    },
    setting: async ({ lineage, id, value }) => {
      assert.equal(lineage, "one");
      calls.push([id, value]);
      if (refuse) throw new Error("typed-secret");
      if (id === "token") keys.token = value === null ? "missing" : "saved";
      else values[id] = value;
    },
  };
  let refreshed = 0;
  const view = await dom.mount(
    React.createElement(PluginSettings, {
      plugin: { id: "example/one", lineage: "one", manifest: { kinds, settings } },
      api,
      revision: "1",
      onSaved: async () => void refreshed++,
    }),
  );
  t.after(() => view.unmount());
  await dom.settle();
  return { calls, refreshed: () => refreshed };
}
const label = (title) => [...doc.querySelectorAll("label")].find((l) => l.textContent === title);
const field = (title) => doc.getElementById(label(title).htmlFor);
const row = (title) => field(title).closest("form") ?? label(title).closest(".py-1");
const press = async (title, name) => {
  await dom.click([...row(title).querySelectorAll("button")].find((b) => b.textContent === name));
  await dom.settle();
};
test("each kind of setting has its own control, a label, and a word when it is still needed", async (t) => {
  const { calls, refreshed } = await mounted(t);
  assert.equal(field("API key").type, "password");
  const described = field("API key").getAttribute("aria-describedby").split(" ");
  assert.deepEqual(
    described.map((id) => doc.getElementById(id).textContent),
    ["Needed", "From your account page."],
  );
  assert.match(row("API key").textContent, /Needed/);
  await dom.type(field("API key"), " typed-key ");
  await press("API key", "Save Key");
  assert.equal(field("API key").value, "", "a saved key is not shown");
  assert.doesNotMatch(row("API key").textContent, /Needed|typed-key/);
  assert.match(row("API key").textContent, /Key saved/);
  await press("API key", "Remove Key");
  assert.match(row("API key").textContent, /Needed.*Key removed/);

  await dom.type(field("Team"), "blue");
  await press("Team", "Save");
  assert.equal(field("Team").value, "blue");
  assert.doesNotMatch(row("Team").textContent, /Needed/);

  // A default is chosen from the start and leaves no empty choice.
  const options = (title) => [...field(title).options].map((option) => option.textContent);
  assert.equal(field("Region").value, "eu");
  assert.deepEqual(options("Region"), ["Europe", "United States"]);
  assert.deepEqual(options("Tier"), ["None", "Two"]);
  const choose = async (title, value) => {
    await dom.run(() => {
      field(title).value = value;
      field(title).dispatchEvent(new dom.win.Event("change", { bubbles: true }));
    });
    await dom.settle();
  };
  await choose("Tier", "2");
  await choose("Tier", "");

  const loud = row("Loud").querySelector('[role="switch"][aria-label="Loud"]');
  await dom.click(loud);
  await dom.settle();
  assert.equal(loud.getAttribute("aria-checked"), "true");

  await dom.type(field("limit"), "many");
  await press("limit", "Save");
  assert.match(row("limit").querySelector('[role="alert"]').textContent, /Type a number/);
  await dom.type(field("limit"), "2.5");
  await press("limit", "Save");
  await dom.type(field("limit"), "");
  await press("limit", "Save");
  assert.deepEqual(calls, [
    ["token", "typed-key"],
    ["token", null],
    ["team", "blue"],
    ["tier", 2],
    ["tier", null],
    ["loud", true],
    ["limit", 2.5],
    ["limit", null],
  ]);
  assert.equal(refreshed(), calls.length);
});

test("a setting that can't be saved says so, without the host's words", async (t) => {
  await mounted(t, { refuse: true });
  await dom.type(field("API key"), "typed-secret");
  await press("API key", "Save Key");
  assert.match(row("API key").querySelector('[role="alert"]').textContent, /Couldn’t save it/);
  assert.doesNotMatch(doc.body.textContent, /typed-secret/);
  // What was typed stays, to try again.
  assert.equal(field("API key").value, "typed-secret");
});

test("a key that can't be read keeps its place in the form, to replace or remove it", async (t) => {
  const { calls } = await mounted(t, { stored: "unreadable" });
  assert.match(row("API key").textContent, /Can’t be read.*JAI can’t read its saved keys now/);
  assert.ok(field("Team"));
  await press("API key", "Remove Key");
  assert.match(row("API key").textContent, /Needed/);
  assert.deepEqual(calls, [["token", null]]);
});

test("the form says whose words it has", async (t) => {
  await mounted(t);
  assert.match(doc.body.textContent, /Written by the plugin example\/one, not by JAI/);
});

test("a model's key stays under Connect, and a plugin without settings has no form", async (t) => {
  await mounted(t, { kinds: ["provider"] });
  assert.equal(label("API key"), undefined);
  assert.ok(field("Team"));
  const empty = await dom.mount(
    React.createElement(PluginSettings, {
      plugin: { lineage: "two", manifest: { kinds: ["provider"], settings: [declared[0]] } },
      api: { settings: () => assert.fail("nothing to read") },
      revision: "1",
    }),
  );
  t.after(() => empty.unmount());
  await dom.settle();
  assert.equal(doc.querySelectorAll('[aria-label="Settings"]').length, 1);
});
