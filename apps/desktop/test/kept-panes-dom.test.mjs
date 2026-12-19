import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Nothing that has been on screen is unmounted to show something else: it is hidden by React's Activity and comes back as it was.
const { KeptPanes, KEPT_GROUPS } = await load("KeptPanes.tsx");

const log = [];
function Pane({ name, note = "" }) {
  const [typed, setTyped] = React.useState("");
  React.useEffect(() => {
    log.push(`on ${name}`);
    return () => log.push(`off ${name}`);
  }, []);
  return React.createElement(
    "button",
    { "data-pane": name, onClick: () => setTyped("kept") },
    `${name}${typed}${note}`,
  );
}
const at = (group, more = {}) =>
  React.createElement(
    KeptPanes,
    { group, id: "files", fallback: "waiting", ...more },
    "children" in more ? more.children : React.createElement(Pane, { name: group }),
  );
const pane = (view, name) => view.container.querySelector(`[data-pane="${name}"]`);
const hidden = (element) => element.style.display === "none";

test("a pane that was left is the same node with the same state, hidden meanwhile", async () => {
  const view = await dom.mount(at("a"));
  await dom.click(pane(view, "a"));
  const first = pane(view, "a");
  await view.rerender(at("b"));
  assert.ok(pane(view, "a") === first && hidden(first));
  await view.rerender(at("a"));
  assert.ok(pane(view, "a") === first && !hidden(first));
  assert.equal(first.textContent, "akept");
  // Activity runs the effects again when it shows one, and never made it anew.
  assert.deepEqual(log, ["on a", "off a", "on b", "off b", "on a"]);
  await view.unmount();
});

test("what cannot be drawn yet leaves what was there, or the fallback when there is nothing", async () => {
  const view = await dom.mount(at("a", { children: undefined }));
  assert.equal(view.container.textContent, "waiting");
  await view.rerender(at("a"));
  await view.rerender(at("a", { children: undefined }));
  assert.equal(view.container.textContent, "a");
  await view.unmount();
});

test("the panes of the last few chats are kept, and a chat that is gone gives its own up", async () => {
  const names = Array.from({ length: KEPT_GROUPS + 1 }, (_, n) => `chat${n}`);
  const view = await dom.mount(at(names[0]));
  for (const name of names.slice(1)) await view.rerender(at(name));
  assert.ok(!pane(view, names[0]), "the one shown longest ago");
  assert.ok(pane(view, names[1]));
  await view.rerender(at(names.at(-1), { exists: (group) => group !== names[1] }));
  assert.ok(!pane(view, names[1]));
  await view.unmount();
});

test("a chat's jobs are there on the first draw back, before they are read again", async () => {
  const { createJobsStore } = await load("jobsStore.ts");
  const jobs = [{ id: "j1", state: "completed" }];
  const store = createJobsStore(() => ({
    listJobs: async (chatId) => (chatId === "a" ? jobs : []),
  }));
  store.watch("a");
  await dom.settle(10);
  store.watch("b");
  await dom.settle(10);
  assert.deepEqual(store.of("a").jobs, jobs);
  store.watch("a");
  // Not yet `loaded`: a job started meanwhile is missing from it and must not read as gone.
  assert.equal(store.get().loaded, false);
  assert.deepEqual(store.get().jobs, jobs);
  await dom.settle(10);
  assert.equal(store.get().loaded, true);
  store.dispose();
});
