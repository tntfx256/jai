import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// An email schedule's sources (docs/design/schedules.md): the editor adds, edits and removes them, each with its own account, and the
// trigger it saves is one source's own fields, or `sources` when there are several (SchedulesHost.tsx).
const { editorFrom, editorView, triggerFrom, triggerToSave, scheduleData } =
  await load("SchedulesHost");
const { ScheduleEditor, Dialog } = await load(
  "Schedules",
  "../../../../../packages/ui/src/components/ui/dialog",
);
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

const acct = (address, extra = {}) => ({ address, signedOut: false, noMail: false, ...extra });
const mail = (extra = {}) => ({
  accounts: [acct("a@x.test"), acct("b@x.test", { provider: "microsoft" })],
  ...extra,
});
const saved = (trigger) =>
  editorFrom({ name: "Job Hunter", task: "Read the alert.", trigger }, { route: "automatic" });
const three = {
  kind: "email",
  sources: [
    { from: "linkedin.com", account: "a@x.test" },
    { from: "arc.dev", account: "a@x.test" },
    { from: "toptal.com", subject: "New Job", account: "b@x.test", provider: "microsoft" },
  ],
};

test("a saved schedule opens with each of its sources, and an Outlook one is marked as the menu holds it", () => {
  const value = saved(three);
  assert.deepEqual(value.sources, [
    { account: "a@x.test", from: "linkedin.com", subject: "" },
    { account: "a@x.test", from: "arc.dev", subject: "" },
    { account: "microsoft:b@x.test", from: "toptal.com", subject: "New Job" },
  ]);
  // One saved before there could be several opens as one source.
  assert.equal(saved({ kind: "email", from: "arc.dev", account: "a@x.test" }).sources.length, 1);
});

test("the trigger saved is one source's own fields, or sources when there are several, each with its provider", () => {
  assert.deepEqual(
    triggerFrom({ ...saved({ kind: "email", from: "arc.dev", account: "a@x.test" }) }),
    { kind: "email", from: "arc.dev", account: "a@x.test" },
  );
  assert.deepEqual(triggerFrom(saved(three)), {
    kind: "email",
    sources: [
      { from: "linkedin.com", account: "a@x.test" },
      { from: "arc.dev", account: "a@x.test" },
      { from: "toptal.com", subject: "New Job", account: "b@x.test", provider: "microsoft" },
    ],
  });
  // With several, a source asking for nothing would take every email: it says so instead of saving.
  const empty = {
    ...saved(three),
    sources: [...saved(three).sources, { account: "a@x.test", from: "", subject: "" }],
  };
  assert.equal(triggerFrom(empty), "A source needs a From or a Subject. Fill it in or remove it.");
  assert.equal(editorView(empty, { accounts: mail() }).missing, triggerFrom(empty));
  // One source asking for nothing is every email, as it was.
  assert.deepEqual(
    triggerFrom({
      ...saved({ kind: "email" }),
      sources: [{ account: "a@x.test", from: "", subject: "" }],
    }),
    { kind: "email", account: "a@x.test" },
  );
});

test("a schedule left with one source says so with sources, so the engine takes the change; one that had one sends its own fields", () => {
  const was = saved(three);
  const one = { ...was, sources: [was.sources[1]] };
  const drawn = triggerFrom(one);
  assert.deepEqual(drawn, { kind: "email", from: "arc.dev", account: "a@x.test" });
  assert.deepEqual(triggerToSave(drawn, was), {
    kind: "email",
    sources: [{ from: "arc.dev", account: "a@x.test" }],
  });
  const alone = saved({ kind: "email", from: "arc.dev", account: "a@x.test" });
  assert.deepEqual(triggerToSave(triggerFrom(alone), alone), drawn);
  assert.deepEqual(triggerToSave({ kind: "time", cron: "0 9 * * *" }, was), {
    kind: "time",
    cron: "0 9 * * *",
  });
});

test("a source with no account reads the default, and each one's state is its own", () => {
  const view = editorView(
    {
      ...saved(three),
      sources: [...saved(three).sources, { account: "", from: "new.test", subject: "" }],
    },
    {
      accounts: mail({
        accounts: [acct("a@x.test"), acct("b@x.test", { provider: "microsoft", signedOut: true })],
      }),
    },
  );
  assert.deepEqual(
    view.sources.map((s) => [s.account, s.signedOut]),
    [
      ["a@x.test", false],
      ["a@x.test", false],
      ["microsoft:b@x.test", true],
      ["a@x.test", false],
    ],
  );
  assert.deepEqual(view.accountOptions, ["a@x.test", "microsoft:b@x.test"]);
  // With no account to read and none named, there is nowhere for a source to read.
  assert.equal(
    editorView(
      { ...saved(three), sources: [{ account: "", from: "x.test", subject: "" }] },
      { accounts: { accounts: [] } },
    ).missing,
    "Add a Google or Outlook account first.",
  );
});

test("the row says the first source whose account can't be read", () => {
  const engine = (account, provider) => ({
    id: "s",
    name: "Job Hunter",
    task: "t",
    trigger: {
      kind: "email",
      sources: [
        { from: "a.test", account: "a@x.test" },
        { from: "b.test", account, provider },
      ],
    },
    words: "Email from a.test or b.test",
    route: "automatic",
    enabled: true,
  });
  const accounts = [acct("a@x.test"), acct("b@x.test", { provider: "microsoft", signedOut: true })];
  const row = scheduleData(engine("b@x.test", "microsoft"), { routes: [], accounts });
  assert.equal(row.problem, "Outlook needs you to connect again");
  assert.equal(scheduleData(engine("a@x.test"), { routes: [], accounts }).problem, undefined);
  assert.equal(
    scheduleData(engine("gone@x.test"), { routes: [], accounts }).problem,
    "Gmail isn’t connected",
  );
});

test("Add source adds a row that starts with the last one's account; ✕ removes one, and a lone source has none", async () => {
  const patches = [];
  const value = editorView(saved(three), { accounts: mail() });
  const view = await dom.mount(
    React.createElement(
      Dialog,
      { open: true, modal: false },
      React.createElement(ScheduleEditor, {
        value,
        onChange: (patch) => patches.push(patch),
        models: [],
        efforts: [],
      }),
    ),
  );
  assert.equal(doc.querySelectorAll(".sc-source").length, 3);
  assert.match(doc.body.textContent, /One run for each email that matches any source/);
  await click(
    [...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Add source"),
  );
  const added = patches.at(-1).sources;
  assert.equal(added.length, 4);
  assert.deepEqual(
    [added[3].account, added[3].from, added[3].subject],
    ["microsoft:b@x.test", "", ""],
  );
  await click(doc.querySelector('button[aria-label="Remove source 2"]'));
  assert.deepEqual(
    patches.at(-1).sources.map((s) => s.from),
    ["linkedin.com", "toptal.com"],
  );
  await view.unmount();
  // One source: no ✕, and the single-source sentence.
  const lone = await dom.mount(
    React.createElement(
      Dialog,
      { open: true, modal: false },
      React.createElement(ScheduleEditor, {
        value: editorView(saved({ kind: "email", from: "arc.dev", account: "a@x.test" }), {
          accounts: mail(),
        }),
        onChange: () => {},
        models: [],
        efforts: [],
      }),
    ),
  );
  await settle(5);
  assert.equal(doc.querySelector('button[aria-label^="Remove source"]'), null);
  assert.match(doc.body.textContent, /One run for each email\. The email reaches/);
  await lone.unmount();
});

test("a stored wake preference is displayed as disabled and inactive in the preview", async () => {
  const value = { ...saved({ kind: "time", cron: "0 9 * * *" }), wake: true };
  const patches = [];
  for (const wake of [undefined, { state: "unavailable", reason: "Automatic wake coming soon." }]) {
    const view = await dom.mount(
      React.createElement(
        Dialog,
        { open: true, modal: false },
        React.createElement(ScheduleEditor, {
          value: editorView(value, { wake }),
          onChange: (patch) => patches.push(patch),
          models: [],
          efforts: [],
        }),
      ),
    );
    const control = doc.querySelector('[aria-label="Wake the Mac to run it"]');
    assert.ok(control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true");
    assert.equal(control.getAttribute("aria-checked"), "false");
    assert.match(doc.body.textContent, /coming soon/i);
    await view.unmount();
  }
  assert.deepEqual(patches, []);
  assert.equal(value.wake, true);
});
