import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The Planner's cards in the transcript as a person meets them (apps/desktop/renderer/src/mac/PlannerCards.tsx): each state the "Cards ·
// parts" sheet draws, from a fake of the main process's store. A card is asked for with the call's arguments and draws what comes back;
// it draws again when the store says it changed.
const { PlannerCards, PlannerCard, PlannerActionsContext } = await load("PlannerCards");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

const base = {
  zone: "Europe/Istanbul",
  today: "2026-12-11",
  none: false,
  offline: false,
  asOf: Date.parse("2026-12-11T11:20:00Z"),
  issues: [],
  calendars: [
    { id: "n@e.test|nick", name: "Nick", account: "n@e.test", provider: "google", readOnly: false },
    {
      id: "n@o.test|cal",
      name: "Calendar",
      account: "n@o.test",
      provider: "microsoft",
      readOnly: false,
    },
  ],
  events: [],
  todos: [],
};
const ev = (key, title, extra = {}) => ({
  key,
  title,
  day: "2026-12-11",
  days: 1,
  start: 9 * 60,
  end: 10 * 60,
  calendar: "n@e.test|nick",
  account: "n@e.test",
  place: "",
  recurring: false,
  hasOthers: false,
  organizer: true,
  response: "organizer",
  locked: null,
  ...extra,
});
const todo = (key, title, extra = {}) => ({
  key,
  title,
  due: "",
  list: "My Tasks",
  account: "n@e.test",
  done: false,
  shared: false,
  group: "none",
  ...extra,
});
const day = (extra = {}) => ({
  ...base,
  kind: "day",
  from: "2026-12-11",
  to: "2026-12-11",
  ...extra,
});

/** A fake main process: `answer(tool, args)` per card, and a way to say the store changed. */
function fake(answer) {
  const asked = [];
  const listeners = new Set();
  const connected = [];
  dom.win.jai = {
    planner: {
      card: async (tool, args) => {
        asked.push([tool, args]);
        return typeof answer === "function" ? answer(tool, args, asked.length) : answer;
      },
      onChange: (cb) => (listeners.add(cb), () => listeners.delete(cb)),
    },
    accounts: { connect: async (provider) => connected.push(provider) },
  };
  return { asked, changed: () => [...listeners].forEach((cb) => cb()), listeners, connected };
}
const mountCard = (tool, args, actions = {}) =>
  dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      { value: actions },
      React.createElement(PlannerCard, { tool, args }),
    ),
  );
const text = () => doc.body.textContent;
const buttons = (label) => [...doc.querySelectorAll(`button[aria-label="${label}"]`)];

test("a Day card: Today with its date, events by time, then the todos; without editing Add is disabled, Open in Calendar is live", async () => {
  const f = fake(
    day({
      events: [ev("b", "Dentist", { start: 14 * 60, end: 15 * 60 }), ev("a", "Standup")],
      todos: [todo("t1", "Call the registrar", { due: "2026-12-10", group: "overdue" })],
    }),
  );
  const view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.deepEqual(f.asked, [["calendar_read", { from: "2026-12-11", to: "2026-12-11" }]]);
  assert.equal(doc.querySelector(".sc-card-title").textContent, "Today");
  assert.match(doc.querySelector(".pl-card-sub").textContent, /Friday, Dec 11/);
  assert.deepEqual(
    [...doc.querySelectorAll(".pl-agenda-title")].map((e) => e.textContent),
    ["Standup", "Dentist"],
  );
  assert.equal(doc.querySelector(".pl-agenda-time").textContent, "09:00–10:00");
  assert.match(doc.querySelector(".pl-todo-main").textContent, /Call the registrar/);
  assert.match(doc.querySelector(".pl-todo-meta").textContent, /Dec 10 · My Tasks · n@e\.test/);
  assert.equal(buttons("Add here")[0].disabled, true);
  assert.match(buttons("Add here")[0].title, /isn’t available here/);
  assert.equal(buttons("Open in Calendar")[0].disabled, false);
  // A todo can't be ticked yet.
  const check = doc.querySelector(".pl-check");
  assert.equal(check.getAttribute("aria-disabled"), "true");
  assert.match(check.title, /Ticking a todo/);
  await view.unmount();
});

test("a Day card lists the three latest overdue todos and counts the rest", async () => {
  fake(
    day({
      todos: [1, 2, 3, 4, 5].map((n) =>
        todo(`t${n}`, `Backlog ${n}`, { due: `2026-12-0${n}`, group: "overdue" }),
      ),
    }),
  );
  const view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  const shown = [...doc.querySelectorAll(".pl-todo-main")].map((e) => e.textContent);
  assert.equal(shown.length, 3);
  assert.ok(shown.every((t) => !/Backlog [12]\b/.test(t)));
  assert.match(doc.querySelector(".pl-agenda").textContent, /\+2 more overdue/);
  await view.unmount();
});

test("a Day card with nothing on it says so, and another day is named by its weekday", async () => {
  fake(day({ from: "2026-12-12", to: "2026-12-12", events: [] }));
  const view = await mountCard("calendar_read", { from: "2026-12-12", to: "2026-12-12" });
  await settle(10);
  assert.equal(doc.querySelector(".sc-card-title").textContent, "Saturday");
  assert.equal(doc.querySelector(".pl-empty").textContent, "Nothing on Saturday.");
  await view.unmount();
});

test("loading: placeholders until the first answer, then the card", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  fake(async () => (await gate, day({ events: [ev("a", "Standup")] })));
  const view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(5);
  assert.ok(doc.querySelector('[aria-busy="true"]'));
  assert.equal(doc.querySelectorAll(".pl-skeleton-row").length, 3);
  release();
  await settle(10);
  assert.ok(!doc.querySelector('[aria-busy="true"]'));
  assert.equal(doc.querySelector(".pl-agenda-title").textContent, "Standup");
  await view.unmount();
});

test("offline: the card from the cache says when it was as it was; a window never saved says that", async () => {
  fake(
    day({
      offline: true,
      events: [ev("a", "Standup")],
      issues: [
        {
          account: "n@o.test",
          provider: "microsoft",
          kind: "offline",
          message: "Couldn’t reach n@o.test.",
        },
      ],
    }),
  );
  let view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.equal(
    doc.querySelector(".pl-card-note").textContent,
    "Offline. Shown as it was at 14:20.",
  );
  assert.equal(doc.querySelector(".pl-agenda-title").textContent, "Standup");
  await view.unmount();
  fake({
    ...base,
    kind: "span",
    from: "2026-12-21",
    to: "2026-12-27",
    issues: [{ account: "n@o.test", provider: "microsoft", kind: "not-saved", message: "x" }],
  });
  view = await mountCard("calendar_read", { from: "2026-12-21", to: "2026-12-27" });
  await settle(10);
  assert.equal(
    doc.querySelector(".pl-card-note").textContent,
    "Offline, and this week was never saved. Reconnect to load it.",
  );
  assert.equal(doc.querySelectorAll(".pl-weekcard-day").length, 7);
  assert.deepEqual(
    [...doc.querySelectorAll(".pl-weekcard-name")].map((n) => n.textContent).slice(0, 2),
    ["Mon21", "Tue22"],
  );
  assert.ok(!doc.querySelector(".pl-card-note button"), "nothing to sign in to");
  await view.unmount();
});

test("a read that failed: the other accounts' events stay, and Sign in again goes to the account's provider", async () => {
  const f = fake(
    day({
      events: [ev("m", "Arc interview", { calendar: "n@o.test|cal", account: "n@o.test" })],
      issues: [
        {
          account: "n@e.test",
          provider: "google",
          kind: "signed-out",
          message: "Couldn’t read n@e.test: it is signed out.",
        },
        {
          account: "n@x.test",
          provider: "microsoft",
          kind: "failed",
          message: "Couldn’t read n@x.test.",
        },
      ],
    }),
  );
  const view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.equal(doc.querySelector(".pl-agenda-title").textContent, "Arc interview");
  const notes = [...doc.querySelectorAll(".pl-card-note")];
  assert.equal(notes.length, 2);
  assert.match(notes[0].textContent, /it is signed out\./);
  assert.equal(notes[0].dataset.toneNote, "error");
  assert.equal(notes[1].querySelector("button"), null);
  await click(notes[0].querySelector("button"));
  assert.deepEqual(f.connected, ["google"]);
  await view.unmount();
});

test("nothing connected points to Settings, through the page's own way", async () => {
  fake(day({ none: true }));
  let opened = 0;
  const view = await mountCard(
    "calendar_read",
    { from: "2026-12-11", to: "2026-12-11" },
    { openAccounts: () => opened++ },
  );
  await settle(10);
  assert.match(doc.querySelector(".pl-card-note").textContent, /No account is connected/);
  await click(doc.querySelector(".pl-card-note button"));
  assert.equal(opened, 1);
  await view.unmount();
});

test("a Week card: seven days, today marked, an event's button opens it under the card with why it is read-only", async () => {
  fake({
    ...base,
    kind: "span",
    from: "2026-12-07",
    to: "2026-12-13",
    events: [
      ev("m", "Review", {
        day: "2026-12-11",
        hasOthers: true,
        organizer: false,
        response: "accepted",
        locked: "others",
      }),
      ev("g", "Gym", { day: "2026-12-12", start: 8 * 60, end: 9 * 60 }),
    ],
  });
  const view = await mountCard("calendar_read", { from: "2026-12-07", to: "2026-12-13" });
  await settle(10);
  assert.equal(doc.querySelector(".sc-card-title").textContent, "Dec 7 – Dec 13");
  assert.equal(doc.querySelectorAll(".pl-weekcard-day").length, 7);
  assert.equal(doc.querySelectorAll(".pl-weekcard-day[data-today]").length, 1);
  assert.equal(
    doc.querySelector(".pl-weekcard-day[data-today] .pl-weekcard-name").textContent,
    "Fri11",
  );
  assert.equal(buttons("Open in Calendar")[0].disabled, false);
  const review = [...doc.querySelectorAll(".pl-weekcard-ev")].find((b) =>
    /Review/.test(b.textContent),
  );
  await click(review);
  const opened = doc.querySelector(".pl-eventcard");
  assert.ok(opened);
  assert.match(opened.textContent, /Has other people on it, so JAI doesn’t change it\./);
  assert.equal(opened.querySelector(".sc-card-actions").textContent.includes("Edit"), false);
  assert.equal(
    opened.querySelector(".pl-facts").textContent.includes("@"),
    true,
    "the account is named",
  );
  await view.unmount();
});

test("an Event card: your own can be edited, disabled where nothing can write; one with others is read-only; one you don't organize says why", async () => {
  const cases = [
    ["own", ev("a", "Gym"), true, ""],
    [
      "others",
      ev("m", "Review", { hasOthers: true, locked: "others" }),
      false,
      /other people on it/,
    ],
    [
      "not organizer",
      ev("i", "Invitation", { organizer: false, locked: "organizer", response: "none" }),
      false,
      /You don’t organize this event/,
    ],
    ["calendar", ev("r", "Holiday", { locked: "calendar" }), false, /This calendar is read-only\./],
  ];
  for (const [name, event, editable, note] of cases) {
    fake({ ...day({ events: [event] }), kind: "event", event: event.key });
    const view = await mountCard("calendar_read", {
      from: "2026-12-11",
      to: "2026-12-11",
      event: event.key,
    });
    await settle(10);
    const actions = doc.querySelector(".sc-card-actions").textContent;
    assert.equal(actions.includes("Edit"), editable, name);
    assert.equal(actions.includes("Delete"), editable, name);
    assert.ok(actions.includes("Ask about it"), name);
    if (note) assert.match(doc.querySelector(".pl-pop-note").textContent, note, name);
    else assert.equal(doc.querySelector(".pl-pop-note"), null, name);
    // Nothing here can write (no PlannerEditing): a title says why.
    for (const b of doc.querySelectorAll(".sc-card-actions button")) {
      assert.equal(b.disabled, true, `${name} ${b.textContent}`);
      assert.match(b.title, /isn’t available here/);
    }
    assert.match(doc.querySelector(".pl-facts").textContent, /Friday, Dec 11 · 09:00–10:00/);
    await view.unmount();
  }
});

test("an Event card for an event deleted since: struck through with what it was, and nothing to do", async () => {
  let gone = false;
  const f = fake(() =>
    gone
      ? { ...day({ events: [] }), kind: "event", event: "a", gone: true }
      : { ...day({ events: [ev("a", "Gym")] }), kind: "event", event: "a", gone: false },
  );
  const view = await mountCard("calendar_read", {
    from: "2026-12-11",
    to: "2026-12-11",
    event: "a",
  });
  await settle(10);
  assert.ok(!doc.querySelector(".pl-eventcard").dataset.gone);
  gone = true;
  f.changed();
  await settle(10);
  const card = doc.querySelector(".pl-eventcard");
  assert.equal(card.dataset.gone, "true");
  assert.equal(
    card.querySelector(".sc-card-title").textContent,
    "Gym",
    "it still says which event it was",
  );
  assert.match(card.textContent, /This event was deleted since\./);
  assert.equal(card.querySelector(".sc-card-actions").textContent.includes("Edit"), false);
  await view.unmount();
});

test("a Todos card: the open count, shared ones, ticking and adding disabled with why, no list named in the add row", async () => {
  fake({
    ...base,
    kind: "todos",
    from: "2026-12-11",
    to: "2026-12-11",
    todos: [
      todo("a", "Pay rent", { due: "2026-12-10", group: "overdue" }),
      todo("b", "Done thing", { done: true }),
      todo("c", "Plan", {}),
    ],
  });
  const view = await mountCard("todo_read", { from: "2026-12-11" });
  await settle(10);
  assert.equal(doc.querySelector(".sc-card-title").textContent, "Todos");
  assert.equal(doc.querySelector(".pl-card-sub").textContent, "2 open");
  assert.equal(doc.querySelectorAll(".pl-todo").length, 3);
  assert.equal(doc.querySelectorAll(".pl-todo[data-done]").length, 1);
  assert.ok(
    [...doc.querySelectorAll(".pl-check")]
      .filter((c) => c.tagName === "BUTTON")
      .every((c) => c.getAttribute("aria-disabled") === "true"),
  );
  assert.match(doc.querySelector(".pl-todo-add[data-pending]").title, /isn’t available here/);
  assert.equal(doc.querySelector(".pl-todo-add-list"), null);
  await view.unmount();
});

test("an Event card's Open in Calendar opens its day; a Todos card's Open in Todos opens the pane", async () => {
  const opened = [];
  const actions = {
    openFull: (view, at) => opened.push([view, at]),
    openTodos: () => opened.push(["todos"]),
  };
  fake({ ...day({ events: [ev("a", "Gym", { day: "2026-12-14" })] }), kind: "event", event: "a" });
  let view = await mountCard(
    "calendar_read",
    { from: "2026-12-14", to: "2026-12-14", event: "a" },
    actions,
  );
  await settle(10);
  await click(buttons("Open in Calendar")[0]);
  await view.unmount();
  for (const args of [{ todo: "t" }, {}]) {
    fake({
      ...base,
      kind: "todos",
      from: "2026-12-11",
      to: "2026-12-11",
      todos: [todo("t", "Pay", { due: "2026-12-20" })],
    });
    view = await mountCard("todo_read", args, actions);
    await settle(10);
    await click(buttons("Open in Todos")[0]);
    await view.unmount();
  }
  assert.deepEqual(opened, [["day", "2026-12-14"], ["todos"], ["todos"]]);
});

test("a card draws again when the store changes, keeps what it has while it reads, and stops listening when it goes", async () => {
  let n = 0;
  const f = fake(() => day({ events: [ev("a", n++ ? "Standup moved" : "Standup")] }));
  const view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.equal(doc.querySelector(".pl-agenda-title").textContent, "Standup");
  assert.equal(f.listeners.size, 1);
  f.changed();
  await settle(10);
  assert.equal(doc.querySelector(".pl-agenda-title").textContent, "Standup moved");
  assert.equal(f.asked.length, 2);
  // The page's refresh (on focus, every few minutes) reads again too.
  await dom.run(() => dom.win.dispatchEvent(new dom.win.CustomEvent("jai:planner-refresh")));
  await settle(10);
  assert.equal(f.asked.length, 3);
  await view.unmount();
  assert.equal(f.listeners.size, 0);
  await dom.run(() => dom.win.dispatchEvent(new dom.win.CustomEvent("jai:planner-refresh")));
  assert.equal(f.asked.length, 3, "nothing listens once the card is gone");
});

test("a read that fails with nothing to show says so in a card; a build without the Planner says it too", async () => {
  fake(async () => {
    throw new Error("boom");
  });
  let view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.match(text(), /Couldn’t read your calendar\./);
  await view.unmount();
  delete dom.win.jai;
  view = await mountCard("calendar_read", { from: "2026-12-11", to: "2026-12-11" });
  await settle(10);
  assert.match(text(), /Couldn’t read your calendar\./);
  await view.unmount();
});

test("the cards of a message are those of its completed reads, in order; a call with no card draws none", async () => {
  fake((tool) =>
    tool === "todo_read"
      ? { ...base, kind: "todos", from: "2026-12-11", to: "2026-12-11", todos: [] }
      : day({ events: [ev("a", "Standup")] }),
  );
  const entries = [
    {
      id: "1",
      messageId: "m",
      name: "calendar_read",
      status: "complete",
      plannerCard: { tool: "calendar_read", arguments: { from: "2026-12-11", to: "2026-12-11" } },
    },
    { id: "2", messageId: "m", name: "bash", status: "complete" },
    {
      id: "3",
      messageId: "m",
      name: "todo_read",
      status: "complete",
      plannerCard: { tool: "todo_read", arguments: {} },
    },
  ];
  const view = await dom.mount(React.createElement(PlannerCards, { entries }));
  await settle(10);
  assert.deepEqual(
    [...doc.querySelectorAll(".sc-card-title")].map((t) => t.textContent),
    ["Today", "Todos"],
  );
  await view.unmount();
  const none = await dom.mount(React.createElement(PlannerCards, { entries: [entries[1]] }));
  assert.equal(doc.querySelector(".pl-cards"), null);
  await none.unmount();
});

test("a Week card moves a week at a time and asks for that week; the other cards keep theirs", async () => {
  const f = fake((_tool, args) => ({
    ...base,
    kind: "span",
    from: args.from,
    to: args.to,
    events: [],
  }));
  const view = await mountCard("calendar_read", { from: "2026-12-07", to: "2026-12-13" });
  await settle(10);
  await click(buttons("Next week")[0]);
  await settle(10);
  assert.deepEqual(f.asked.at(-1), ["calendar_read", { from: "2026-12-14", to: "2026-12-20" }]);
  assert.equal(doc.querySelector(".sc-card-title").textContent, "Dec 14 – Dec 20");
  await click(buttons("Previous week")[0]);
  await click(buttons("Previous week")[0]);
  await settle(10);
  assert.deepEqual(f.asked.at(-1), ["calendar_read", { from: "2026-11-30", to: "2026-12-06" }]);
  await view.unmount();
});
