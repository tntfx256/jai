import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The Planner's Calendar and Todos panes (renderer/src/mac/PlannerPanesHost.tsx) as a person meets them, over a fake of the main process's
// store: the narrow lists and the wide grids, moving in time, an opened event, a new event by hand, the calendars menu, the todo groups
// and the panes' states.
const {
  CalendarPaneHost,
  TodosPaneHost,
  PlannerCard,
  PlannerEditing,
  PlannerActionsContext,
  PLANNER_DRAG,
  gridEvents,
} = await load("PlannerPanesHost", "PlannerCards", "PlannerEditing", "Planner");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

// The pane's width, as a drag of the inspector gives it: happy-dom lays nothing out.
let width = 400;
const panes = new Set();
globalThis.ResizeObserver = class {
  constructor(callback) {
    this.callback = callback;
  }
  observe(element) {
    if (!element.classList.contains("pl-pane")) return;
    panes.add(this);
    this.callback([{ contentRect: { width } }]);
  }
  unobserve() {}
  disconnect() {
    panes.delete(this);
  }
};
const drag = async (to) => {
  await dom.run(() => {
    width = to;
    for (const pane of panes) pane.callback([{ contentRect: { width } }]);
  });
  await settle(10);
};
const NARROW = 400;
const WIDE = 700;

const A = "n@e.test";
const B = "n@o.test";
const calendars = [
  { id: `${A}|nick`, name: "Nick", account: A, provider: "google", readOnly: false },
  { id: `${A}|hol`, name: "Holidays", account: A, provider: "google", readOnly: true },
  { id: `${B}|cal`, name: "Calendar", account: B, provider: "microsoft", readOnly: false },
];
const ev = (key, title, extra = {}) => ({
  key,
  title,
  day: "2026-12-11",
  days: 1,
  start: 9 * 60,
  end: 10 * 60,
  calendar: `${A}|nick`,
  account: A,
  place: "",
  recurring: false,
  hasOthers: false,
  organizer: true,
  response: "organizer",
  locked: null,
  ...extra,
});
const todo = (key, title, due = "", extra = {}) => ({
  key,
  title,
  due,
  list: "My Tasks",
  account: A,
  done: false,
  shared: false,
  group: "none",
  ...extra,
});
const EVENTS = [
  ev("gym", "Gym"),
  ev("call", "Call", { start: 9 * 60 + 30, end: 11 * 60, calendar: `${B}|cal`, account: B }),
  ev("arc", "Arc interview", {
    start: 16 * 60,
    end: 17 * 60,
    calendar: `${B}|cal`,
    account: B,
    hasOthers: true,
    organizer: false,
    response: "none",
    locked: "others",
  }),
  ev("night", "Night train", {
    day: "2026-12-12",
    start: 22 * 60,
    end: 24 * 60,
    last: "2026-12-13",
    lastEnd: 7 * 60,
  }),
  ev("exam", "Exam week", { day: "2026-12-07", days: 3, start: undefined, end: undefined }),
  ev("hol", "A holiday", {
    day: "2026-12-10",
    start: undefined,
    end: undefined,
    calendar: `${A}|hol`,
    organizer: false,
    response: "none",
    locked: "organizer",
  }),
];
const TODOS = [
  todo("old", "Send the form", "2026-12-09"),
  todo("now", "Reply to the reviewer", "2026-12-11"),
  todo("sat", "Book flights", "2026-12-12"),
  todo("later", "Much later", "2027-02-01"),
  todo("free", "Read the notes"),
];

const base = {
  zone: "Europe/Istanbul",
  today: "2026-12-11",
  none: false,
  offline: false,
  asOf: Date.parse("2026-12-11T06:12:00Z"),
  issues: [],
  calendars,
  events: [],
  todos: [],
};
/** The open todos as the main process answers them with no days: overdue as of this fixture's day. */
const openTodos = () =>
  TODOS.map((t) => (t.due && t.due < base.today ? { ...t, group: "overdue" } : t));
/** A fake main process: the events and todos that fall in the window asked for. */
function fake(over = {}) {
  const asked = [];
  const listeners = new Set();
  const opened = [];
  const writes = [];
  dom.win.jai = {
    openLink: async (href) => opened.push(href),
    planner: {
      open: async () => "planner-chat",
      card: async (tool, args) => {
        asked.push([tool, args]);
        if (over.fail) throw new Error("no");
        if (over.never) return new Promise(() => {});
        if (tool === "todo_read")
          return {
            ...base,
            kind: "todos",
            from: base.today,
            to: base.today,
            todos: openTodos(),
            ...over,
          };
        const events = (over.events ?? EVENTS).filter(
          (e) => e.day >= args.from && e.day <= args.to,
        );
        return {
          ...base,
          kind: args.from === args.to ? "day" : "span",
          from: args.from,
          to: args.to,
          ...over,
          events,
        };
      },
      onChange: (cb) => (listeners.add(cb), () => listeners.delete(cb)),
      write: async (tool, args) => (writes.push([tool, args]), { ok: true }),
      // As the main process answers: an account that can't be reached offers no list.
      choices: async () => ({
        calendars: [{ account: A, name: "Nick", primary: true }],
        lists: over.lists ?? [{ account: A, name: "My Tasks", primary: true }],
      }),
    },
    getChat: async () => new Promise(() => {}),
  };
  return {
    asked,
    opened,
    writes,
    /** The store changed: what is on screen reads again. */
    changed: () => dom.run(async () => listeners.forEach((read) => read())),
    events: () => asked.filter(([tool]) => tool === "calendar_read"),
  };
}

/** The Calendar pane held by a state, as JaiApp holds it; with `editing`, under PlannerEditing as the app has it. */
async function mount({
  view = "week",
  day = "2026-12-11",
  size = WIDE,
  actions = {},
  editing = false,
} = {}) {
  width = size;
  const shown = [];
  const kept = [];
  const asked = [];
  let accounts = 0;
  function Host() {
    const [at, setAt] = React.useState({ view, day });
    const [prefs, setPrefs] = React.useState(
      actions.prefs ?? { hidden: [], calendarTones: {}, accountTones: {} },
    );
    const pane = React.createElement(CalendarPaneHost, {
      at,
      onShow: (next) => (shown.push([next.view, next.day]), setAt(next)),
    });
    return React.createElement(
      PlannerActionsContext.Provider,
      {
        value: {
          prefs,
          setPrefs: (next) => (kept.push(next), setPrefs(next)),
          openAccounts: () => accounts++,
        },
      },
      editing
        ? React.createElement(PlannerEditing, { onAsk: (item) => asked.push(item) }, pane)
        : pane,
    );
  }
  const view_ = await dom.mount(React.createElement(Host));
  await settle(20);
  return { ...view_, shown, kept, asked, accounts: () => accounts };
}
/** The Todos pane under PlannerEditing, as the app has it. */
async function mountTodos({ editing = true } = {}) {
  const asked = [];
  let accounts = 0;
  const pane = React.createElement(TodosPaneHost);
  const view = await dom.mount(
    React.createElement(
      PlannerActionsContext.Provider,
      { value: { openAccounts: () => accounts++ } },
      editing
        ? React.createElement(PlannerEditing, { onAsk: (item) => asked.push(item) }, pane)
        : pane,
    ),
  );
  await settle(20);
  return { ...view, asked, accounts: () => accounts };
}
const title = () => doc.querySelector(".pl-pane-title").textContent;
const days = () => [...doc.querySelectorAll(".pl-pane-day h3")].map((h) => h.textContent);
/** A right-click where a mouse would be, and the menu's one choice. */
const rightClick = async (element, clientY = 0) => {
  await dom.run(() =>
    element.dispatchEvent(
      new dom.win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientY }),
    ),
  );
  await settle(10);
};
const doubleClick = async (element, clientY = 0) => {
  await dom.run(() =>
    element.dispatchEvent(
      new dom.win.MouseEvent("dblclick", { bubbles: true, cancelable: true, clientY }),
    ),
  );
  await settle(20);
};
/** A mouse's press and click: `click` alone sends no pointerdown. */
const press = async (element) => {
  await dom.run(() => element.dispatchEvent(new dom.win.Event("pointerdown", { bubbles: true })));
  await click(element);
};
const all = (selector) => [...doc.querySelectorAll(selector)];
const texts = (selector) => all(selector).map((e) => e.textContent);
const button = (label) => doc.querySelector(`button[aria-label="${label}"]`);
const byText = (selector, text) => all(selector).find((e) => e.textContent === text);
const titled = (selector, title) =>
  all(selector).find(
    (e) => e.querySelector(".pl-event-title, .pl-line-title")?.textContent === title,
  );

test("the grid's events: a timed one past midnight is on both days; an all-day span is one bar in a week, a day each in a month", () => {
  const data = { ...base, from: "2026-12-07", to: "2026-12-13", events: EVENTS };
  const week = gridEvents(data, false);
  assert.deepEqual(
    week.filter((e) => e.id === "night").map((e) => [e.day, e.start, e.end]),
    [
      [5, 22 * 60, 24 * 60],
      [6, 0, 7 * 60],
    ],
  );
  assert.deepEqual(
    week.filter((e) => e.id === "exam").map((e) => [e.day, e.days]),
    [[0, 3]],
  );
  assert.deepEqual(
    gridEvents(data, true)
      .filter((e) => e.id === "exam")
      .map((e) => [e.day, e.days]),
    [
      [0, 1],
      [1, 1],
      [2, 1],
    ],
  );
  // A holiday that was never answered is not an invitation waiting; an invitation is.
  assert.equal(week.find((e) => e.id === "hol").response, undefined);
  assert.equal(week.find((e) => e.id === "arc").response, "none");
});

test("a narrow pane's week is a list of seven days; dragged wide it is the grid, and narrow again the list", async () => {
  const f = fake();
  const view = await mount({ size: NARROW });
  assert.deepEqual(f.events()[0], ["calendar_read", { from: "2026-12-07", to: "2026-12-13" }]);
  assert.ok(!f.asked.some(([tool]) => tool === "todo_read"), "the todos are their own pane");
  assert.equal(title(), "Dec 7 – 13");
  assert.equal(doc.querySelector(".pl-time"), null);
  assert.deepEqual(days(), [
    "Mon, Dec 7",
    "Tue, Dec 8",
    "Wed, Dec 9",
    "Thu, Dec 10",
    "Fri, Dec 11Today",
    "Sat, Dec 12",
    "Sun, Dec 13",
  ]);
  const rows = (i) =>
    [...all(".pl-pane-day")[i].querySelectorAll(".pl-agenda-title")].map((e) => e.textContent);
  // An all-day span is listed on each of its days, a night on both.
  assert.deepEqual(rows(0), ["Exam week"]);
  assert.deepEqual(rows(2), ["Exam week"]);
  assert.deepEqual(rows(4), ["Gym", "Call", "Arc interview"]);
  assert.deepEqual(rows(6), ["Night train"]);
  const answer = (name) => byText(".pl-agenda-title", name).closest("button").dataset.answer;
  assert.equal(answer("Arc interview"), "pending");
  assert.equal(answer("Gym"), undefined);
  assert.equal(button("New event or todo"), null);
  assert.equal(byText("button", "Planner"), undefined, "no Back");

  await drag(WIDE);
  assert.equal(title(), "December 7 – 13, 2026");
  assert.equal(all(".pl-pane-day").length, 0);
  assert.equal(all(".pl-dayhead").length, 7);
  await drag(NARROW);
  assert.equal(all(".pl-pane-day").length, 7);
  await view.unmount();

  // Nothing on: said on each day.
  fake({ events: [] });
  const empty = await mount({ size: NARROW });
  assert.equal(all(".pl-pane-none").length, 7);
  await empty.unmount();
});

test("a wide week: the events in their columns side by side, and the all-day row", async () => {
  fake();
  const view = await mount();
  assert.equal(all(".pl-dayhead").length, 7);
  assert.equal(doc.querySelector(".pl-dayhead[data-today] .pl-date").textContent, "11");
  assert.deepEqual(texts(".pl-chip"), ["Exam week", "A holiday"]);
  const gym = titled(".pl-event", "Gym");
  const call = titled(".pl-event", "Call");
  assert.match(gym.style.right, /50%/);
  assert.match(call.style.left, /50%/);
  assert.equal(titled(".pl-event", "Arc interview").dataset.answer, "pending");
  assert.equal(titled(".pl-event", "Arc interview").style.left, "");
  assert.equal(
    all(".pl-event .pl-event-title").filter((e) => e.textContent === "Night train").length,
    2,
  );
  // Until midnight, so the grid reaches it.
  assert.equal(texts(".pl-hours .pl-hour-label").at(-1), "23:00");
  assert.equal(texts(".pl-hours .pl-hour-label")[0], "00:00");
  assert.ok(byText("button", "Calendars"));
  await view.unmount();
});

test("the views and moving in time: Day, Week and Month, previous, next and Today, and a month's n more opens that day", async () => {
  const events = [...EVENTS, ev("x1", "One"), ev("x2", "Two")];
  const f = fake({ events });
  const view = await mount();
  const radio = (name) => byText(".pl-seg-item", name);
  const last = () => f.events().at(-1)[1];

  await click(button("Next"));
  await settle(10);
  assert.deepEqual(view.shown.at(-1), ["week", "2026-12-18"]);
  assert.deepEqual(last(), { from: "2026-12-14", to: "2026-12-20" });
  // Today leaves the day open, so it moves on at midnight.
  await click(byText("button", "Today"));
  await settle(20);
  assert.deepEqual(view.shown.at(-1), ["week", undefined]);

  await click(radio("Month"));
  await settle(10);
  assert.deepEqual(last(), { from: "2026-11-30", to: "2027-01-10" });
  assert.equal(title(), "December 2026");
  assert.equal(all(".pl-cell").length, 42);
  assert.equal(all(".pl-cell[data-out]").length, 11);
  assert.equal(doc.querySelector(".pl-cell[data-today] .pl-cell-date").textContent, "11");
  assert.equal(radio("Month").getAttribute("aria-pressed"), "true");
  await click(button("Previous"));
  await settle(10);
  assert.deepEqual(view.shown.at(-1), ["month", "2026-11-11"]);
  await click(button("Next"));
  await settle(10);

  // The 11th has five timed events: three show and "2 more" opens that day.
  await click(byText(".pl-more", "2 more"));
  await settle(10);
  // It is today, so the day is left open.
  assert.deepEqual(view.shown.at(-1), ["day", undefined]);
  assert.equal(title(), "Fri, Dec 11");
  assert.equal(all(".pl-dayhead").length, 1);
  await click(button("Next"));
  await settle(10);
  assert.deepEqual(view.shown.at(-1), ["day", "2026-12-12"]);
  await view.unmount();
});

test("a narrow pane's month is a small calendar with a dot on a day with something on, and the picked day's list", async () => {
  fake();
  const view = await mount({ view: "month", size: NARROW });
  assert.equal(title(), "December 2026");
  assert.equal(doc.querySelector(".pl-month"), null);
  const cell = (day) => doc.querySelector(`td[data-day="${day}"]`);
  const dotted = () => all("td.pl-has-events").map((td) => td.dataset.day);
  assert.deepEqual(dotted(), [
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
    "2026-12-12",
    "2026-12-13",
  ]);
  assert.deepEqual(days(), ["Fri, Dec 11Today"]);
  await click(cell("2026-12-04").querySelector("button"));
  await settle(10);
  assert.deepEqual(view.shown.at(-1), ["month", "2026-12-04"]);
  assert.deepEqual(days(), ["Fri, Dec 4Nothing on"]);
  // Picked again, it stays picked.
  await click(cell("2026-12-04").querySelector("button"));
  await settle(10);
  assert.deepEqual(days(), ["Fri, Dec 4Nothing on"]);
  // A day of the month before is picked as itself, not as that month's first.
  await click(cell("2026-11-30").querySelector("button"));
  await settle(20);
  assert.deepEqual(view.shown.at(-1), ["month", "2026-11-30"]);
  assert.equal(title(), "November 2026");
  // The keyboard walks out of the month: the picked day follows into the next.
  await click(byText("button", "Today"));
  await settle(20);
  const at = () => cell("2026-12-31").querySelector("button");
  await click(at());
  await settle(20);
  await dom.run(() => at().focus());
  await dom.key(at(), "ArrowDown");
  await settle(20);
  assert.equal(title(), "January 2027");
  await drag(WIDE);
  assert.equal(all(".pl-cell").length, 42);
  assert.equal(doc.querySelector("td[data-day]"), null);
  await view.unmount();
});

test("double-click a day or a time, or right-click it for New Event…; a double-click on an event is the event's", async () => {
  fake();
  const view = await mount({ view: "day", size: NARROW, editing: true });
  const column = () => doc.querySelector(".pl-col");
  // The grid runs from 8 to 20 over 1200 pixels, so 100 pixels are an hour.
  const laid = () => (column().getBoundingClientRect = () => ({ top: 0, height: 1200 }));
  laid();
  const draft = () => {
    const [date, ...times] = [
      doc.querySelector('.pl-editor button[aria-label^="Date:"]').getAttribute("aria-label"),
      ...all(".pl-editor input[placeholder='HH:MM']").map((i) => i.value),
    ];
    return [date, ...times];
  };
  const cancel = () => click(byText(".pl-editor button", "Cancel"));

  await doubleClick(titled(".pl-event", "Gym"), 100);
  assert.equal(doc.querySelector(".pl-editor"), null);
  await doubleClick(column(), 650);
  assert.deepEqual(draft(), ["Date: Fri, Dec 11, 2026", "14:30", "15:30"]);
  await cancel();
  await settle(20);

  await rightClick(column(), 100);
  assert.deepEqual(texts('[role="menuitem"]'), ["New Event…"]);
  await click(doc.querySelector('[role="menuitem"]'));
  await settle(20);
  assert.deepEqual(draft(), ["Date: Fri, Dec 11, 2026", "09:00", "10:00"]);
  await cancel();
  await settle(20);
  await view.unmount();

  // The narrow week and month: the day pointed at, from nine.
  const week = await mount({ size: NARROW, editing: true });
  await doubleClick(all(".pl-pane-day")[5].querySelector("h3"));
  assert.deepEqual(draft(), ["Date: Sat, Dec 12, 2026", "09:00", "10:00"]);
  await week.unmount();
  const month = await mount({ view: "month", size: NARROW, editing: true });
  await rightClick(doc.querySelector('td[data-day="2026-12-15"] button'));
  await click(doc.querySelector('[role="menuitem"]'));
  await settle(20);
  assert.deepEqual(draft(), ["Date: Tue, Dec 15, 2026", "09:00", "10:00"]);
  await month.unmount();
  const wide = await mount({ view: "month", editing: true });
  await doubleClick(doc.querySelector('.pl-cell[data-new-day="2026-12-17"]'));
  assert.deepEqual(draft(), ["Date: Thu, Dec 17, 2026", "09:00", "10:00"]);
  await wide.unmount();
});

test("a row of the narrow week opens its event, goes to the chat's box by its button and by dragging", async () => {
  fake();
  const view = await mount({ size: NARROW, editing: true });
  const row = () => byText(".pl-agenda-title", "Gym").closest("button");
  const data = new Map();
  const start = new dom.win.Event("dragstart", { bubbles: true });
  start.dataTransfer = { setData: (type, value) => data.set(type, value) };
  await dom.run(() => row().dispatchEvent(start));
  assert.equal(JSON.parse(data.get(PLANNER_DRAG)).key, "gym");

  await click(row());
  const pop = doc.querySelector(".pl-float[role='dialog']");
  assert.equal(pop.getAttribute("aria-label"), "Gym");
  assert.equal(row().dataset.look, "hover");
  await click(button("Add to Chat"));
  assert.equal(view.asked.at(-1).key, "gym");
  await view.unmount();
});

test("an opened event: what can't change is disabled, an invitation says who isn't told, others make it read-only; Escape closes", async () => {
  const f = fake();
  const view = await mount();
  await click(titled(".pl-event", "Gym"));
  // The popover is the one dialog, named by the event: none inside it.
  let pop = () => doc.querySelector(".pl-float[role='dialog']");
  assert.equal(pop().getAttribute("aria-label"), "Gym");
  assert.equal(all("[role='dialog']").length, 1);
  assert.match(pop().textContent, /Friday, Dec 11 · 09:00–10:00/);
  assert.match(pop().textContent, new RegExp(`Nick · ${A}`));
  for (const label of ["Add to Chat", "Edit event", "Delete event"]) {
    assert.equal(button(label).disabled, true, label);
    assert.match(button(label).title, /Editing isn’t available here/);
  }
  assert.equal(titled(".pl-event", "Gym").dataset.look, "selected");
  // Picked again, with the press a mouse sends first: it closes, and does not open anew.
  await press(titled(".pl-event", "Gym"));
  assert.equal(pop(), null);
  await click(titled(".pl-event", "Gym"));
  await dom.run(() =>
    doc.dispatchEvent(new dom.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  assert.equal(pop(), null);

  await click(titled(".pl-event", "Arc interview"));
  assert.match(pop().textContent, /The organizer isn’t told your answer\./);
  assert.equal(button("Edit event"), null);
  const answers = all(".pl-answer button");
  assert.deepEqual(
    answers.map((a) => a.textContent),
    ["Accept", "Maybe", "Decline"],
  );
  for (const a of answers) assert.equal(a.disabled, true);

  // A press outside closes it.
  await press(doc.body);
  assert.equal(pop(), null);

  // The read-only calendar's holiday: nothing to edit, and no invitation.
  await click(byText(".pl-chip", "A holiday"));
  assert.equal(button("Edit event"), null);
  assert.equal(doc.querySelector(".pl-answer"), null);
  assert.match(pop().textContent, /You don’t organize this event/);
  // Moving in time closes it.
  await click(button("Next"));
  await settle(10);
  assert.equal(pop(), null);
  assert.deepEqual(f.opened, []);
  await view.unmount();
});

test("an event of the organizer's with other people is read-only, with a link to the provider", async () => {
  const f = fake({
    events: [
      ev("t", "Thesis planning", {
        hasOthers: true,
        locked: "others",
        calendar: `${B}|cal`,
        account: B,
      }),
    ],
  });
  const view = await mount();
  await click(titled(".pl-event", "Thesis planning"));
  assert.match(
    doc.querySelector(".pl-float").textContent,
    /Has other people on it, so JAI doesn’t change it/,
  );
  assert.equal(button("Edit event"), null);
  assert.equal(doc.querySelector(".pl-answer"), null);
  await click(doc.querySelector(".pl-float a"));
  assert.deepEqual(f.opened, ["https://outlook.live.com/calendar/"]);
  await view.unmount();
});

test("the calendars menu: hide one, hide an account with Option, colour a calendar, and colour an account", async () => {
  fake();
  const view = await mount();
  const named = () => {
    for (const d of all("[role='dialog']")) assert.equal(d.getAttribute("aria-label"), "Calendars");
    assert.equal(all("[role='dialog']").length, 1);
  };
  const row = (name) => all(".pl-cal").find((e) => e.textContent === name);
  const checked = (name) =>
    row(name).querySelector('[role="checkbox"]').getAttribute("aria-checked");
  assert.equal(doc.querySelector(".pl-cals"), null);
  await click(byText("button", "Calendars"));
  named();
  assert.deepEqual(texts(".pl-cals h4"), [A, B]);
  assert.deepEqual(texts(".pl-cal"), ["Holidays", "Nick", "Calendar"]);

  await click(row("Nick"));
  assert.deepEqual(view.kept.at(-1).hidden, [`${A}|nick`]);
  assert.equal(checked("Nick"), "false");
  assert.equal(titled(".pl-event", "Gym"), undefined);
  assert.ok(titled(".pl-event", "Call"));
  await click(row("Nick"));
  assert.deepEqual(view.kept.at(-1).hidden, []);

  // On the box's input: a browser passes Option from the row to it, happy-dom doesn't.
  const option = () =>
    row("Nick")
      .querySelector("input")
      .dispatchEvent(new dom.win.MouseEvent("click", { bubbles: true, altKey: true }));
  await dom.run(option);
  assert.deepEqual(view.kept.at(-1).hidden.sort(), [`${A}|hol`, `${A}|nick`]);
  await dom.run(option);

  // Return toggles a row too, once, and with Option the account.
  const enter = (altKey) =>
    dom.run(() =>
      row("Nick")
        .querySelector('[role="checkbox"]')
        .dispatchEvent(
          new dom.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, altKey }),
        ),
    );
  const changes = view.kept.length;
  await enter(false);
  assert.equal(view.kept.length, changes + 1, "one change for one press");
  assert.deepEqual(view.kept.at(-1).hidden, [`${A}|nick`]);
  await enter(false);
  assert.deepEqual(view.kept.at(-1).hidden, []);
  await enter(true);
  assert.deepEqual(view.kept.at(-1).hidden.sort(), [`${A}|hol`, `${A}|nick`]);
  await enter(true);
  assert.deepEqual(view.kept.at(-1).hidden, []);

  await click(button("Colour for Calendar"));
  await click(doc.querySelector(".pl-colors [aria-label='Purple']"));
  assert.deepEqual(view.kept.at(-1).calendarTones, { [`${B}|cal`]: "purple" });
  assert.equal(titled(".pl-event", "Call").dataset.tone, "purple");

  // An account's colour is its dot and its calendars': one given its own keeps it.
  await click(button("Colour for Nick"));
  await click(doc.querySelector(".pl-colors [aria-label='Red']"));
  await click(button(`Colour for ${A}`));
  await click(doc.querySelector(".pl-colors [aria-label='Teal']"));
  assert.equal(view.kept.at(-1).accountTones[A], "teal");
  assert.equal(titled(".pl-event", "Gym").dataset.tone, "red");
  assert.equal(doc.querySelector(".pl-account-dot").dataset.tone, "teal");
  assert.equal(row("Holidays").querySelector('[role="checkbox"]').dataset.tone, "teal");
  // Given the account's colour again, it follows the account.
  await click(button("Colour for Nick"));
  await click(doc.querySelector(".pl-colors [aria-label='Teal']"));
  assert.deepEqual(view.kept.at(-1).calendarTones, { [`${B}|cal`]: "purple" });
  await click(button(`Colour for ${A}`));
  await click(doc.querySelector(".pl-colors [aria-label='Green']"));
  assert.equal(titled(".pl-event", "Gym").dataset.tone, "green");

  await click(byText(".pl-cals-foot", "Accounts…"));
  assert.equal(view.accounts(), 1);
  assert.equal(doc.querySelector(".pl-cals"), null);
  // The opened event: the account beside its dot, and a main calendar isn't named twice.
  await click(titled(".pl-event", "Gym"));
  await settle(10);
  assert.equal(doc.querySelector(".pl-pop .pl-account-dot").dataset.tone, "green");
  await view.unmount();
});

test("states: reading, nothing connected, every calendar hidden, offline, signed out, never saved, and a failed read", async () => {
  fake({ never: true });
  let view = await mount({ size: NARROW });
  assert.equal(doc.querySelector(".pl-reading").textContent, "Reading Outlook and Google…");
  assert.equal(all(".pl-pane-none").length, 0, "nothing is said about days not read");
  await view.unmount();

  fake({ none: true, calendars: [], events: [] });
  view = await mount();
  assert.equal(doc.querySelector(".pl-empty-title").textContent, "No calendars yet");
  await click(byText("button", "Add an Account…"));
  assert.equal(view.accounts(), 1);
  await view.unmount();

  fake();
  view = await mount({
    actions: {
      prefs: {
        hidden: calendars.map((c) => c.id),
        calendarTones: {},
        accountTones: {},
      },
    },
  });
  assert.equal(doc.querySelector(".pl-empty-title").textContent, "All calendars are hidden");
  await click(byText("button", "Show All"));
  assert.deepEqual(view.kept.at(-1).hidden, []);
  assert.ok(doc.querySelector(".pl-time"));
  await view.unmount();

  fake({
    offline: true,
    issues: [{ account: A, provider: "google", kind: "offline", message: "Couldn’t reach it." }],
  });
  view = await mount();
  assert.deepEqual(texts(".sc-notice"), [
    "Offline. Showing what JAI read at 09:12. Nothing can be changed until you’re back online.",
  ]);
  await view.unmount();

  fake({
    issues: [
      { account: A, provider: "google", kind: "signed-out", message: "out" },
      { account: B, provider: "microsoft", kind: "failed", message: "Outlook didn’t answer." },
    ],
  });
  view = await mount();
  const notices = texts(".sc-notice");
  assert.match(notices[0], new RegExp(`Google stopped JAI’s access to ${A}`));
  assert.equal(notices[1], "Outlook didn’t answer.Try Again");
  await click(byText(".sc-notice button", "Settings…"));
  assert.equal(view.accounts(), 1);
  await view.unmount();

  fake({
    events: [],
    issues: [{ account: B, provider: "microsoft", kind: "not-saved", message: "Never saved." }],
  });
  view = await mount({ size: NARROW });
  assert.deepEqual(texts(".sc-notice"), ["Never saved."]);
  assert.equal(all(".pl-pane-day").length, 0);
  await view.unmount();

  const f = fake({ fail: true });
  view = await mount({ size: NARROW });
  assert.deepEqual(texts(".sc-notice"), ["Couldn’t read your calendar.Try Again"]);
  assert.equal(all(".pl-pane-day").length, 0);
  const reads = f.events().length;
  await click(byText(".sc-notice button", "Try Again"));
  assert.equal(f.events().length, reads + 1);
  await view.unmount();
});

test("a card opens the Calendar pane on what it shows, takes the picked colours and still lists a hidden calendar", async () => {
  fake();
  const opened = [];
  const card = async (args, prefs) => {
    const view = await dom.mount(
      React.createElement(
        PlannerActionsContext.Provider,
        { value: { openFull: (v, d) => opened.push([v, d]), prefs } },
        React.createElement(PlannerCard, { tool: "calendar_read", args }),
      ),
    );
    await settle(10);
    return view;
  };
  let view = await card({ from: "2026-12-11", to: "2026-12-11" });
  await click(button("Open in Calendar"));
  assert.deepEqual(opened.pop(), ["day", "2026-12-11"]);
  await view.unmount();

  // A week card opens the week it is showing now, and a span its week.
  view = await card({ from: "2026-12-07", to: "2026-12-13" });
  await click(button("Next week"));
  await settle(10);
  await click(button("Open in Calendar"));
  assert.deepEqual(opened.pop(), ["week", "2026-12-14"]);
  await view.unmount();
  view = await card({ from: "2026-12-10", to: "2026-12-12" });
  await click(button("Open in Calendar"));
  assert.deepEqual(opened.pop(), ["week", "2026-12-07"]);
  await view.unmount();

  view = await card(
    { from: "2026-12-11", to: "2026-12-11" },
    { hidden: [`${A}|nick`], calendarTones: { [`${B}|cal`]: "red" }, accountTones: {} },
  );
  // Hiding is the pane's: a card is its call's answer, which the reply above it was written from.
  assert.deepEqual(texts(".pl-agenda-title"), ["Gym", "Call", "Arc interview"]);
  assert.equal(doc.querySelectorAll(".pl-agenda-row")[1].dataset.tone, "red");
  await view.unmount();
});

test("the Todos pane: Overdue, Today, Upcoming and No date over every open todo, a shared row read-only", async () => {
  const f = fake({
    todos: [
      ...openTodos(),
      todo("team", "Order snacks", "2026-12-15", { shared: true, list: "Thesis group" }),
    ],
  });
  const view = await mountTodos();
  // No days: the main process answers every open todo, and only the next copy of a repeating one still to come.
  assert.deepEqual(f.asked[0], ["todo_read", { upcoming: "next" }]);
  assert.equal(title(), "Todos");
  assert.equal(doc.querySelector(".pl-card-sub").textContent, "6 open");
  assert.deepEqual(texts(".pl-todo-group h3"), ["Overdue", "Today", "Upcoming", "No date"]);
  const groups = all(".pl-todo-group").map((g) =>
    [...g.querySelectorAll(".pl-todo-title")].map((e) => e.textContent),
  );
  assert.deepEqual(groups, [
    ["Send the form"],
    ["Reply to the reviewer"],
    ["Book flights", "Much later", "Order snacks"],
    ["Read the notes"],
  ]);
  assert.match(
    byText(".pl-todo-title", "Reply to the reviewer").parentNode.textContent,
    /Today · /,
  );
  const shared = byText(".pl-todo-title", "Order snacks").closest("li");
  assert.match(shared.textContent, /Thesis group · n@e\.test · shared/);
  assert.equal(shared.querySelector('[role="checkbox"]').getAttribute("aria-disabled"), "true");
  assert.equal(button("Delete Order snacks").getAttribute("aria-disabled"), "true");
  await click(button("Delete Order snacks"));
  assert.equal(doc.querySelector('[data-slot="alert-dialog-content"]'), null);
  await view.unmount();
});

test("the Todos pane adds, ticks, asks about and deletes; a delete asks first and there is no Undo", async () => {
  const f = fake();
  const view = await mountTodos();
  await dom.type(doc.querySelector(".pl-todo-add-input"), "Call the registrar");
  await dom.run(() =>
    doc
      .querySelector("form.pl-todo-add")
      .dispatchEvent(new dom.win.Event("submit", { bubbles: true, cancelable: true })),
  );
  await settle(10);
  await click(doc.querySelector('[aria-label="Done: Send the form"]'));
  await settle(10);
  await click(button("Add Send the form to Chat"));
  assert.equal(view.asked.at(-1).key, "old");
  await click(button("Delete Send the form"));
  await settle(10);
  const question = doc.querySelector('[data-slot="alert-dialog-content"]');
  assert.match(question.textContent, /It can’t be undone/);
  assert.ok(!f.writes.some(([tool]) => tool === "todo_delete"), "asked first");
  await click(doc.querySelector('[data-slot="alert-dialog-action"]'));
  await settle(10);
  assert.deepEqual(f.writes, [
    ["todo_create", { title: "Call the registrar", account: A, list: "My Tasks" }],
    ["todo_change", { todo: "old", done: true }],
    ["todo_delete", { todo: "old" }],
  ]);
  assert.equal(byText("button", "Undo"), undefined);
  await view.unmount();
});

test("the Todos pane's states: reading, nothing to do, nothing connected, offline, signed out and a failed read", async () => {
  const add = () => doc.querySelector(".pl-todo-add-input");
  fake({ never: true });
  let view = await mountTodos();
  assert.equal(doc.querySelector(".pl-empty").textContent, "Reading…");
  assert.equal(add().disabled, true);
  await view.unmount();

  fake({ todos: [] });
  view = await mountTodos();
  assert.equal(doc.querySelector(".pl-empty").textContent, "Nothing to do.");
  assert.equal(add().disabled, false);
  await view.unmount();

  fake({ none: true, todos: [] });
  view = await mountTodos();
  assert.equal(doc.querySelector(".pl-empty-title").textContent, "No todo lists yet");
  assert.equal(add(), null);
  await click(byText("button", "Open Accounts…"));
  assert.equal(view.accounts(), 1);
  await view.unmount();

  fake({
    offline: true,
    issues: [{ account: A, provider: "google", kind: "offline", message: "Couldn’t reach it." }],
  });
  view = await mountTodos();
  assert.match(texts(".sc-notice")[0], /^Offline\. Showing what JAI read at 09:12/);
  assert.equal(add().disabled, true);
  for (const check of all(".pl-todo [role='checkbox']"))
    assert.equal(check.getAttribute("aria-disabled"), "true");
  assert.equal(all(".pl-todo-ask").length, 0);
  await view.unmount();

  fake({ issues: [{ account: B, provider: "microsoft", kind: "signed-out", message: "out" }] });
  view = await mountTodos();
  assert.match(texts(".sc-notice")[0], new RegExp(`Microsoft stopped JAI’s access to ${B}`));
  await view.unmount();

  fake({ fail: true });
  view = await mountTodos();
  assert.deepEqual(texts(".sc-notice"), ["Couldn’t read your todos.Try Again"]);
  assert.equal(add().disabled, true);
  assert.equal(add().closest("form").title, "Couldn’t read your todos.");
  await view.unmount();
});

test("a reminder's row is read-only, and reminders that couldn't be read say so with a way to Settings", async () => {
  fake({
    todos: [{ ...todo("r", "Renew the card", "2026-12-25"), readOnly: "reminders" }],
    issues: [
      {
        account: "Apple Reminders",
        provider: "apple",
        kind: "failed",
        message: "Couldn’t read Apple Reminders: macOS access is off.",
      },
    ],
  });
  const view = await mountTodos();
  const row = byText(".pl-todo-title", "Renew the card").closest("li");
  assert.match(row.textContent, /read only/);
  assert.equal(row.querySelector("[role='checkbox']").getAttribute("aria-disabled"), "true");
  assert.match(row.querySelector(".pl-todo-delete").title, /JAI only reads Apple Reminders/);
  assert.match(texts(".sc-notice")[0], /macOS access is off/);
  await click(byText("button", "Settings…"));
  assert.equal(view.accounts(), 1);
  await view.unmount();
});

test("a row in front of later copies says so, with what that means", async () => {
  fake({ todos: [{ ...todo("w", "Water plants", "2026-12-18"), later: 2 }] });
  const view = await mountTodos();
  const row = byText(".pl-todo-title", "Water plants").closest("li");
  assert.match(row.textContent, /Dec 18 · My Tasks · n@e\.test · \+2 later$/);
  const later = [...row.querySelectorAll("[title]")].find((e) => e.textContent.includes("later"));
  assert.match(later.title, /2 later todos with the same name, list and notes aren’t shown/);
  await view.unmount();
});

test("one unreachable account leaves adding on; only with no list to reach is it off, and what was typed stays", async () => {
  const lists = [
    { account: A, name: "My Tasks", primary: true },
    { account: B, name: "Tasks", primary: true },
  ];
  const down = (account) => ({ account, provider: "google", kind: "offline", message: "x" });
  const over = { lists };
  const f = fake(over);
  const view = await mountTodos();
  const add = () => doc.querySelector(".pl-todo-add-input");
  const field = add();
  await dom.type(field, "Call the registrar");
  const now = async (issues) => {
    Object.assign(over, {
      offline: issues.length > 0,
      issues,
      lists: lists.filter((l) => !issues.some((i) => i.account === l.account)),
    });
    await f.changed();
    await settle(20);
  };
  // The same field throughout: nothing typed is lost.
  const is = (disabled) => {
    assert.ok(add() === field, "the field stays");
    assert.equal(field.value, "Call the registrar");
    assert.equal(field.disabled, disabled);
  };
  await now([down(B)]);
  is(false);
  await now([down(A)]);
  is(false);
  await now([down(A), down(B)]);
  is(true);
  assert.match(field.closest("form").title, /^Offline\./);
  await now([]);
  is(false);
  await view.unmount();

  // Opened with nothing to reach: no list is offered, and adding is off.
  fake({ lists: [], offline: true, issues: [down(A)] });
  const none = await mountTodos();
  assert.equal(add().disabled, true);
  await none.unmount();
});
