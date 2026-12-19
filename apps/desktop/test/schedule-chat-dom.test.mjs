import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// A schedule's own chat (docs/design/schedule-chat.md), the parts a person meets: Ask on a run, a change card that says what changes, the
// empty chat's questions, and a run named in a reply that opens its chat.
const {
  RunRow,
  ScheduleCard,
  ScheduleChatEmpty,
  ScheduleCardEntry,
  ChatMarkdown,
  OpenChatContext,
} = await load("Schedules", "SchedulesHost", "ChatTranscript", "LinkMenu");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const { click, settle } = dom;

const run = (state, chatId = "c1") => ({
  id: "r1",
  chatId,
  when: "Thu 09:00",
  cause: "Weekdays at 09:00",
  state,
  seconds: 12,
});
const brief = {
  id: "s1",
  name: "Morning brief",
  trigger: { kind: "time", words: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
  enabled: true,
  task: "Sum up yesterday.",
  model: "Claude Opus 5.5 · High",
  folder: "~/Projects/jai",
};

test("Ask on a run calls the schedule's chat; a failed run is marked so it always shows", async () => {
  const asked = [];
  const view = await dom.mount(
    h("div", null, [
      h(RunRow, { key: "a", run: run("done"), onAsk: () => asked.push("done") }),
      h(RunRow, { key: "b", run: run("failed"), onAsk: () => asked.push("failed") }),
      h(RunRow, { key: "c", run: run("done") }),
    ]),
  );
  const asks = view.container.querySelectorAll('[aria-label="Ask about this run"]');
  assert.equal(asks.length, 2, "only where the page gives Ask");
  await click(asks[1]);
  assert.deepEqual(asked, ["failed"]);
  assert.equal(view.container.querySelectorAll(".sc-run")[1].dataset.state, "failed");
  await view.unmount();
});

test("a change card lists each field as it was and as it will be, without the old facts above", async () => {
  const view = await dom.mount(
    h(ScheduleCard, {
      schedule: brief,
      action: "change",
      state: "asking",
      changes: [{ label: "Starts", was: "Weekdays at 09:00", now: "Weekdays at 08:30" }],
    }),
  );
  const row = view.container.querySelector(".sc-card-changes");
  assert.equal(row.querySelector("dt").textContent, "Starts");
  assert.equal(row.querySelector("s").textContent, "Weekdays at 09:00");
  assert.match(row.querySelector("dd").textContent, /Weekdays at 08:30$/);
  assert.equal(view.container.querySelector(".sc-card-meta"), null);
  assert.ok(view.container.textContent.includes("Save Change"));
  await view.unmount();
});

test("an engine card's model change is shown by the model's name", async () => {
  const card = {
    proposalId: "p1",
    decisionId: "d1",
    action: "change",
    state: "done",
    scheduleId: "s1",
    name: "Morning brief",
    words: "Weekdays at 09:00",
    task: "Sum up yesterday.",
    route: "automatic",
    folder: null,
    wake: false,
    enabled: true,
    changes: [{ label: "Model", was: "test:fixture", now: "automatic" }],
  };
  const view = await dom.mount(
    h(ScheduleCardEntry, { card, routes: [], onOpenSchedule: () => {} }),
  );
  const dd = view.container.querySelector(".sc-card-changes dd");
  assert.equal(dd.querySelector("s").textContent, "fixture");
  assert.match(dd.textContent, /Automatic$/);
  await view.unmount();
});

test("a run named in a reply opens its chat in the app; any other jai: address is not a link", async () => {
  const opened = [];
  const id = "0f8f1c2a-1b2c-4d5e-8f9a-0b1c2d3e4f50";
  const view = await dom.mount(
    h(
      OpenChatContext.Provider,
      { value: (chatId) => opened.push(chatId) },
      h(ChatMarkdown, {
        content: `It failed on [Thu 09:00](jai:chat/${id}); see [this](jai:settings).`,
      }),
    ),
  );
  await settle();
  const links = view.container.querySelectorAll("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, "Thu 09:00");
  await click(links[0]);
  assert.deepEqual(opened, [id]);
  await view.unmount();
});
