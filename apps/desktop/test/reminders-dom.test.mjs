// The Apple Reminders card as a person uses it (docs/design/reminders.md), over a fake of the main process's calls.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { RemindersSettings } = await load("Reminders");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;
const button = (name) =>
  [...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === name);

function fake({ state = "off", revoked = true } = {}) {
  const f = {
    calls: [],
    state,
    lists: [{ id: "L1", name: "Errands", account: "iCloud", on: true }],
  };
  const answer = () => ({ state: f.state, lists: f.state === "connected" ? f.lists : [] });
  f.api = {
    overview: async () => answer(),
    connect: async () => {
      f.calls.push(["connect"]);
      f.state = "connected";
      return answer();
    },
    disconnect: async () => {
      f.calls.push(["disconnect"]);
      f.state = "off";
      return { revoked };
    },
    setList: async (id, on) => {
      f.calls.push(["list", id, on]);
      f.lists = f.lists.map((l) => (l.id === id ? { ...l, on } : l));
      return answer();
    },
  };
  return f;
}
async function mount(f, props = {}) {
  const view = await dom.mount(React.createElement(RemindersSettings, { api: f.api, ...props }));
  await settle(5);
  return view;
}

test("Connect, switch a list off, Disconnect", async () => {
  const f = fake();
  const view = await mount(f);
  assert.match(doc.body.textContent, /Not connected\./);
  assert.match(doc.body.textContent, /commands JAI’s agents run can read and change reminders too/);
  await click(button("Connect"));
  await settle(5);
  assert.match(doc.body.textContent, /iCloud/);
  await click(doc.querySelector("[aria-label='Show Errands, iCloud']"));
  await settle(5);
  await click(button("Disconnect"));
  await settle(5);
  assert.deepEqual(f.calls, [["connect"], ["list", "L1", false], ["disconnect"]]);
  assert.match(doc.body.textContent, /Not connected\./);
  await view.unmount();
});

test("a window focus while macOS is asking doesn’t replace Connect’s answer", async () => {
  const f = fake();
  const connect = f.api.connect;
  let answered;
  f.api.connect = () => new Promise((done) => (answered = () => done(connect())));
  const view = await mount(f);
  await click(button("Connect"));
  window.dispatchEvent(new window.Event("focus"));
  await settle(5);
  answered();
  await settle(5);
  assert.match(doc.body.textContent, /iCloud/);
  await view.unmount();
});

test("when macOS keeps the grant after Disconnect, the card says so and opens System Settings", async () => {
  const f = fake({ state: "connected", revoked: false });
  let opened = 0;
  const view = await mount(f, { onSystemSettings: () => opened++ });
  await click(button("Disconnect"));
  await settle(5);
  assert.match(doc.body.textContent, /macOS kept the access/);
  await click(button("Open System Settings…"));
  assert.equal(opened, 1);
  await view.unmount();
});
