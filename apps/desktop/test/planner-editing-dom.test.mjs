import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { parseRefs } from "@jai/plugin-api/refs";
import { load } from "./fixtures/renderer-load.mjs";

// What the user changes in the Planner (PlannerEditing.tsx, PlannerCards.tsx) as they meet it: the editor, the question before a
// delete, ticking and adding todos, answering, Ask about it, and the change cards with Undo and Apply.
// One bundle, so both share the context.
const {
  PlannerEditing,
  PlannerCard,
  PlannerChanges,
  PlannerActionsContext,
  TodosPaneHost,
  changeCardOf,
  PLANNER_REFRESH,
} = await load("PlannerEditing", "PlannerCards", "PlannerPanesHost");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

const event = (extra = {}) => ({
  key: "e1",
  title: "Gym",
  day: "2026-12-11",
  days: 1,
  start: 540,
  end: 600,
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
const card = (kind, extra = {}) => ({
  kind,
  from: "2026-12-11",
  to: "2026-12-11",
  zone: "Europe/Istanbul",
  today: "2026-12-11",
  none: false,
  offline: false,
  asOf: 0,
  issues: [],
  calendars: [
    { id: "n@e.test|nick", name: "Nick", account: "n@e.test", provider: "google", readOnly: false },
  ],
  events: [],
  todos: [],
  ...extra,
});

function fake(data, { refuse } = {}) {
  const writes = [];
  const asks = [];
  dom.win.jai = {
    planner: {
      card: async () => data,
      onChange: () => () => {},
      write: async (tool, args) => {
        writes.push([tool, args]);
        return refuse ? { ok: false, message: refuse } : { ok: true };
      },
      item: async (key) => ({
        ok: true,
        event: {
          key,
          title: "Gym",
          place: "Hall",
          notes: "",
          allDay: false,
          date: "2026-12-11",
          lastDate: "2026-12-11",
          start: "09:00",
          end: "10:00",
          account: "n@e.test",
          calendar: "Nick",
          recurring: true,
        },
      }),
      choices: async () => ({
        calendars: [{ account: "n@e.test", name: "Nick", primary: true }],
        lists: [{ account: "n@e.test", name: "My Tasks", primary: true }],
      }),
    },
  };
  return { writes, asks };
}

const mount = async (f, args, tool = "calendar_read") => {
  const view = await dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      { value: {} },
      React.createElement(
        PlannerEditing,
        { onAsk: (item, chatId) => f.asks.push([item, chatId]) },
        React.createElement(PlannerCard, { tool, args }),
      ),
    ),
  );
  await settle(10);
  return view;
};
const button = (name) =>
  [...doc.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === name || b.getAttribute("aria-label") === name,
  );
const type = async (field, value) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
  await React.act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new dom.win.Event("input", { bubbles: true }));
  });
};
const eventCard = () => card("event", { events: [event()], event: "e1" });
const args = { from: "2026-12-11", to: "2026-12-11", event: "e1" };

test("Edit opens the event, Save sends only what changed, and a refusal keeps what was typed", async () => {
  const f = fake(eventCard(), { refuse: "That calendar is read-only here." });
  const view = await mount(f, args);
  await click(button("Edit"));
  await settle(10);
  const form = doc.querySelector(".pl-editor");
  assert.match(form.textContent, /Edit Event/);
  assert.match(form.textContent, /Only this one of the repeating events changes/);
  assert.ok(!/People|Guests/.test(form.textContent));
  const title = form.querySelector('input[maxlength="200"]');
  assert.equal(title.value, "Gym");
  await type(title, "Swim");
  await click(button("Save"));
  await settle(10);
  assert.deepEqual(f.writes, [["calendar_change", { event: "e1", title: "Swim" }]]);
  assert.match(doc.querySelector(".pl-editor [role=alert]").textContent, /read-only here/);
  assert.equal(doc.querySelector('.pl-editor input[maxlength="200"]').value, "Swim");
  await view.unmount();
});

test("Delete asks first, naming the account, and writes only on Delete", async () => {
  const f = fake(eventCard());
  const view = await mount(f, args);
  await click(button("Delete"));
  await settle(10);
  assert.match(doc.body.textContent, /Delete “Gym”\?/);
  assert.match(doc.body.textContent, /removed from n@e\.test\. No one is told/);
  await click(button("Cancel"));
  await settle(10);
  assert.deepEqual(f.writes, []);
  await click(button("Delete"));
  await settle(10);
  await click(doc.querySelector('[data-slot="alert-dialog-action"]'));
  await settle(10);
  assert.deepEqual(f.writes, [["calendar_delete", { event: "e1" }]]);
  await view.unmount();
});

test("the delete question is an alert dialog that Escape closes, and stays open and says why while it can't be done", async () => {
  const f = fake(eventCard());
  let answer;
  dom.win.jai.planner.write = () => new Promise((resolve) => (answer = resolve));
  const view = await mount(f, args);
  const asked = () => doc.querySelector('[role="alertdialog"]');
  await click(button("Delete"));
  await settle(10);
  // ⌘Z and the page's Escape look for this role before they act (overlays.ts).
  assert.ok(asked());
  await React.act(async () => {
    doc.activeElement.dispatchEvent(
      new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await settle(10);
  assert.equal(asked(), null, "Escape closes it, and deletes nothing");
  assert.equal(answer, undefined);
  await click(button("Delete"));
  await settle(10);
  const action = () => doc.querySelector('[data-slot="alert-dialog-action"]');
  await click(action());
  await settle(10);
  assert.ok(asked(), "open while it is being done");
  assert.equal(action().disabled, true);
  await React.act(async () => answer({ ok: false, message: "That calendar is read-only here." }));
  await settle(10);
  assert.match(asked().querySelector('[role="alert"]').textContent, /read-only here/);
  assert.equal(action().disabled, false);
  await view.unmount();
});

test("Ask about it hands the event to the chat as a ref: its key, day, name and when", async () => {
  const f = fake(eventCard());
  const view = await mount(f, args);
  await click(button("Ask about it"));
  const [[item]] = f.asks;
  assert.deepEqual(
    [item.kind, item.key, item.day, item.title],
    ["event", "e1", "2026-12-11", "Gym"],
  );
  assert.match(item.meta, /09:00–10:00 · n@e\.test/);
  await view.unmount();
});

test("Add on a day card opens a new event on that day, and Add creates it in the chosen calendar", async () => {
  const f = fake(card("day", { events: [event()] }));
  const view = await mount(f, { from: "2026-12-11", to: "2026-12-11" });
  await click(button("Add here"));
  await settle(10);
  await type(doc.querySelector('.pl-editor input[maxlength="200"]'), "Dentist");
  await click(button("Add"));
  await settle(10);
  assert.deepEqual(f.writes, [
    [
      "calendar_create",
      {
        title: "Dentist",
        date: "2026-12-11",
        start: "09:00",
        end: "10:00",
        account: "n@e.test",
        calendar: "Nick",
      },
    ],
  ]);
  await view.unmount();
});

test("a todo is ticked and added from its card; a shared one can't be ticked", async () => {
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
  const f = fake(
    card("todos", {
      todos: [
        todo("t1", "Pay"),
        todo("t2", "Ours", { shared: true }),
        todo("reminder", "Library", { readOnly: "reminders" }),
      ],
    }),
  );
  const view = await mount(f, {}, "todo_read");
  const [first, second, reminder] = doc.querySelectorAll(".pl-check");
  assert.equal(second.getAttribute("aria-disabled"), "true");
  assert.equal(reminder.getAttribute("aria-disabled"), "true");
  await click(second);
  await click(reminder);
  assert.deepEqual(f.writes, []);
  await click(first);
  await settle(5);
  assert.match(doc.body.textContent, /Marked done: Pay/);
  assert.doesNotMatch(doc.body.textContent, /Nothing changed/);
  assert.equal(button("Undo"), undefined);
  const input = doc.querySelector(".pl-todo-add-input");
  await type(input, "Buy milk");
  await React.act(async () => {
    input.form.dispatchEvent(new dom.win.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle(10);
  assert.deepEqual(f.writes, [
    ["todo_change", { todo: "t1", done: true }],
    ["todo_create", { title: "Buy milk", account: "n@e.test", list: "My Tasks" }],
  ]);
  assert.equal(input.value, "");
  await click(button("Add Pay to Chat"));
  assert.equal(f.asks[0][0].kind, "todo");
  await view.unmount();
});

const change = (extra = {}) => ({
  v: 1,
  action: "change",
  kind: "event",
  provider: "google",
  account: "n@e.test",
  container: "nick",
  containerName: "Nick",
  id: "x",
  key: "e1",
  title: "Gym",
  day: "2026-12-11",
  zone: "Europe/Istanbul",
  before: { start: "09:00", end: "10:00" },
  after: { start: "17:00", end: "18:00" },
  state: "done",
  undoable: true,
  ...extra,
});

test("a change card shows was and now with Undo; one that asks has Apply and Don't Apply; a refused one says why", async () => {
  const undone = [];
  const answered = [];
  dom.win.jai = {
    planner: { undo: async (chatId, callId) => undone.push([chatId, callId]) },
    answerDecision: async (id, option) => answered.push([id, option]),
  };
  const entries = [
    { id: "a", plannerChange: { change: change() } },
    { id: "b", plannerChange: { change: change({ state: "asking" }), decisionId: "d1" } },
    {
      id: "c",
      plannerChange: {
        change: change({ state: "refused", reason: "Other people are on this event." }),
      },
    },
    {
      id: "d",
      plannerChange: {
        change: change({ action: "answer", answer: "accept", undoable: false, before: undefined }),
      },
    },
  ];
  const view = await dom.mount(React.createElement(PlannerChanges, { entries, chatId: "chat" }));
  assert.equal(doc.querySelectorAll(".pl-change-list").length, 1, "one card for the reply");
  const [done, asking, refused, answer] = doc.querySelectorAll(".pl-change");
  assert.match(done.textContent, /ChangedGym.*09:00.*17:00.*n@e\.test/);
  await click(rowButton(done, "Undo"));
  assert.deepEqual(undone, [["chat", "a"]]);
  assert.match(asking.textContent, /ChangeGym\?/);
  const [apply, decline] = asking.querySelectorAll('[data-slot="item-footer"] button');
  assert.deepEqual([apply.textContent, decline.textContent], ["Apply", "Don’t Apply"]);
  await click(apply);
  assert.deepEqual(answered, [["d1", 0]]);
  assert.match(refused.textContent, /Not changed.*Other people are on this event/);
  assert.equal(refused.querySelector("button"), null);
  assert.match(answer.textContent, /AcceptedGym.*The organizer isn’t told\. Can’t be undone/);
  assert.equal(answer.querySelector("button"), null);
  await view.unmount();
});

test("a deleted item's Undo says it makes it again as a new item", () => {
  const drawn = changeCardOf(
    change({
      action: "delete",
      before: { start: "09:00", end: "10:00", date: "2026-12-11" },
      after: undefined,
    }),
    "accent",
  );
  assert.equal(drawn.facts.length, 2);
  assert.match(drawn.facts[0], /09:00–10:00/);
  assert.equal(drawn.facts[1], "Nick");
  assert.equal(drawn.undoNote, "Undo makes it again as a new item");
});

test("a row dragged from a card carries a ref the engine accepts", async () => {
  const f = fake(card("day", { events: [event()] }));
  const view = await mount(f, { from: "2026-12-11", to: "2026-12-11" });
  const data = new Map();
  const drag = new dom.win.Event("dragstart", { bubbles: true });
  drag.dataTransfer = { setData: (type, value) => data.set(type, value) };
  await React.act(async () => {
    doc.querySelector(".pl-agenda-row[draggable], [draggable='true']").dispatchEvent(drag);
  });
  const item = JSON.parse(data.get("application/x-jai-planner-ref"));
  assert.equal(parseRefs([{ ...item, id: "r" }])[0].key, "e1");
  await view.unmount();
});

test("locked notes are shown but not editable, and Save never sends them", async () => {
  const f = fake(eventCard());
  const item = dom.win.jai.planner.item;
  dom.win.jai.planner.item = async (key) => {
    const out = await item(key);
    return { ok: true, event: { ...out.event, notes: "See the agenda", notesLocked: "Outlook" } };
  };
  const view = await mount(f, args);
  await click(button("Edit"));
  await settle(10);
  const form = doc.querySelector(".pl-editor");
  const notes = form.querySelector("textarea");
  assert.equal(notes.readOnly, true);
  assert.equal(notes.value, "See the agenda");
  assert.match(form.textContent, /Edit these notes in Outlook\./);
  await type(form.querySelector('input[maxlength="200"]'), "Swim");
  await click(button("Save"));
  await settle(10);
  assert.deepEqual(f.writes, [["calendar_change", { event: "e1", title: "Swim" }]]);
  await view.unmount();
});

test("a card that asks shows everything it will write", async () => {
  const notes = `Bring the forms. ${"and more ".repeat(40)}LAST`;
  const body = `Dear Bo,\n${"a line\n".repeat(400)}Yours`;
  const asking = (id, extra) => ({
    id,
    plannerChange: { change: change({ state: "asking", ...extra }), decisionId: id },
  });
  const entries = [
    asking("new", {
      action: "create",
      before: undefined,
      after: {
        title: "Fair",
        date: "2026-12-11",
        lastDate: "2026-12-13",
        allDay: true,
        place: "Hall 4",
        notes,
      },
    }),
    asking("mail", {
      kind: "email",
      action: "create",
      // A draft's card is headed by its subject.
      title: "Plan",
      containerName: "Drafts",
      before: undefined,
      after: { to: "bo@x.test", cc: "cy@x.test", subject: "Plan", body },
    }),
    asking("long", { before: { notes: "old" }, after: { notes } }),
  ];
  const view = await dom.mount(React.createElement(PlannerChanges, { entries, chatId: "chat" }));
  const [made, mail, changed] = doc.querySelectorAll(".pl-change");
  for (const shown of ["Dec 11", "Dec 13", "All day", "Hall 4", "Nick", "n@e.test"])
    assert.ok(made.textContent.includes(shown), shown);
  const whole = (row) => row.querySelector(".pl-change-text").textContent;
  assert.equal(whole(made), notes);
  for (const shown of ["bo@x.test", "cy@x.test", "Plan", "n@e.test", "Not sent"])
    assert.ok(mail.textContent.includes(shown), shown);
  assert.equal(whole(mail), body);
  assert.equal(whole(changed), notes);
  const opener = [...made.querySelectorAll("button")].find((b) => b.textContent === "Show notes");
  await click(opener);
  assert.equal(opener.textContent, "Hide notes");
  assert.equal(opener.getAttribute("aria-expanded"), "true");
  await view.unmount();
});

const row = (key, title, extra = {}) => ({
  key,
  title,
  due: "2026-12-10",
  list: "My Tasks",
  account: "n@e.test",
  done: false,
  shared: false,
  group: "overdue",
  ...extra,
});
const rowButton = (row, text) =>
  [...row.querySelectorAll("button")].find((b) => b.textContent === text);
const confirm = () => doc.querySelector('[data-slot="alert-dialog-action"]');

test("a todo is deleted from its row after a question that says it can't be undone", async () => {
  const f = fake(
    card("todos", {
      todos: [
        row("t1", "Pay", { copies: 12 }),
        row("t2", "Ours", { shared: true }),
        row("t3", "Rent", { copies: 3, repeats: true }),
      ],
    }),
  );
  const view = await mount(f, {}, "todo_read");
  const [first] = doc.querySelectorAll(".pl-todo");
  // One overdue task, since its earliest due date: no count on the row.
  assert.match(first.textContent, /Dec 10 · My Tasks/);
  assert.doesNotMatch(first.textContent, /12|overdue/);
  // A shared one says why, stays reachable by keyboard, and asks nothing.
  const shared = button("Delete Ours");
  assert.equal(shared.getAttribute("aria-disabled"), "true");
  assert.equal(shared.disabled, false);
  assert.match(shared.title, /shared or assigned list/);
  await click(shared);
  assert.ok(!doc.body.textContent.includes("Delete “Ours”?"));

  await click(button("Delete Pay"));
  await settle(10);
  assert.match(doc.body.textContent, /Delete “Pay”\?/);
  assert.match(doc.body.textContent, /removed from n@e\.test\. No one is told/);
  // Alike is all that is known (Google): it isn't said to repeat.
  assert.match(
    doc.body.textContent,
    /12 overdue todos look like the same task \(same title, list and notes\): all 12 will be deleted/,
  );
  assert.doesNotMatch(doc.body.textContent, /It repeats/);
  assert.match(doc.body.textContent, /It can’t be undone\./);
  await click(button("Cancel"));
  await settle(10);
  // A task that says it repeats (Microsoft).
  await click(button("Delete Rent"));
  await settle(10);
  assert.match(doc.body.textContent, /It repeats: this deletes all 3 overdue copies of it/);
  await click(button("Cancel"));
  await settle(10);
  assert.deepEqual(f.writes, []);
  await click(button("Delete Pay"));
  await settle(10);
  await click(confirm());
  await settle(10);
  assert.deepEqual(f.writes, [["todo_delete", { todo: "t1", all: true }]]);
  // The question closes and nothing else is said.
  assert.doesNotMatch(doc.body.textContent, /Delete “Pay”|Deleted/);
  assert.equal(button("Undo"), undefined);
  await view.unmount();
});

test("a delete or tick that fails is said, not swallowed", async () => {
  const todos = () => card("todos", { todos: [row("t1", "Pay")] });
  const f = fake(todos(), { refuse: "Google didn’t save it. Nothing changed." });
  const view = await mount(f, {}, "todo_read");
  await click(button("Delete Pay"));
  await settle(10);
  await click(confirm());
  await settle(10);
  // The question stays, with the reason, for another try.
  assert.match(doc.body.textContent, /Delete “Pay”\?/);
  assert.match(doc.querySelector("[role=alert]").textContent, /Google didn’t save it/);
  await click(button("Cancel"));
  await settle(10);
  await click(doc.querySelector('.pl-check[aria-label="Done: Pay"]'));
  await settle(10);
  assert.match(doc.body.textContent, /Nothing changed/);
  assert.match(doc.body.textContent, /Google didn’t save it/);
  await view.unmount();
});

test("ticking a repeating todo's row ticks every copy and confirms the change", async () => {
  const f = fake(card("todos", { todos: [row("t1", "Water plants", { copies: 12 })] }));
  const view = await mount(f, {}, "todo_read");
  await click(doc.querySelector('.pl-check[aria-label="Done: Water plants"]'));
  await settle(10);
  assert.deepEqual(f.writes, [["todo_change", { todo: "t1", done: true, all: true }]]);
  assert.match(doc.body.textContent, /Marked done: Water plants/);
  assert.doesNotMatch(doc.body.textContent, /Check before|Nothing changed/);
  await view.unmount();
});

test("a delete or tick of copies that goes through only in part is said, not as 'Nothing changed'", async () => {
  for (const act of ["delete", "tick"]) {
    const f = fake(card("todos", { todos: [row("t1", "Water plants", { copies: 12 })] }));
    const write = dom.win.jai.planner.write;
    dom.win.jai.planner.write = async (...args) => ({
      ...(await write(...args)),
      message: "7 of 12 overdue copies went through.",
    });
    const view = await mount(f, {}, "todo_read");
    if (act === "delete") {
      await click(button("Delete Water plants"));
      await settle(10);
      await click(confirm());
    } else await click(doc.querySelector('.pl-check[aria-label="Done: Water plants"]'));
    await settle(10);
    assert.doesNotMatch(doc.body.textContent, /Nothing changed|Delete “Water plants”/, act);
    assert.match(doc.body.textContent, /Check before trying again/, act);
    assert.match(doc.body.textContent, /7 of 12 overdue copies/, act);
    await view.unmount();
    doc.body.replaceChildren();
  }
});

test("a day card ranks a repeating todo by its latest copy, not the day it has been overdue since", async () => {
  const f = fake(
    card("day", {
      todos: [
        row("t0", "Water plants", { due: "2026-11-01", copies: 40, latest: "2026-12-10" }),
        ...[1, 2, 3].map((n) => row(`t${n}`, `Item ${n}`, { due: `2026-12-0${n}` })),
      ],
    }),
  );
  const view = await mount(f, { from: "2026-12-11", to: "2026-12-11" });
  const titles = [...doc.querySelectorAll(".pl-todo-title")].map((t) => t.textContent);
  assert.deepEqual(titles, ["Water plants", "Item 2", "Item 3"]);
  await view.unmount();
});

test("a day card lists the three latest overdue items, each one item however many copies it has", async () => {
  const f = fake(
    card("day", {
      todos: [1, 2, 3, 4].map((n) =>
        row(`t${n}`, `Item ${n}`, { due: `2026-12-0${n}`, copies: 9 }),
      ),
    }),
  );
  const view = await mount(f, { from: "2026-12-11", to: "2026-12-11" });
  assert.equal(doc.querySelectorAll(".pl-todo").length, 3);
  assert.match(doc.body.textContent, /\+1 more overdue/);
  await view.unmount();
});

test("a change to a group of copies says how many, keeps Undo, and says why some were not done", async () => {
  const change = {
    v: 1,
    action: "delete",
    kind: "todo",
    provider: "google",
    account: "n@e.test",
    container: "L",
    containerName: "Home",
    id: "a",
    key: "k",
    title: "Water plants",
    day: "2026-12-01",
    zone: "UTC",
    before: { title: "Water plants", notes: "" },
    copies: Array.from({ length: 9 }, (_, i) => ({ id: String(i), due: "2026-12-01" })),
    of: 10,
    reason: "Deleted 9 of 10 overdue copies.",
    state: "done",
    undoable: true,
  };
  const drawn = changeCardOf(change, "green");
  assert.deepEqual(drawn.facts, ["9 of 10 overdue copies", "since Dec 1", "Home"]);
  assert.equal(drawn.reason, "Deleted 9 of 10 overdue copies.");
  assert.match(
    changeCardOf({ ...change, of: undefined, state: "asking" }, "green").facts[0],
    /All 9 overdue copies/,
  );
  dom.win.jai = { planner: {} };
  const view = await dom.mount(
    React.createElement(PlannerChanges, {
      entries: [{ id: "a", plannerChange: { change } }],
      chatId: "chat",
    }),
  );
  const drawnCard = doc.querySelector(".pl-change");
  assert.match(drawnCard.textContent, /Deleted 9 of 10 overdue copies\./);
  assert.equal(rowButton(drawnCard, "Undo").title, "Undo makes them again as new items");
  await view.unmount();
});

/** The open event editor, with what it takes to use its date picker. */
async function newEvent() {
  const f = fake(card("day", { events: [event()] }));
  const view = await mount(f, { from: "2026-12-11", to: "2026-12-11" });
  await click(button("Add here"));
  await settle(10);
  const trigger = () => doc.querySelector('.pl-editor button[aria-label^="Date:"]');
  const dayOf = (day) =>
    doc.querySelector(`[data-slot="popover-content"] [data-day="${day.toLocaleDateString()}"]`);
  return { f, view, trigger, dayOf };
}

test("the editor has no native date, time, select or checkbox control", async () => {
  const { view } = await newEvent();
  assert.deepEqual(
    [...doc.querySelectorAll(".pl-editor :is(input, select)")]
      .filter((e) => !e.matches('[aria-hidden="true"]'))
      .map((e) => e.type)
      .filter((type) => type !== "text"),
    [],
  );
  assert.equal(
    doc.querySelector('.pl-editor [role="switch"]').getAttribute("aria-checked"),
    "false",
  );
  await view.unmount();
});

test("a day is picked from the calendar in its popover, and Save sends it", async () => {
  const { f, view, trigger, dayOf } = await newEvent();
  assert.equal(trigger().textContent, "Fri, Dec 11, 2026");
  assert.equal(doc.querySelector('[data-slot="calendar"]'), null);
  await click(trigger());
  await settle(10);
  // It opens on the picked day's month, weeks from Monday.
  const popup = doc.querySelector('[data-slot="popover-content"]');
  assert.match(popup.textContent, /December 2026/);
  assert.match(popup.querySelector("thead").textContent, /^Mo/);
  await click(dayOf(new Date(2026, 11, 18)));
  await settle(10);
  assert.equal(doc.querySelector('[data-slot="calendar"]'), null, "picking closes it");
  assert.equal(trigger().textContent, "Fri, Dec 18, 2026");
  await type(doc.querySelector('.pl-editor input[maxlength="200"]'), "Dentist");
  await click(button("Add"));
  await settle(10);
  assert.equal(f.writes[0][1].date, "2026-12-18");
  await view.unmount();
});

test("the keyboard moves through the calendar and picks a day", async () => {
  const { view, trigger } = await newEvent();
  await click(trigger());
  await settle(30);
  assert.equal(
    doc.activeElement.getAttribute("data-day"),
    new Date(2026, 11, 11).toLocaleDateString(),
  );
  await dom.key(doc.activeElement, "ArrowRight");
  await settle(10);
  await click(doc.activeElement);
  await settle(10);
  assert.equal(trigger().textContent, "Sat, Dec 12, 2026");
  await view.unmount();
});

test("times are typed and made HH:MM, on leaving the field or saving from inside it", async () => {
  const { f, view } = await newEvent();
  const [start, end] = doc.querySelectorAll('.pl-editor input[placeholder="HH:MM"]');
  await type(start, "930");
  await dom.run(() => start.dispatchEvent(new dom.win.FocusEvent("focusout", { bubbles: true })));
  assert.equal(start.value, "09:30");
  await type(end, "25:00");
  assert.equal(end.getAttribute("aria-invalid"), "true");
  await type(end, "11.15");
  assert.equal(end.getAttribute("aria-invalid"), null);
  await type(doc.querySelector('.pl-editor input[maxlength="200"]'), "Dentist");
  await click(button("Add"));
  await settle(10);
  assert.deepEqual([f.writes[0][1].start, f.writes[0][1].end], ["09:30", "11:15"]);
  await view.unmount();
});

/** Keys into a field as a browser takes them: one at a time, none past the field's maxlength. */
async function keys(input, typed) {
  await type(input, "");
  const limit = input.getAttribute("maxlength");
  for (const key of typed)
    if (limit === null || input.value.length < Number(limit)) await type(input, input.value + key);
}
const leave = (input) =>
  dom.run(() => input.dispatchEvent(new dom.win.FocusEvent("focusout", { bubbles: true })));

test("a 12-hour time is read, with 12 am and 12 pm, and nothing typed is cut off", async () => {
  const { view } = await newEvent();
  const [start] = doc.querySelectorAll('.pl-editor input[placeholder="HH:MM"]');
  for (const [typed, time] of [
    ["9:30 pm", "21:30"],
    ["9:30PM", "21:30"],
    ["9 am", "09:00"],
    ["12am", "00:00"],
    ["12:15 a.m.", "00:15"],
    ["12 pm", "12:00"],
    ["930p.m.", "21:30"],
  ]) {
    await keys(start, typed);
    assert.equal(start.value, typed);
    await leave(start);
    assert.equal(start.value, time, typed);
  }
  for (const typed of ["13:00 pm", "0 am", "9:30 xm", "09:30:00"]) {
    await keys(start, typed);
    await leave(start);
    assert.equal(start.value, typed);
    assert.equal(start.getAttribute("aria-invalid"), "true", typed);
  }
  await view.unmount();
});

test("a time that can't be read blocks saving, and says so", async () => {
  const { f, view } = await newEvent();
  const [, end] = doc.querySelectorAll('.pl-editor input[placeholder="HH:MM"]');
  await type(doc.querySelector('.pl-editor input[maxlength="200"]'), "Dentist");
  await keys(end, "10:00 later");
  await click(button("Add"));
  await settle(10);
  assert.deepEqual(f.writes, []);
  assert.match(doc.querySelector(".pl-editor [role=alert]").textContent, /time/i);
  await keys(end, "10:00 pm");
  await click(button("Add"));
  await settle(10);
  assert.equal(f.writes[0][1].end, "22:00");
  await view.unmount();
});

test("what may have been saved isn't put under 'Nothing changed'", async () => {
  const f = fake(card("todos", { todos: [row("t1", "Water plants", { copies: 12 })] }));
  dom.win.jai.planner.write = async () => ({
    ok: false,
    message: "The connection failed. 4 more may or may not have been marked done.",
    unsure: true,
  });
  const view = await mount(f, {}, "todo_read");
  await click(doc.querySelector('.pl-check[aria-label="Done: Water plants"]'));
  await settle(10);
  assert.doesNotMatch(doc.body.textContent, /Nothing changed/);
  assert.match(doc.body.textContent, /Check before trying again/);
  await view.unmount();
});

test("the date picker's popover has a name", async () => {
  const { view, trigger } = await newEvent();
  await click(trigger());
  await settle(10);
  assert.equal(
    doc.querySelector('[data-slot="popover-content"]').getAttribute("aria-label"),
    "Choose a date",
  );
  await view.unmount();
});

test("a change's title is cut inside its button, never the button with the line (the card that read “Added …”)", async () => {
  // A button can't be cut part way: one wider than the room left of a one-line ellipsis is replaced whole by "…".
  dom.win.jai = { planner: {} };
  const view = await dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      { value: { openTodos: () => {} } },
      React.createElement(PlannerChanges, {
        entries: [
          {
            id: "a",
            plannerChange: {
              change: change({ kind: "todo", action: "create", title: "Send the signed form" }),
            },
          },
        ],
        chatId: "chat",
      }),
    ),
  );
  const title = [...doc.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Send the signed form"),
  );
  for (let node = title.parentElement; node; node = node.parentElement)
    assert.doesNotMatch(node.className, /sc-card-title|(^| )truncate( |$)/, node.className);
  assert.ok(title.querySelector(".truncate"), "its own text is what is cut");
  await view.unmount();
});

test("a row says when, the calendar only when it isn't the main one, and that the default took it", () => {
  const made = (extra) =>
    changeCardOf(
      change({
        action: "create",
        before: undefined,
        after: { title: "Gym", date: "2026-09-15", start: "13:00", end: "14:00", place: "B-204" },
        day: "2026-09-15",
        ...extra,
      }),
      "purple",
    );
  assert.deepEqual(made({ containerMain: true }).facts, ["Tue, Sep 15 13:00–14:00", "B-204"]);
  assert.deepEqual(made({ containerMain: false }).facts, [
    "Tue, Sep 15 13:00–14:00",
    "B-204",
    "Nick",
  ]);
  // A card stored before the main one was marked: a Google main calendar, named by its address, isn't said twice.
  assert.equal(made({ containerName: "n@e.test" }).facts.includes("n@e.test"), false);
  assert.equal(made({ byDefault: true }).byDefault, true);
  assert.equal("byDefault" in made({}), false);
});

test("a create refused for a signed-out account says Not added and offers Sign in; four changes are one card", async () => {
  const connected = [];
  dom.win.jai = { planner: {}, accounts: { connect: async (p) => connected.push(p) } };
  const entry = (id, extra) => ({
    id,
    plannerChange: {
      change: change({ action: "create", before: undefined, title: id, ...extra }),
    },
  });
  const view = await dom.mount(
    React.createElement(PlannerChanges, {
      chatId: "chat",
      entries: [
        entry("Lunch", { byDefault: true }),
        entry("Seminar", { state: "undone" }),
        entry("Form", { state: "sending" }),
        entry("Card", {
          state: "failed",
          signIn: true,
          byDefault: true,
          reason: "Your default account is signed out. Nothing was added anywhere else.",
        }),
      ],
    }),
  );
  assert.equal(doc.querySelectorAll(".pl-change-list").length, 1);
  const [lunch, seminar, form, out] = doc.querySelectorAll(".pl-change");
  assert.match(lunch.textContent, /AddedLunch.*n@e\.test· default/);
  assert.match(seminar.textContent, /Undone/);
  assert.equal(rowButton(seminar, "Undo"), undefined);
  assert.match(form.textContent, /AddForm.*Saving…/);
  assert.match(out.textContent, /Not addedCard.*signed out\. Nothing was added anywhere else/);
  await click(rowButton(out, "Sign in…"));
  assert.deepEqual(connected, ["google"]);
  await view.unmount();
});

test("a stored row holding a date that isn't one still draws, without it, and doesn't open a day", async () => {
  // A refused create was once stored with what was typed: its card must not take the window down.
  dom.win.jai = { planner: {} };
  const bad = (kind, after) =>
    change({
      action: "create",
      kind,
      before: undefined,
      title: kind,
      day: "tomorrow",
      after,
      state: "refused",
      reason: "Say which day, as YYYY-MM-DD.",
    });
  const stored = [
    bad("todo", { title: "todo", due: "tomorrow" }),
    bad("event", { title: "event", date: "tomorrow", lastDate: "friday", start: "1pm" }),
  ];
  const copies = { ...stored[0], action: "delete", copies: [{ id: "1", due: "tomorrow" }] };
  for (const each of [...stored, copies, { ...stored[1], action: "change" }])
    assert.doesNotMatch(
      (changeCardOf(each, "accent").facts ?? []).join(" · "),
      /tomorrow|friday|1pm|undefined|NaN/,
    );
  const view = await dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      { value: { openFull: () => assert.fail("no day to open") } },
      React.createElement(PlannerChanges, {
        entries: stored.map((c, i) => ({ id: String(i), plannerChange: { change: c } })),
        chatId: "chat",
      }),
    ),
  );
  const rows = doc.querySelectorAll(".pl-change");
  assert.equal(rows.length, 2);
  for (const each of rows) assert.match(each.textContent, /Not added.*Say which day/);
  assert.equal(rows[1].querySelector("button"), null, "its title opens nothing");
  await view.unmount();
});

test("a row with a start and no end says the start alone", () => {
  const drawn = changeCardOf(
    change({
      action: "create",
      before: undefined,
      day: "2026-12-11",
      containerMain: true,
      after: { title: "Gym", date: "2026-12-11", start: "13:00" },
    }),
    "accent",
  );
  assert.deepEqual(drawn.facts, ["Fri, Dec 11 13:00"]);
});

const todoV = (id, extra = {}) => row(id, id, { todoAccount: "account-1", ...extra });
const viewData = (kind, todos, todoSources = ["account-1"]) => card(kind, { todos, todoSources });
const matchTick = (scope, id) =>
  doc.querySelector(`[data-test="${scope}"] [aria-label="Done: ${id}"]`);
const deferred = () => Promise.withResolvers();
const refresh = () => dom.win.dispatchEvent(new dom.win.Event(PLANNER_REFRESH));

async function feedbackSetup({ todos, write, read }, hideDay = false) {
  const sent = [];
  const reads = [];
  const f = fake(viewData("todos", todos));
  Object.assign(dom.win.jai.planner, {
    card: (tool, args, force) => {
      const name = args.upcoming ? "inspector" : tool === "todo_read" ? "todos" : "day";
      const kind = name === "day" ? "day" : "todos";
      reads.push({ name, force });
      return read(name, kind, force);
    },
    write: (_tool, args) => {
      sent.push(args);
      return write(args);
    },
  });
  const wrap = (name, child) => React.createElement("section", { "data-test": name }, child);
  const tree = (hidden) =>
    React.createElement(
      PlannerEditing,
      { onAsk: (item) => f.asks.push(item) },
      wrap("todos", React.createElement(PlannerCard, { tool: "todo_read", args: {} })),
      React.createElement(
        React.Activity,
        { mode: hidden ? "hidden" : "visible" },
        wrap(
          "day",
          React.createElement(PlannerCard, { tool: "calendar_read", args: { from: "2026-12-11" } }),
        ),
      ),
      wrap("inspector", React.createElement(TodosPaneHost)),
    );
  const view = await dom.mount(tree(hideDay));
  await settle(10);
  return { view, sent, reads, showDay: () => view.rerender(tree(false)) };
}

test("todo feedback starts before saving; cards reconcile independently and Retry only reads", async () => {
  const changed = deferred();
  const early = deferred();
  const late = deferred();
  const refreshed = deferred();
  const todos = [todoV("Pay"), todoV("Draft")];
  let phase = "initial";
  const { view, sent, reads } = await feedbackSetup({
    todos,
    write: ({ todo }) =>
      todo === "Pay" ? changed.promise : Promise.resolve({ ok: false, message: "Unavailable" }),
    read: (_name, kind, force) => {
      if (force) return refreshed.promise;
      if (phase === "early") return early.promise;
      if (phase === "after")
        return kind === "day" ? late.promise : Promise.resolve(viewData(kind, todos.slice(1)));
      return Promise.resolve(viewData(kind, todos));
    },
  });
  matchTick("todos", "Pay").focus();
  await click(matchTick("todos", "Pay"));
  assert.match(
    doc.querySelector('[data-test="todos"] .pl-todo [role=status]').textContent,
    /Pay: Marking done/,
  );
  assert.equal(matchTick("todos", "Pay").getAttribute("aria-checked"), "false");
  assert.equal(matchTick("day", "Pay").getAttribute("aria-disabled"), "true");
  assert.notEqual(matchTick("day", "Draft").getAttribute("aria-disabled"), "true");
  await click(matchTick("day", "Pay"));
  await dom.key(matchTick("day", "Pay"), " ");
  await click(matchTick("inspector", "Pay"));
  assert.deepEqual(sent, [{ todo: "Pay", done: true }]);
  await click(matchTick("day", "Draft"));
  assert.deepEqual(sent, [
    { todo: "Pay", done: true },
    { todo: "Draft", done: true },
  ]);
  await click(button("OK"));
  matchTick("todos", "Pay").focus();
  phase = "early";
  await React.act(async () => refresh());
  phase = "after";
  await React.act(async () => changed.resolve({ ok: true }));
  assert.match(doc.querySelector('[data-test="todos"]').textContent, /Marked done: Pay/);
  assert.equal(matchTick("todos", "Pay"), null);
  assert.equal(doc.activeElement.textContent, "Todos");
  await React.act(async () => early.resolve(viewData("day", [])));
  assert.equal(matchTick("day", "Pay").getAttribute("aria-disabled"), "true");
  await React.act(async () => late.resolve(viewData("day", [], [])));
  assert.match(doc.querySelector('[data-test="day"]').textContent, /Couldn’t refresh todos/);
  assert.equal(matchTick("day", "Pay").getAttribute("aria-disabled"), "true");
  await click(button("Retry"));
  assert.deepEqual(reads.at(-1), { name: "day", force: ["account-1"] });
  await React.act(async () => refreshed.resolve(viewData("day", todos.slice(1))));
  assert.equal(matchTick("day", "Pay"), null);
  assert.equal(sent.length, 2);
  await view.unmount();
});

test("an unconfirmed write forces a read and keeps the replacement overdue key guarded in a hidden card", async () => {
  const change = deferred(),
    dayRead = deferred();
  const old = todoV("First", { copies: 2, overdueKey: "overdue", group: "overdue" });
  const remaining = todoV("Second", { overdueKey: "overdue", group: "overdue" });
  const future = todoV("Future");
  let after = false;
  const { view, sent, reads, showDay } = await feedbackSetup(
    {
      todos: [old, future],
      write: ({ todo }) =>
        todo === "First" ? change.promise : Promise.resolve({ ok: false, message: "Refused" }),
      read: async (name, kind, force) => {
        if (!after) return viewData(kind, [old, future]);
        if (name === "day" && force) return dayRead.promise;
        return force ? viewData(kind, [remaining, future]) : viewData(kind, [old, future]);
      },
    },
    true,
  );
  await click(matchTick("todos", "First"));
  after = true;
  await React.act(async () => change.reject(new Error("IPC ended without a reply")));
  assert.match(doc.body.textContent, /Check before trying again/);
  assert.doesNotMatch(doc.body.textContent, /Marked done: First/);
  await click(button("OK"));
  assert.ok(reads.some((r) => r.name === "todos" && r.force?.includes("account-1")));
  assert.notEqual(matchTick("todos", "Second").getAttribute("aria-disabled"), "true");
  await showDay();
  assert.ok(reads.some((r) => r.name === "day" && r.force?.includes("account-1")));
  assert.equal(matchTick("day", "Second"), null);
  await React.act(async () => dayRead.resolve(viewData("day", [remaining, future])));
  assert.notEqual(matchTick("day", "Second").getAttribute("aria-disabled"), "true");
  await click(matchTick("day", "Future"));
  assert.deepEqual(sent, [
    { todo: "First", done: true, all: true },
    { todo: "Future", done: true },
  ]);
  await view.unmount();
});

test("a refused reopen does not release another card still showing the state before completion", async () => {
  const first = deferred(),
    other = deferred();
  const open = todoV("Pay"),
    closed = todoV("Pay", { done: true });
  let replies = 0;
  const { view, sent } = await feedbackSetup({
    todos: [open],
    write: () =>
      ++replies === 1 ? first.promise : Promise.resolve({ ok: false, message: "Not allowed" }),
    read: (name, kind) =>
      replies === 0
        ? Promise.resolve(viewData(kind, [open]))
        : name === "todos"
          ? Promise.resolve(viewData(kind, [closed]))
          : other.promise,
  });
  await click(matchTick("todos", "Pay"));
  await React.act(async () => first.resolve({ ok: true }));
  assert.equal(matchTick("todos", "Pay").getAttribute("aria-checked"), "true");
  await click(matchTick("todos", "Pay"));
  await click(button("OK"));
  await click(matchTick("day", "Pay"));
  assert.deepEqual(sent, [
    { todo: "Pay", done: true },
    { todo: "Pay", done: false },
  ]);
  await view.unmount();
});

test("overlapping overdue copies are guarded in both click orders, not a future copy", async () => {
  const first = deferred();
  const group = todoV("Group", { copies: 2, overdueKey: "overdue", group: "overdue" });
  const copy = todoV("Copy", { overdueKey: "overdue" });
  const future = todoV("Future");
  const lane = (kind) => viewData(kind, kind === "day" ? [copy, future] : [group]);
  for (const [a, b] of [
    ["day", "todos"],
    ["todos", "day"],
  ]) {
    const ids = { day: "Copy", todos: "Group" };
    const { view, sent } = await feedbackSetup({
      todos: [group],
      write: () => first.promise,
      read: async (_name, kind) => lane(kind),
    });
    await click(matchTick(a, ids[a]));
    assert.equal(matchTick(b, ids[b]).getAttribute("aria-disabled"), "true");
    await click(matchTick(b, ids[b]));
    await click(matchTick("day", "Future"));
    assert.deepEqual(sent, [
      { todo: ids[a], done: true, ...(a === "todos" ? { all: true } : {}) },
      { todo: "Future", done: true },
    ]);
    await view.unmount();
  }
  first.resolve({ ok: false, message: "Not now" });
});

test("a newer authoritative Undo releases an unverified todo without accepting a contradictory stale read", async () => {
  const write = deferred();
  const open = todoV("Pay");
  let undo = false;
  const { view, sent } = await feedbackSetup({
    todos: [open],
    write: () => write.promise,
    read: async (_name, kind) => viewData(kind, [todoV("Pay", undo ? { doneRevision: 2 } : {})]),
  });
  await click(matchTick("todos", "Pay"));
  await React.act(async () => write.resolve({ ok: true, todoReceipt: { revision: 1 } }));
  assert.equal(matchTick("todos", "Pay").getAttribute("aria-disabled"), "true");
  undo = true;
  await React.act(async () => refresh());
  assert.notEqual(matchTick("todos", "Pay").getAttribute("aria-disabled"), "true");
  assert.equal(matchTick("todos", "Pay").getAttribute("aria-checked"), "false");
  assert.equal(sent.length, 1);
  await view.unmount();
});

test("each overlapping success names its todo even when replies arrive in reverse order", async () => {
  const requests = { First: deferred(), Second: deferred() };
  const live = [todoV("First"), todoV("Second")];
  const { view } = await feedbackSetup({
    todos: live,
    write: ({ todo }) => requests[todo].promise,
    read: async (_name, kind) => viewData(kind, [...live]),
  });
  await click(matchTick("todos", "First"));
  await click(matchTick("todos", "Second"));
  live.pop();
  await React.act(async () => requests.Second.resolve({ ok: true }));
  assert.match(doc.body.textContent, /Marked done: Second/);
  live.pop();
  await React.act(async () => requests.First.resolve({ ok: true }));
  assert.match(doc.body.textContent, /Marked done: First/);
  assert.match(doc.body.textContent, /Marked done: Second/);
  await view.unmount();
});

test("a contradictory read of a hidden overdue copy cannot unlock a bulk action", async () => {
  const save = deferred();
  const group = todoV("Group", { copies: 2, overdueKey: "overdue", group: "overdue" });
  const copy = todoV("Copy", { overdueKey: "overdue" });
  let stillOpen = true;
  const { view, sent } = await feedbackSetup({
    todos: [group],
    write: () => save.promise,
    read: async (_name, kind) =>
      kind === "day"
        ? viewData(kind, stillOpen ? [copy] : [])
        : {
            ...viewData(kind, [stillOpen ? group : { ...group, copies: undefined }]),
            hiddenTodoCopies: stillOpen ? [{ key: "Copy", overdueKey: "overdue" }] : [],
          },
  });
  await click(matchTick("day", "Copy"));
  await React.act(async () => save.resolve({ ok: true, todoReceipt: { revision: 1 } }));
  assert.match(doc.querySelector('[data-test="todos"]').textContent, /Couldn’t refresh todos/);
  assert.equal(matchTick("todos", "Group").getAttribute("aria-disabled"), "true");
  await click(matchTick("todos", "Group"));
  assert.deepEqual(sent, [{ todo: "Copy", done: true }]);
  stillOpen = false;
  await React.act(async () => refresh());
  assert.notEqual(matchTick("todos", "Group").getAttribute("aria-disabled"), "true");
  await view.unmount();
});
