import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// A schedule's page (docs/design/schedule-detail.md): its sources one to a line, its effort, and the runs in the inspector, each with a
// Delete that asks first and that a run which works does not have.
const { scheduleData, runData, runNowNotice } = await load("SchedulesHost");
const { ScheduleRunsHost } = await load("ScheduleRunsHost");
const { SchedulePage, RunsPane, ScheduleChatEmpty, deleteRunText } = await load("Schedules");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click } = dom;
const doc = dom.document;
const h = React.createElement;

const engine = (extra = {}) => ({
  id: "s",
  name: "Job Hunter",
  task: "t",
  trigger: {
    kind: "email",
    sources: [
      { from: "toptal.com", subject: "new job", account: "a@x.test" },
      { from: "arc.dev", account: "a@x.test" },
      { from: "linkedin.com", account: "b@x.test", provider: "microsoft" },
    ],
  },
  words: "Email from toptal.com about “new job”, arc.dev or linkedin.com, in 2 accounts",
  route: "automatic",
  effort: null,
  folder: "/Users/example/Projects/jobs",
  enabled: true,
  ...extra,
});
const run = (id, state, extra = {}) => ({
  id,
  when: "Mon 09:00",
  cause: "Run Now",
  state,
  ...extra,
});

test("a schedule with several sources lists one on each line, with the mailbox when there are two", () => {
  const data = scheduleData(engine(), { routes: [] });
  assert.deepEqual(data.trigger.sources, [
    { words: "toptal.com about “new job”", account: "a@x.test" },
    { words: "arc.dev", account: "a@x.test" },
    { words: "linkedin.com", account: "b@x.test" },
  ]);
  // One mailbox for all: no account on a line.
  const one = scheduleData(
    engine({
      trigger: {
        kind: "email",
        sources: [
          { from: "arc.dev", account: "a@x.test" },
          { subject: "job", account: "a@x.test" },
        ],
      },
    }),
    { routes: [] },
  );
  assert.deepEqual(one.trigger.sources, [{ words: "arc.dev" }, { words: "Anyone about “job”" }]);
  // One source stays as it was.
  assert.equal(
    scheduleData(engine({ trigger: { kind: "email", from: "arc.dev", account: "a@x.test" } }), {
      routes: [],
    }).trigger.sources,
    undefined,
  );
});

test("the page shows the model and the effort, Default when none is set, and each source on its own line", async () => {
  const none = scheduleData(engine(), { routes: [] });
  assert.equal(none.effort, "Default");
  const set = scheduleData(engine({ effort: "high" }), { routes: [] });
  assert.match(set.effort, /High/i);
  const view = await dom.mount(h(SchedulePage, { schedule: none }));
  assert.equal(doc.querySelectorAll(".sc-fact-list li").length, 3);
  assert.match(doc.querySelector(".sc-facts").textContent, /Automatic · Default/);
  assert.equal(doc.querySelector(".sc-page").getAttribute("data-fill"), "true");
  // The runs are no longer on the page.
  assert.equal(doc.querySelector(".sc-runs"), null);
  await view.unmount();
});

test("the Runs pane deletes a finished, failed or missed run after asking, and a run that works has no Delete", async () => {
  const asked = [];
  const runs = [
    run("w", "working"),
    run("q", "waiting"),
    run("d", "done", { chatId: "c1" }),
    run("f", "failed", { chatId: "c2" }),
    run("m", "missed", { chatId: null }),
  ];
  const view = await dom.mount(h(RunsPane, { runs, onDeleteRun: (r) => asked.push(r.id) }));
  const rows = [...doc.querySelectorAll(".sc-run")];
  assert.deepEqual(
    rows.map((row) => Boolean(row.querySelector('[aria-label="Delete run"]'))),
    [false, false, true, true, true],
  );
  await click(rows[2].querySelector('[aria-label="Delete run"]'));
  await click(rows[4].querySelector('[aria-label="Delete run"]'));
  assert.deepEqual(asked, ["d", "m"]);
  await view.unmount();
  // No handler, no Delete anywhere.
  const bare = await dom.mount(h(RunsPane, { runs }));
  assert.equal(doc.querySelectorAll('[aria-label="Delete run"]').length, 0);
  await bare.unmount();
});

test("the Runs pane says when there are none, and the confirmation says what goes", async () => {
  const view = await dom.mount(h(RunsPane, { runs: [], enabled: true, next: "Today 18:00" }));
  assert.match(doc.body.textContent, /No runs yet\. The first is Today 18:00\./);
  await view.unmount();
  assert.deepEqual(deleteRunText(run("d", "done", { chatId: "c1" })), {
    title: "Delete the Mon 09:00 run?",
    body: "Its chat is deleted too. This can’t be undone.",
  });
  assert.equal(
    deleteRunText(run("m", "missed", { chatId: null })).body,
    "It leaves the list. This can’t be undone.",
  );
});

test("Run Now's button says it is looking for mail, and is off while it does", async () => {
  const email = scheduleData(engine(), { routes: [] });
  const view = await dom.mount(h(SchedulePage, { schedule: email, looking: true }));
  const button = [...doc.querySelectorAll("button")].find((b) =>
    /Looking for mail/.test(b.textContent),
  );
  assert.ok(button);
  assert.equal(button.disabled, true);
  await view.rerender(h(SchedulePage, { schedule: email }));
  const rest = [...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Run Now");
  assert.equal(rest.disabled, false);
  assert.equal(rest.title, "Runs once with the latest matching email");
  await view.unmount();
});

test("a schedule's chat before the first message has no starting questions", async () => {
  const view = await dom.mount(h(ScheduleChatEmpty));
  assert.match(doc.body.textContent, /Ask about its runs, or how to change it\./);
  assert.equal(doc.querySelectorAll("button").length, 0);
  await view.unmount();
});

test("Delete on a run asks first: Cancel deletes nothing, Delete deletes that run, and a refusal is shown", async () => {
  const removed = [];
  let refuse = false;
  const schedule = engine({ id: "s9", next: null });
  const runs = [
    {
      id: "r1",
      scheduleId: "s9",
      state: "done",
      cause: "now",
      chatId: "c1",
      startedAt: "2026-12-08T09:00:00Z",
      endedAt: "2026-12-08T09:01:00Z",
      dueAt: "2026-12-08T09:00:00Z",
    },
    {
      id: "r2",
      scheduleId: "s9",
      state: "working",
      cause: "now",
      chatId: "c2",
      startedAt: "2026-12-08T09:05:00Z",
      dueAt: "2026-12-08T09:05:00Z",
    },
  ];
  dom.win.jai = {
    schedules: {
      list: async () => ({ schedules: [], notices: {} }),
      get: async () => ({ schedule, runs }),
      onChange: () => () => {},
      removeRun: async (id) => {
        if (refuse) throw new Error("Stop the run first.");
        removed.push(id);
      },
    },
  };
  const view = await dom.mount(
    h(ScheduleRunsHost, { scheduleId: "s9", onOpenChat: () => {}, onAskRun: () => {} }),
  );
  await dom.settle(20);
  const trash = () => [...doc.querySelectorAll('[aria-label="Delete run"]')];
  // Only the finished run has one.
  assert.equal(trash().length, 1);
  await click(trash()[0]);
  await dom.settle(20);
  assert.match(doc.body.textContent, /Its chat is deleted too/);
  assert.deepEqual(removed, []);
  await click([...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Cancel"));
  await dom.settle(20);
  assert.deepEqual(removed, []);
  await click(trash()[0]);
  await dom.settle(20);
  await click([...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Delete"));
  await dom.settle(20);
  assert.deepEqual(removed, ["r1"]);
  refuse = true;
  await click(trash()[0]);
  await dom.settle(20);
  await click([...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === "Delete"));
  await dom.settle(20);
  assert.match(doc.querySelector('[role="alert"]').textContent, /Stop the run first/);
  await view.unmount();
});

test("a run from Run Now says whose email it used, and one with none says only Run Now", () => {
  const base = {
    id: "r",
    chatId: "c",
    state: "done",
    dueAt: "2026-12-15T09:00:00Z",
    startedAt: "2026-12-15T09:00:00Z",
  };
  const schedule = { words: "Email from toptal.com" };
  assert.equal(
    runData(
      { ...base, cause: "now", email: { from: "Toptal <a@toptal.com>", subject: "New job" } },
      schedule,
    ).cause,
    "Run Now · Toptal <a@toptal.com>: “New job”",
  );
  assert.equal(runData({ ...base, cause: "now" }, schedule).cause, "Run Now");
  assert.match(
    runData({ ...base, cause: "again", email: { from: "a", subject: "b" } }, schedule).cause,
    /^Run Again · a: “b”$/,
  );
});

test("the line under the title after a Run Now that found no email says why, and what to do", () => {
  const none = (looked, unreadable) => runNowNotice({ none: true, looked, unreadable }, "Hunter");
  assert.deepEqual(none(["Gmail"], []), {
    tone: "orange",
    text: "No email matches Hunter in the last 30 days, so Run Now had nothing to run with.",
    action: null,
  });
  assert.deepEqual(none(["Gmail"], [{ brand: "Outlook", connect: true }]), {
    tone: "orange",
    text: "No email matches in Gmail. Outlook needs you to connect again, so it wasn’t read.",
    action: "settings",
  });
  assert.deepEqual(none([], [{ brand: "Gmail", connect: true }]), {
    tone: "red",
    text: "Gmail needs you to connect again, so Run Now didn’t start.",
    action: "settings",
  });
  assert.deepEqual(none([], [{ brand: "Gmail", connect: false }]), {
    tone: "red",
    text: "Gmail couldn’t be read, so Run Now didn’t start. Check the connection and try again.",
    action: "retry",
  });
  assert.equal(none(["Gmail"], [{ brand: "Outlook", connect: false }]).action, "retry");
});
