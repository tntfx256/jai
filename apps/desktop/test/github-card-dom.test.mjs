import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The hover card of a GitHub link as a person meets it: the real link (GitHubRefLink.tsx) in a DOM, over a fake of the main process's
// answer (`window.jai.githubRefCard`). What is checked is what the DOM shows, the calls made, and when.
const { GitHubRefLink, setPreviewStatuses } = await load(
  "GitHubRefLink",
  "githubStatus",
  "githubCardData",
);
await stopEsbuild();
after(() => dom.close());
afterEach(async () => {
  dom.document.body.replaceChildren();
  setPreviewStatuses(null);
});
const h = React.createElement;
const { settle, run } = dom;
const doc = dom.document;

const card = (rest = {}) => ({
  status: { kind: "pull", state: "open", title: "Add the rollout checklist" },
  repo: "acme/launch",
  number: 104,
  title: "Add the rollout checklist",
  author: "nick",
  when: { kind: "opened", at: new Date(Date.now() - 3 * 86_400_000).toISOString() },
  branches: "checklist → main",
  diff: { add: 120, del: 34, files: 6 },
  checks: "passing",
  review: "required",
  comments: 3,
  labels: [{ name: "design", color: "a2eeef" }],
  ...rest,
});
const calls = [];
let answer = async () => card();
dom.win.jai = {
  githubRefCard: (ref) => {
    calls.push(ref);
    return answer(ref);
  },
};
const href = "https://github.com/acme/launch/pull/104";
async function mount() {
  setPreviewStatuses({
    "acme/launch#104": { kind: "pull", state: "open", title: "Add the rollout checklist" },
  });
  return dom.mount(h(GitHubRefLink, { href, open: () => {}, bare: false, active: true }, "PR 104"));
}
const link = () => doc.querySelector("a.ws-ref-link");
const popup = () => doc.querySelector('[data-slot="preview-card-content"]');
const enter = (element) =>
  run(() => {
    for (const type of ["pointerenter", "mouseenter", "pointerover", "mouseover", "mousemove"])
      element.dispatchEvent(new dom.win.MouseEvent(type, { bubbles: true, cancelable: true }));
  });

test("hovering a link opens its card after a moment, fetched then and not before, with what the card says", async () => {
  calls.length = 0;
  answer = async () => card();
  const view = await mount();
  assert.equal(calls.length, 0, "nothing is asked for until the card opens");
  assert.equal(popup(), null);
  await enter(link());
  await settle(100);
  assert.equal(popup(), null, "not at once");
  await settle(500);
  assert.ok(popup(), "the card is open");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { owner: "acme", name: "launch", number: 104 });
  const text = popup().textContent;
  assert.match(text, /acme\/launch #104/);
  assert.match(text, /Add the rollout checklist/);
  assert.match(text, /Open · nick · opened 3 days ago/);
  assert.match(text, /checklist → main/);
  assert.match(text, /\+120/);
  assert.match(text, /6 files/);
  assert.match(text, /Checks passing/);
  assert.match(text, /Review required/);
  assert.match(text, /3 comments/);
  assert.match(text, /design/);
  await view.unmount();
});

test("the card is kept: opened again it asks nothing more", async () => {
  calls.length = 0;
  answer = async () => card({ number: 104 });
  const view = await mount();
  assert.equal(calls.length, 0);
  await enter(link());
  await settle(600);
  assert.ok(popup());
  await view.unmount();
  const again = await mount();
  await enter(link());
  await settle(600);
  assert.ok(popup());
  assert.equal(calls.length, 0, "the earlier card was kept");
  await again.unmount();
});

test("when GitHub has nothing no card stays open, and the link is as it was", async () => {
  calls.length = 0;
  answer = async () => null;
  setPreviewStatuses({
    "acme/launch#110": { kind: "pull", state: "open", title: "Nothing to say" },
  });
  const view = await dom.mount(
    h(
      GitHubRefLink,
      {
        href: "https://github.com/acme/launch/pull/110",
        open: () => {},
        bare: false,
        active: true,
      },
      "PR 110",
    ),
  );
  await enter(link());
  await settle(700);
  assert.equal(calls.length, 1);
  assert.equal(popup(), null, "no card");
  assert.ok(link(), "the link is still there, with its icon");
  await view.unmount();
});

test("Escape closes the card", async () => {
  answer = async () => card({ number: 111 });
  setPreviewStatuses({
    "acme/launch#111": { kind: "pull", state: "open", title: "Add the rollout checklist" },
  });
  const view = await dom.mount(
    h(
      GitHubRefLink,
      {
        href: "https://github.com/acme/launch/pull/111",
        open: () => {},
        bare: false,
        active: true,
      },
      "PR 111",
    ),
  );
  await enter(link());
  await settle(700);
  assert.ok(popup());
  await run(
    () =>
      doc.activeElement?.dispatchEvent(
        new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      ) ??
      doc.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await settle(300);
  assert.equal(popup(), null);
  await view.unmount();
});

test("a link in a reply that is still arriving has no card", async () => {
  calls.length = 0;
  setPreviewStatuses({
    "acme/launch#112": { kind: "pull", state: "open", title: "Add the rollout checklist" },
  });
  const view = await dom.mount(
    h(
      GitHubRefLink,
      {
        href: "https://github.com/acme/launch/pull/112",
        open: () => {},
        bare: false,
        active: false,
      },
      "PR 112",
    ),
  );
  await enter(link());
  await settle(700);
  assert.equal(popup(), null);
  assert.equal(calls.length, 0);
  await view.unmount();
});
