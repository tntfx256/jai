import test from "node:test";
import assert from "node:assert/strict";
import { G, M, gEvent, mEvent, provider } from "./fixtures/planner-provider.mjs";
import { AccountReconnectError } from "@jai/accounts/account-session";
import { registerPlanner } from "../src/planner-ipc.ts";

// The Planner's writes (planner-writes.ts) as the app makes them, through the real request wrapper to a pretend Google and Microsoft:
// every operation, its no-send guards and its failures, and Undo.

const run = async (options, body) => {
  const h = provider(options);
  try {
    await body(h);
  } finally {
    h.done();
  }
};
const seed = () => ({
  google: {
    events: [gEvent("Gym", { description: "bring <b>shoes</b>", location: "Hall" })],
    tasks: [
      { id: "t1", title: "Pay rent", due: "2026-12-10T00:00:00.000Z", status: "needsAction" },
    ],
  },
  microsoft: {
    events: [mEvent("Focus")],
    tasks: [
      {
        id: "m1",
        title: "Call bank",
        status: "notStarted",
        body: { contentType: "text", content: "" },
      },
    ],
  },
});
const refused = (pattern) => (error) => pattern.test(error.message);
/** Every write that left tells no one: the parameter on Google, the version on a change, and no guest anywhere. */
function silent(h) {
  for (const write of h.writes()) {
    assert.ok(!/attendee/i.test(JSON.stringify(write.body ?? {})), write.url);
    if (write.url.startsWith("https://www.googleapis.com/"))
      assert.equal(write.query, "?sendUpdates=none", write.url);
    if (write.method !== "POST") assert.ok(write.ifMatch, write.url);
  }
}

test("changes, moves and deletes an event on both providers, keeps its key, and reads it back", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    for (const title of ["Gym", "Focus"]) {
      const change = await h.planner.write({
        op: "event.change",
        key: keys[title],
        fields: { start: "17:00" },
      });
      assert.equal(change.state, "done");
      assert.equal(change.action, "change");
      // A new start keeps the length, and only what changed is kept.
      assert.equal(change.after.start, "17:00");
      assert.equal(change.after.end, "18:00");
      assert.equal(change.before.start, "09:00");
      assert.equal(change.after.title, undefined);
      assert.equal(change.before.notes, undefined, "notes the change didn't touch aren't kept");
      assert.equal(change.key, keys[title], "a moved event keeps its key");
      assert.ok(change.etag);
    }
    const [google, microsoft] = h.writes();
    assert.equal(google.method, "PATCH");
    assert.deepEqual(Object.keys(google.body).sort(), ["end", "start"]);
    assert.equal(google.body.start.dateTime, "2026-12-11T14:00:00.000Z");
    assert.deepEqual(microsoft.body.start, { dateTime: "2026-12-11T14:00:00", timeZone: "UTC" });
    const gone = await h.planner.write({ op: "event.delete", key: keys.Gym });
    assert.equal(gone.action, "delete");
    assert.equal(gone.before.notes, "bring <b>shoes</b>", "kept whole, to bring back");
    assert.equal(h.state.events.size, 0);
    assert.ok(h.changes.length, "the cards are told to draw again");
    silent(h);
  }));

test("makes an event, all-day too, and a todo, on the account that was named", () =>
  run(seed(), async (h) => {
    const made = await h.planner.write({
      op: "event.create",
      account: G,
      fields: { title: "Dentist", date: "2026-12-12", start: "23:30", end: "00:15" },
    });
    assert.deepEqual(
      [made.state, made.action, made.containerName, made.after.lastDate],
      ["done", "create", "Nick", "2026-12-13"],
    );
    assert.ok(made.id && made.key);
    const day = await h.planner.write({
      op: "event.create",
      account: M,
      fields: { title: "Holiday", date: "2026-12-14", lastDate: "2026-12-15", allDay: true },
    });
    assert.equal(day.state, "done");
    const sent = h.writes().at(-1).body;
    assert.equal(sent.isAllDay, true);
    assert.equal(sent.end.dateTime, "2026-12-16T00:00:00");
    await assert.rejects(
      h.planner.write({
        op: "event.create",
        account: G,
        calendar: "Holidays",
        fields: { title: "X", date: "2026-12-12", start: "10:00" },
      }),
      refused(/read-only/),
    );
    const todo = await h.planner.write({
      op: "todo.create",
      account: G,
      fields: { title: "Buy milk", due: "2026-12-12" },
    });
    assert.deepEqual([todo.state, todo.containerName], ["done", "My Tasks"]);
    assert.equal((await h.read())["Buy milk"], todo.key, "the key the reads give it");
    silent(h);
  }));

test("guard b: an event with other people, a hidden list, someone else's, a read-only calendar or a special one: nothing leaves", () => {
  const cases = [
    [
      "google",
      gEvent("A", { attendees: [{ self: true }, { responseStatus: "accepted" }] }),
      /Other people/,
    ],
    ["google", gEvent("A", { guestsCanSeeOtherGuests: false }), /Other people/],
    ["google", gEvent("A", { organizer: {} }), /don’t organize/],
    ["google", gEvent("A", { eventType: "outOfOffice" }), /special event/],
    [
      "microsoft",
      mEvent("A", { attendees: [{ emailAddress: { address: "x@y.test" } }] }),
      /Other people/,
    ],
    ["microsoft", mEvent("A", { hideAttendees: true }), /Other people/],
    ["microsoft", mEvent("A", { isOrganizer: false }), /Other people|organize/],
  ];
  return Promise.all(
    cases.map(([name, event, why]) =>
      run({ [name]: { events: [event] }, only: name }, async (h) => {
        const keys = await h.read();
        for (const op of [
          { op: "event.change", key: keys.A, fields: { title: "B" } },
          { op: "event.delete", key: keys.A },
        ])
          await assert.rejects(h.planner.write(op), (error) => {
            assert.match(error.message, why);
            assert.equal(error.change.state, "refused");
            return true;
          });
        assert.deepEqual(h.writes(), []);
      }),
    ),
  );
});

test("guard b: the guard is the fresh read's, not the cache's: a guest added since the read stops the write", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    h.state.events.get("Gym").attendees = [{ responseStatus: "needsAction" }];
    await assert.rejects(
      h.planner.write({ op: "event.delete", key: keys.Gym }),
      refused(/Other people/),
    );
    h.state.events.get("Gym").attendees = undefined;
    h.state.mCalendars[0].canEdit = false;
    await assert.rejects(
      h.planner.write({ op: "event.delete", key: keys.Focus }),
      refused(/read-only/),
    );
    assert.deepEqual(h.writes(), []);
  }));

test("guard c: a version that moved between the read and the write fails it, and nothing is retried", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    h.state.fail = 412;
    await assert.rejects(
      h.planner.write({ op: "event.change", key: keys.Gym, fields: { title: "New" } }),
      (error) => error.change.state === "failed" && /changed since/.test(error.message),
    );
    assert.equal(h.writes().length, 1);
  }));

test("guard d: a todo on a shared or assigned list is not ticked, changed, removed or added to", () =>
  run(
    {
      google: {
        tasks: [{ id: "a", title: "Assigned", assignmentInfo: {}, status: "needsAction" }],
      },
      microsoft: {
        lists: [
          { id: "T1", displayName: "Family", isShared: true, wellknownListName: "defaultList" },
        ],
        tasks: [{ id: "s", title: "Shared", status: "notStarted" }],
      },
    },
    async (h) => {
      const keys = await h.read();
      for (const key of [keys.Assigned, keys.Shared])
        for (const op of [
          { op: "todo.change", key, fields: { done: true } },
          { op: "todo.delete", key },
        ])
          await assert.rejects(h.planner.write(op), refused(/shared or assigned/));
      await assert.rejects(
        h.planner.write({ op: "todo.create", account: M, fields: { title: "X" } }),
        refused(/shared/),
      );
      assert.deepEqual(h.writes(), []);
    },
  ));

test("ticks, changes and deletes a todo, in each provider's words", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    for (const title of ["Pay rent", "Call bank"]) {
      const done = await h.planner.write({
        op: "todo.change",
        key: keys[title],
        fields: { done: true },
      });
      assert.deepEqual([done.action, done.state], ["complete", "done"]);
    }
    assert.equal(h.writes()[0].body.status, "completed");
    const moved = await h.planner.write({
      op: "todo.change",
      key: keys["Call bank"],
      fields: { due: "2026-12-20", title: "Call the bank" },
    });
    assert.deepEqual(h.writes().at(-1).body.dueDateTime, {
      dateTime: "2026-12-20T00:00:00",
      timeZone: "Europe/Istanbul",
    });
    assert.deepEqual(moved.before, { title: "Call bank", due: "" });
    const gone = await h.planner.write({ op: "todo.delete", key: keys["Pay rent"] });
    assert.equal(gone.before.due, "2026-12-10");
    assert.equal(h.state.tasks.size, 0);
    silent(h);
  }));

const guest = (email, extra = {}) => ({ email, responseStatus: "needsAction", ...extra });
const invite = (id, attendees, extra = {}) => gEvent(id, { organizer: {}, attendees, ...extra });

test("answers an invitation on either provider without telling the organizer, naming on Google only the account's own entry", () =>
  run(
    {
      google: {
        events: [invite("GInvite", [guest(G, { self: true }), guest("other@x.test")])],
      },
      microsoft: {
        events: [mEvent("Invite", { isOrganizer: false, responseStatus: { response: "none" } })],
      },
    },
    async (h) => {
      const keys = await h.read();
      for (const answer of ["accept", "tentative", "decline"]) {
        const out = await h.planner.write({ op: "event.answer", key: keys.Invite, answer });
        assert.deepEqual([out.state, out.undoable], ["done", false]);
        assert.deepEqual(h.writes().at(-1).body, { sendResponse: false });
        await assert.rejects(h.planner.undo(out), refused(/can’t be undone/));
      }
      for (const [answer, responseStatus] of [
        ["accept", "accepted"],
        ["tentative", "tentative"],
        ["decline", "declined"],
      ]) {
        const out = await h.planner.write({ op: "event.answer", key: keys.GInvite, answer });
        assert.deepEqual([out.state, out.undoable], ["done", false]);
        const sent = h.writes().at(-1);
        assert.equal(sent.method, "PATCH");
        assert.equal(sent.query, "?sendUpdates=none");
        assert.ok(sent.ifMatch);
        assert.deepEqual(sent.body, {
          attendeesOmitted: true,
          attendees: [{ email: G, responseStatus }],
        });
        await assert.rejects(h.planner.undo(out), refused(/can’t be undone/));
      }
      assert.equal(h.writes().length, 6);
    },
  ));

test("a Google invitation isn't answered when the account's own entry can't be told for sure, or the card is stale", () =>
  run(
    {
      google: {
        events: [
          invite("Alias", [guest("alias@x.test", { self: true })]),
          invite("Unmarked", [guest(G)]),
          invite("Special", [guest(G, { self: true })], { eventType: "outOfOffice" }),
          invite("Stale", [guest(G, { self: true })]),
        ],
      },
    },
    async (h) => {
      const keys = await h.read();
      const answer = (key, options) =>
        h.planner.write({ op: "event.answer", key: keys[key], answer: "accept" }, options);
      for (const key of ["Alias", "Unmarked"])
        await assert.rejects(answer(key), refused(/answer it in Google Calendar/));
      await assert.rejects(answer("Special"), refused(/isn’t an invitation JAI can answer/));
      const card = await answer("Stale", { dry: true });
      h.state.events.get("Stale").v += 100;
      await assert.rejects(answer("Stale", { expect: card }), refused(/changed since/));
      assert.equal(h.writes().length, 0);
    },
  ));

test("a failure says what happened: no access, gone, refused by the provider, and unknown when the line dropped", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    const change = () =>
      h.planner.write({ op: "event.change", key: keys.Gym, fields: { title: "New" } });
    for (const [fail, said] of [
      [403, /didn’t let JAI change it \(403\)/],
      [500, /didn’t save it \(500\)/],
      [404, /not there any more/],
      [new TypeError("fetch failed"), /may or may not have been saved/],
    ]) {
      h.state.fail = fail;
      await assert.rejects(change(), refused(said));
    }
    h.state.events.delete("Gym");
    await assert.rejects(change(), refused(/not there any more/));
    await assert.rejects(
      h.planner.write({ op: "event.delete", key: "nothing" }),
      refused(/Read it again/),
    );
  }));

test("a dry run describes the change and sends nothing; made later, it refuses an item that moved on", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    const op = { op: "event.change", key: keys.Gym, fields: { start: "17:00" } };
    const asked = await h.planner.write(op, { dry: true });
    assert.deepEqual(
      [asked.state, asked.before.start, asked.after.start],
      ["asking", "09:00", "17:00"],
    );
    assert.deepEqual(h.writes(), []);
    h.state.events.get("Gym").start = { dateTime: "2026-12-11T08:00:00Z" };
    h.state.events.get("Gym").v += 100;
    await assert.rejects(h.planner.write(op, { expect: asked }), refused(/changed since the card/));
    assert.deepEqual(h.writes(), []);
  }));

test("`sending` is told before the request leaves, and throwing there keeps it from leaving", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    await assert.rejects(
      h.planner.write(
        { op: "event.delete", key: keys.Gym },
        {
          sending: (change) => {
            assert.equal(change.state, "sending");
            throw new Error("stopped");
          },
        },
      ),
    );
    assert.deepEqual(h.writes(), []);
  }));

test("Undo puts a change back, unmakes a new item, makes a deleted one again and reopens a ticked todo", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    const moved = await h.planner.write({
      op: "event.change",
      key: keys.Gym,
      fields: { start: "17:00", place: "" },
    });
    assert.equal((await h.planner.undo(moved)).state, "undone");
    assert.equal(h.state.events.get("Gym").location, "Hall");
    assert.equal(h.state.events.get("Gym").start.dateTime, "2026-12-11T06:00:00.000Z");

    const added = await h.planner.write({
      op: "todo.create",
      account: G,
      fields: { title: "Temp" },
    });
    const count = h.state.tasks.size;
    assert.equal((await h.planner.undo(added)).state, "undone");
    assert.equal(h.state.tasks.size, count - 1);

    const gone = await h.planner.write({ op: "event.delete", key: keys.Gym });
    const back = await h.planner.undo(gone);
    assert.equal(back.state, "undone");
    assert.notEqual(back.id, gone.id, "a new item");
    const made = h.state.events.get(back.id);
    assert.deepEqual(
      [made.summary, made.location, made.description],
      ["Gym", "Hall", "bring <b>shoes</b>"],
    );

    const ticked = await h.planner.write({
      op: "todo.change",
      key: keys["Pay rent"],
      fields: { done: true },
    });
    await h.planner.undo(ticked);
    assert.equal(h.state.tasks.get("t1").status, "needsAction");
    silent(h);
  }));

test("Undo goes on when only the version moved, and refuses when what JAI wrote was changed or guests came", () =>
  run(seed(), async (h) => {
    const keys = await h.read();
    const change = await h.planner.write({
      op: "event.change",
      key: keys.Gym,
      fields: { title: "Swim" },
    });
    h.state.events.get("Gym").v += 100;
    assert.equal((await h.planner.undo(change)).state, "undone");
    const again = await h.planner.write({
      op: "event.change",
      key: keys.Gym,
      fields: { title: "Swim" },
    });
    Object.assign(h.state.events.get("Gym"), { summary: "Yoga", v: 500 });
    await assert.rejects(h.planner.undo(again), refused(/changed since/));
    Object.assign(h.state.events.get("Gym"), {
      summary: "Swim",
      attendees: [{ responseStatus: "accepted" }],
    });
    const before = h.writes().length;
    await assert.rejects(h.planner.undo(again), refused(/Other people/));
    await assert.rejects(h.planner.undo({ ...again, state: "undone" }), refused(/nothing here/));
    assert.equal(h.writes().length, before);
  }));

test("the window's writes go through the tools' own checks, answer ok or why not, and offer only calendars and lists of one's own", () =>
  run(
    {
      ...seed(),
      microsoft: {
        events: [mEvent("Focus")],
        lists: [
          { id: "T1", displayName: "Tasks", isShared: false, wellknownListName: "defaultList" },
          { id: "T2", displayName: "Family", isShared: true },
        ],
      },
    },
    async (h) => {
      const handlers = new Map();
      registerPlanner(h.planner, (channel, fn) => handlers.set(channel, fn));
      const call = (channel, ...args) => handlers.get(`jai:planner-${channel}`)({}, ...args);
      const keys = await h.read();
      const item = await call("item", keys.Gym);
      assert.deepEqual(
        [item.event.title, item.event.start, item.event.notes, item.event.calendar],
        ["Gym", "09:00", "bring shoes", "Nick"],
      );
      const choices = await call("choices");
      assert.deepEqual(
        choices.calendars.map((c) => c.name),
        ["Nick", "Calendar"],
      );
      assert.deepEqual(
        choices.lists.map((c) => c.name),
        ["My Tasks", "Tasks"],
      );
      const completed = await call("write", "todo_change", { todo: keys["Pay rent"], done: true });
      assert.equal(completed.ok, true);
      const [pay] = (await call("card", "todo_read", { todo: keys["Pay rent"] })).todos;
      assert.equal(pay.doneRevision, completed.todoReceipt.revision);
      assert.equal(pay.done, true);
      assert.equal(h.state.tasks.get("t1").status, "completed");
      for (const [tool, args, said] of [
        ["calendar_change", { event: keys.Gym, attendees: ["a@b.test"] }, /Unknown argument/],
        ["send_mail", {}, /Unknown change/],
        ["calendar_delete", { event: "nothing" }, /Read it again/],
      ]) {
        const out = await call("write", tool, args);
        assert.equal(out.ok, false);
        assert.match(out.message, said);
      }
      assert.equal(h.writes().length, 1);
    },
  ));

const opened = async (h, title) => {
  const handlers = new Map();
  registerPlanner(h.planner, (channel, fn) => handlers.set(channel, fn));
  const keys = await h.read();
  return (await handlers.get("jai:planner-item")({}, keys[title])).event;
};

test("the editor gets plain notes untouched, so saving them can't lose any of them", () => {
  const plain = "Dial <+90 555> then a < b and c > d\n\n\n  indented &amp; <b@x.test>  ";
  return run({ google: { events: [gEvent("Plain", { description: plain })] } }, async (h) => {
    const event = await opened(h, "Plain");
    assert.equal(event.notes, plain);
    assert.equal(event.notesLocked, undefined);
  });
});

test("notes that can't go back as they came are locked in the editor", () => {
  const html = '<p>See <a href="https://x.test">the agenda</a></p>';
  return run(
    {
      google: {
        events: [
          gEvent("Web", { description: html }),
          gEvent("Long", { description: "x".repeat(9_000) }),
        ],
      },
      microsoft: {
        events: [
          mEvent("Rich", {
            body: { contentType: "html", content: `<html><body>${html}</body></html>` },
          }),
          mEvent("Picture", {
            body: { contentType: "html", content: '<div><img src="cid:a"></div>' },
          }),
          mEvent("Empty", {
            body: {
              contentType: "html",
              content:
                '<html>\r\n<head>\r\n<meta http-equiv="Content-Type" content="text/html">\r\n</head>\r\n<body>\r\n<div>&nbsp;<br></div>\r\n</body>\r\n</html>\r\n',
            },
          }),
        ],
      },
    },
    async (h) => {
      for (const [title, locked] of [
        ["Web", "Google Calendar"],
        ["Long", "Google Calendar"],
        ["Rich", "Outlook"],
        ["Picture", "Outlook"],
      ])
        assert.equal((await opened(h, title)).notesLocked, locked, title);
      const empty = await opened(h, "Empty");
      assert.deepEqual([empty.notes, empty.notesLocked], ["", undefined]);
    },
  );
});

test("Apply makes a new item on the account and calendar its card named, whatever is connected by then", () => {
  const cards = async (only) => {
    const h = provider({ only });
    const made = [];
    try {
      for (const op of [
        { op: "event.create", fields: { title: "Swim", date: "2026-12-12", start: "09:00" } },
        { op: "todo.create", fields: { title: "Milk" } },
      ])
        made.push([op, await h.planner.write(op, { dry: true })]);
    } finally {
      h.done();
    }
    return made;
  };
  return cards("microsoft").then(async (asked) => {
    // Apply, after the account was swapped for another.
    await run({ only: "google" }, async (h) => {
      for (const [op, expect] of asked)
        await assert.rejects(h.planner.write(op, { expect }), refused(/isn’t connected/));
      assert.deepEqual(h.writes(), []);
    });
    // And with a second account connected, where the call alone would go to the other one.
    await run({}, async (h) => {
      for (const [op, expect] of asked) {
        const done = await h.planner.write(op, { expect });
        assert.deepEqual([done.state, done.account, done.container], ["done", M, expect.container]);
      }
      assert.ok(h.writes().every((w) => w.url.startsWith("https://graph.microsoft.com/")));
    });
  });
});

test("a To Do due date is the day it falls on here, read in the zone Outlook names, and written as midnight here", async () => {
  for (const [timeZone, stored] of [
    ["Europe/Istanbul", "2026-12-11T21:00:00"],
    ["America/New_York", "2026-12-12T05:00:00"],
  ]) {
    const h = provider({ only: "microsoft", timeZone });
    try {
      const made = await h.planner.write({
        op: "todo.create",
        fields: { title: "Milk", due: "2026-12-12" },
      });
      assert.deepEqual(h.writes()[0].body.dueDateTime, {
        dateTime: "2026-12-12T00:00:00",
        timeZone,
      });
      // As Outlook hands it back: seven decimals, in UTC.
      h.state.mTasks.get(made.id).dueDateTime = {
        dateTime: `${stored}.0000000`,
        timeZone: "UTC",
      };
      const key = (await h.read()).Milk;
      // The read and the fresh read before a write agree on the day.
      const gone = await h.planner.write({ op: "todo.delete", key });
      assert.equal(gone.before.due, "2026-12-12", timeZone);
      const { todos } = await h.planner.readTodos({});
      assert.deepEqual(todos, []);
      const back = await h.planner.undo(gone);
      assert.equal(back.state, "undone");
      assert.equal(h.writes().at(-1).body.dueDateTime.dateTime, "2026-12-12T00:00:00", timeZone);
      assert.equal((await h.planner.readTodos({})).todos[0].due, "2026-12-12", timeZone);
    } finally {
      h.done();
    }
  }
});

test("the window's delete answers with nothing of the todo, and offers no way back", async () => {
  const told = [];
  const h = provider({
    google: { tasks: [{ id: "a", title: "Pay", notes: "a private note", status: "needsAction" }] },
    told: (change) => told.push([change.action, change.key]),
  });
  try {
    const handlers = new Map();
    registerPlanner(h.planner, (channel, fn) => handlers.set(channel, fn));
    const call = (channel, ...args) => handlers.get(channel)({}, ...args);
    const keys = await h.read();
    const answer = await call("jai:planner-write", "todo_delete", { todo: keys.Pay });
    assert.deepEqual(answer, { ok: true });
    assert.equal(h.state.tasks.size, 0);
    assert.deepEqual(told, [["delete", keys.Pay]]);
    assert.ok(!handlers.has("jai:planner-write-undo"));
  } finally {
    h.done();
  }
});

// ---- A repeating todo's overdue copies, as one task ----

/** `n` overdue copies of one todo in each provider's words; due on days before the 11th, which is today here. */
const dayOfCopy = (i) => `2026-12-${String((i % 10) + 1).padStart(2, "0")}`;
const gCopies = (n, extra = {}) =>
  Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    title: "Water plants",
    notes: "a private note",
    due: `${dayOfCopy(i)}T00:00:00.000Z`,
    status: "needsAction",
    ...extra,
  }));
/** Ids as long as To Do's own, which the change record has to hold. */
const mId = (i) => `AAMk${"x".repeat(140)}${String(i).padStart(4, "0")}AAA=`;
const mCopies = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: mId(i),
    title: "Stretch",
    body: { contentType: "text", content: "mat" },
    dueDateTime: { dateTime: `${dayOfCopy(i)}T00:00:00.0000000`, timeZone: "Europe/Istanbul" },
    status: "notStarted",
    // To Do says so on a task that repeats.
    recurrence: { pattern: { type: "daily", interval: 1 } },
  }));
/** Today's copy, a later one, another todo, and one alike but for its notes: none of them is the row's. */
const others = () => [
  { ...gCopies(1)[0], id: "today", due: "2026-12-11T00:00:00.000Z" },
  { ...gCopies(1)[0], id: "later", due: "2026-12-12T00:00:00.000Z" },
  { ...gCopies(1)[0], id: "other", title: "Feed cat" },
  { ...gCopies(1)[0], id: "notes", notes: "another note" },
];
const OTHERS = ["later", "notes", "other", "today"];

/**
 * The window's handlers over a fake provider, the todos read as the card reads them. `undo` takes back the last change, as its card
 * in a chat does: the window has no Undo of its own.
 */
async function windowOf(options, body) {
  const waits = [];
  let last;
  const h = provider({
    sleep: async (ms) => void waits.push(ms),
    told: (change) => (last = change),
    ...options,
  });
  try {
    const handlers = new Map();
    registerPlanner(h.planner, (channel, fn) => handlers.set(channel, fn));
    const call = (channel, ...args) => handlers.get(channel)({}, ...args);
    const row = async (title) =>
      (await h.planner.card("todo_read", {})).todos.find((t) => t.title === title && t.copies);
    await body({
      h,
      waits,
      row,
      write: (tool, args) => call("jai:planner-write", tool, args),
      undo: async () => (last = await h.planner.undo(last)),
    });
  } finally {
    h.done();
  }
}
const ids = (store) => [...store.values()].map((t) => t.id).sort();

test("Delete on the collapsed row deletes every overdue copy, hundreds of them, and one Undo of the change makes them all again", () =>
  windowOf(
    { google: { tasks: [...gCopies(250), ...others()] } },
    async ({ h, row, write, undo }) => {
      h.state.pageSize = 100;
      const one = await row("Water plants");
      assert.deepEqual([one.copies, one.due], [250, "2026-12-01"]);
      const before = h.requests.length;
      const answer = await write("todo_delete", { todo: one.key, all: true });
      assert.deepEqual(answer, { ok: true });
      assert.deepEqual(ids(h.state.tasks), OTHERS);
      // Read page by page, once; never a read for each copy.
      const reads = h.requests.slice(before).filter((r) => r.method === "GET");
      assert.ok(reads.length < 10, `${reads.length} reads`);
      assert.ok(h.state.peak > 1 && h.state.peak <= 4, `${h.state.peak} at once`);

      assert.equal((await undo()).state, "undone");
      const back = [...h.state.tasks.values()].filter((t) => !OTHERS.includes(t.id));
      assert.equal(back.length, 250);
      assert.ok(back.every((t) => t.title === "Water plants" && t.notes === "a private note"));
      assert.deepEqual(
        back.map((t) => t.due).sort(),
        gCopies(250)
          .map((t) => t.due)
          .sort(),
      );
    },
  ));

test("Tick on the collapsed row marks every overdue copy done, and one Undo opens them again", () =>
  windowOf({ microsoft: { tasks: mCopies(30) } }, async ({ h, row, write, undo }) => {
    h.state.pageSize = 8;
    const answer = await write("todo_change", {
      todo: (await row("Stretch")).key,
      done: true,
      all: true,
    });
    assert.equal(answer.ok, true);
    assert.equal(answer.todoReceipt.copies.length, 30);
    const statuses = () => [...new Set([...h.state.mTasks.values()].map((t) => t.status))];
    assert.deepEqual(statuses(), ["completed"]);
    assert.equal((await undo()).state, "undone");
    assert.deepEqual(statuses(), ["notStarted"]);
    assert.equal(h.state.mTasks.size, 30);
    const restored = await row("Stretch");
    assert.ok(restored.doneRevision > answer.todoReceipt.revision);
    for (const key of answer.todoReceipt.copies) {
      const [copy] = (await h.planner.windowCard("todo_read", { todo: key })).todos;
      assert.equal(copy.done, false);
      assert.equal(copy.doneRevision, restored.doneRevision);
    }
  }));

test("Delete on a repeating To Do task's row leaves what only shares its name; a task that doesn't repeat stands for no other", () => {
  const plain = (id) => ({ ...mCopies(1)[0], id, recurrence: undefined });
  return windowOf(
    { microsoft: { tasks: [...mCopies(3), plain("plain1"), plain("plain2")] } },
    async ({ h, row, write }) => {
      const one = await row("Stretch");
      assert.equal(one.copies, 3);
      assert.deepEqual(await write("todo_delete", { todo: one.key, all: true }), { ok: true });
      assert.deepEqual([...h.state.mTasks.keys()].sort(), ["plain1", "plain2"]);

      const left = (await h.planner.card("todo_read", {})).todos;
      assert.deepEqual(
        left.map((t) => t.copies),
        [undefined, undefined],
      );
      const before = h.writes().length;
      const answer = await write("todo_delete", { todo: left[0].key, all: true });
      assert.equal(answer.ok, false);
      assert.match(answer.message, /doesn’t repeat/);
      assert.equal(h.writes().length, before);
    },
  );
});

test("a copy that fails is counted, the rest are done, and Undo brings back those that were", () =>
  windowOf({ google: { tasks: gCopies(10) } }, async ({ h, row, write, undo }) => {
    const { key } = await row("Water plants");
    h.state.failWrite = ({ id }) => (id === "c3" ? 412 : undefined);
    const answer = await write("todo_delete", { todo: key, all: true });
    assert.equal(answer.ok, true);
    assert.match(answer.message, /Deleted 9 of 10 overdue copies.*changed since/);
    assert.deepEqual(ids(h.state.tasks), ["c3"]);
    h.state.failWrite = null;
    assert.equal((await undo()).state, "undone");
    assert.equal(h.state.tasks.size, 10);
  }));

test("a dropped line stops the group, says what may have been saved, and keeps Undo for what was", () =>
  windowOf({ google: { tasks: gCopies(40) } }, async ({ h, row, write, undo }) => {
    const { key } = await row("Water plants");
    // Copies go in due order: c11 is the sixth of them.
    h.state.failWrite = ({ id }) => (id === "c11" ? new TypeError("fetch failed") : undefined);
    const answer = await write("todo_delete", { todo: key, all: true });
    const deleted = 40 - h.state.tasks.size;
    assert.ok(deleted >= 5 && deleted < 12, `${deleted} deleted`);
    assert.match(
      answer.message,
      new RegExp(`Deleted ${deleted} of 40 .*1 more may or may not have been`),
    );
    h.state.failWrite = null;
    assert.equal((await undo()).state, "undone");
    assert.equal(h.state.tasks.size, 40);
  }));

test("a provider that asks to slow down is waited for and asked again; one that keeps asking stops the group", async () => {
  await windowOf({ google: { tasks: gCopies(6) } }, async ({ h, waits, row, write }) => {
    const { key } = await row("Water plants");
    let limited = 0;
    h.state.failWrite = () =>
      limited++ < 2
        ? { status: 403, body: { error: { errors: [{ reason: "rateLimitExceeded" }] } } }
        : undefined;
    assert.deepEqual(await write("todo_delete", { todo: key, all: true }), { ok: true });
    assert.equal(h.state.tasks.size, 0);
    assert.ok(waits.length >= 2);
  });
  await windowOf({ google: { tasks: gCopies(20) } }, async ({ h, waits, row, write }) => {
    const { key } = await row("Water plants");
    let writes = 0;
    h.state.failWrite = () => (writes++ < 3 ? undefined : 429);
    const answer = await write("todo_delete", { todo: key, all: true });
    assert.match(answer.message, /Deleted 3 of 20 .*limiting requests/);
    assert.equal(h.state.tasks.size, 17);
    assert.ok(writes < 40, `${writes} tries`);
    assert.ok(waits.length > 0 && Math.max(...waits) > Math.min(...waits), "waits longer");
  });
});

test("an Undo that fails for some keeps them, and the next try makes only those", () =>
  windowOf({ google: { tasks: gCopies(12) } }, async ({ h, row, write, undo }) => {
    await write("todo_delete", { todo: (await row("Water plants")).key, all: true });
    let posts = 0;
    h.state.failWrite = () => (++posts > 7 ? 503 : undefined);
    const first = await undo();
    assert.deepEqual([first.state, first.undoable], ["undo-failed", true]);
    assert.match(first.reason, /7 of 12/);
    assert.equal(h.state.tasks.size, 7);
    // Nothing saved at all is kept for another try too.
    h.state.failWrite = () => 503;
    assert.equal((await undo()).undoable, true);
    h.state.failWrite = null;
    assert.equal((await undo()).state, "undone");
    assert.equal(h.state.tasks.size, 12);
  }));

test("all is only for overdue copies of the account's own list, and the window names no copies", () =>
  run(
    {
      google: { tasks: [...gCopies(3, { assignmentInfo: {} }), ...others()] },
      microsoft: {
        tasks: mCopies(3),
        lists: [{ id: "T1", displayName: "Tasks", isShared: true }],
      },
    },
    async (h) => {
      const all = (await h.planner.readTodos({ fresh: true })).todos;
      for (const [row, why] of [
        [all.find((t) => t.id === "c0"), /shared or assigned/],
        [all.find((t) => t.id === mId(0)), /shared or assigned/],
        [all.find((t) => t.id === "later"), /no overdue copies/],
      ])
        await assert.rejects(h.planner.write({ op: "todo.delete", key: row.key, all: true }), why);
      assert.deepEqual(h.writes(), []);
      const handlers = new Map();
      registerPlanner(h.planner, (channel, fn) => handlers.set(channel, fn));
      const bad = await handlers.get("jai:planner-write")({}, "todo_delete", {
        todo: all[0].key,
        all: true,
        ids: ["today"],
      });
      assert.match(bad.message, /Unknown argument/);
    },
  ));

test("a card asks about the copies it counted: Apply takes those, and none that became overdue since", () =>
  run({ google: { tasks: [...gCopies(4), ...others()] } }, async (h) => {
    const key = (await h.planner.card("todo_read", {})).todos.find((t) => t.copies).key;
    const op = { op: "todo.delete", key, all: true };
    const asked = await h.planner.write(op, { dry: true });
    assert.equal(asked.copies.length, 4);
    assert.deepEqual(h.writes(), []);
    h.state.tasks.set("new", { ...gCopies(1)[0], id: "new", v: 99 });
    h.state.tasks.delete("c0");
    const done = await h.planner.write(op, { expect: asked });
    assert.equal(done.copies.length, 3);
    assert.match(done.reason, /3 of 4/);
    assert.deepEqual(ids(h.state.tasks), ["new", ...OTHERS].sort());
  }));

test("Undo of a tick is finished when a copy was deleted since", () =>
  windowOf({ google: { tasks: gCopies(5) } }, async ({ h, row, write, undo }) => {
    const { key } = await row("Water plants");
    await write("todo_change", { todo: key, done: true, all: true });
    h.state.tasks.delete("c2");
    assert.equal((await undo()).state, "undone");
    assert.deepEqual(
      [...new Set([...h.state.tasks.values()].map((t) => t.status))],
      ["needsAction"],
    );
  }));

test("a one-todo lookup reads no further through finished tasks than before", () =>
  run({ google: { tasks: gCopies(30) } }, async (h) => {
    h.state.pageSize = 2;
    const pages = async (done) => {
      const before = h.requests.length;
      await h.planner.readTodos({ done, fresh: true });
      return h.requests.slice(before).filter((r) => r.path.endsWith("/L1/tasks")).length;
    };
    assert.equal(await pages(false), 15);
    assert.equal(await pages(true), 6);
  }));

test("Stop halts the rest of a group, says how many were done, and tells of each as it is confirmed", () =>
  run({ google: { tasks: gCopies(40) } }, async (h) => {
    const key = (await h.planner.card("todo_read", {})).todos.find((t) => t.copies).key;
    const stop = new AbortController();
    let writes = 0;
    h.state.failWrite = () => void (++writes === 6 && stop.abort());
    const seen = [];
    const done = await h.planner.write(
      { op: "todo.delete", key, all: true },
      {
        signal: stop.signal,
        sending: (c) => seen.push(["sending", c.copies.length, c.of]),
        progress: (c) => seen.push([c.state, c.copies.length, c.of]),
      },
    );
    const deleted = 40 - h.state.tasks.size;
    assert.ok(deleted >= 6 && deleted <= 10, `${deleted} deleted`);
    assert.equal(done.copies.length, deleted);
    assert.match(done.reason, new RegExp(`Deleted ${deleted} of 40 overdue copies\\. Stopped\\.`));
    // Nothing is confirmed when the first request leaves; then each one that was.
    assert.deepEqual(seen[0], ["sending", 0, 40]);
    assert.deepEqual(
      seen.slice(1),
      Array.from({ length: deleted }, (_, i) => ["sending", i + 1, 40]),
    );
  }));

test("a group stopped before anything left changes nothing", () =>
  run({ google: { tasks: gCopies(5) } }, async (h) => {
    const key = (await h.planner.card("todo_read", {})).todos.find((t) => t.copies).key;
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      h.planner.write({ op: "todo.delete", key, all: true }, { signal: stop.signal }),
      /Stopped\. Nothing changed\./,
    );
    assert.deepEqual(h.writes(), []);
  }));

test("a group tick with nothing confirmed is told to the window as unsure, not as nothing changed", () =>
  windowOf({ google: { tasks: gCopies(3) } }, async ({ h, row, write }) => {
    const { key } = await row("Water plants");
    h.state.failWrite = () => new TypeError("fetch failed");
    const answer = await write("todo_change", { todo: key, done: true, all: true });
    assert.deepEqual([answer.ok, answer.unsure], [false, true]);
    assert.doesNotMatch(answer.message, /Nothing changed/);
  }));

const swim = { title: "Swim", date: "2026-12-12", start: "09:00" };
const lunch = { op: "event.create", fields: swim };
const milk = { op: "todo.create", fields: { title: "Milk" } };
/** The default: Outlook for Outlook, Gmail for Google, and `provider` between them. */
const picks = (provider) => async () => ({
  order: [`google:${G}`, "microsoft:abc"],
  google: `google:${G}`,
  microsoft: "microsoft:abc",
  provider,
});
const sentTo = (h) => h.writes().map((w) => new URL(w.url).hostname);

test("a create that names no account goes to the default, and says so; a provider named takes its own", () =>
  run({ defaults: picks("microsoft") }, async (h) => {
    for (const op of [lunch, milk]) {
      const made = await h.planner.write(op);
      assert.deepEqual([made.state, made.account, made.byDefault], ["done", M, true]);
      assert.equal(made.containerMain, true);
    }
    assert.deepEqual(sentTo(h), ["graph.microsoft.com", "graph.microsoft.com"]);
    const google = await h.planner.write({ ...lunch, provider: "google" });
    // The only Google account, so there was nothing to pick between.
    assert.deepEqual([google.account, google.byDefault], [G, undefined]);
    const named = await h.planner.write({ ...milk, account: G });
    assert.deepEqual([named.account, named.byDefault], [G, undefined]);
    // Google names no default list: its first is the main one.
    assert.equal(named.containerMain, true);
  }));

test("one account is not called the default, and a calendar of its own is not the main one", () =>
  run(
    {
      only: "google",
      google: {
        calendars: [
          { id: G, summary: G, accessRole: "owner", primary: true },
          { id: "lectures", summary: "Lectures", accessRole: "owner" },
        ],
      },
    },
    async (h) => {
      const made = await h.planner.write({ ...lunch, calendar: "Lectures" });
      assert.deepEqual(
        [made.byDefault, made.containerName, made.containerMain],
        [undefined, "Lectures", false],
      );
    },
  ));

test("a signed-out default is refused with a card, and nothing is asked of either account", () =>
  run({ defaults: picks("google") }, async (h) => {
    h.state.signedOut = true;
    for (const op of [lunch, milk])
      await assert.rejects(h.planner.write(op), (error) => {
        assert.equal(
          error.message,
          "Your default account is signed out. Nothing was added anywhere else.",
        );
        const { change } = error;
        assert.deepEqual(
          [change.state, change.account, change.title, change.byDefault, change.signIn],
          ["failed", G, op.fields.title, true, true],
        );
        assert.equal(change.day, op.fields.date ?? "");
        return true;
      });
    assert.deepEqual(h.requests, []);
  }));

test("a sign-in the provider dropped since shows the same card, from the first request", () =>
  run({ defaults: picks("google") }, async (h) => {
    h.state.failGet = new AccountReconnectError("Google");
    await assert.rejects(h.planner.write(lunch), (error) => {
      assert.match(error.message, /Your default account is signed out/);
      assert.deepEqual(
        [error.change.title, error.change.signIn, error.change.state],
        ["Swim", true, "failed"],
      );
      return true;
    });
    assert.deepEqual(h.writes(), []);
  }));

test("a card that asked keeps the default's mark when Apply makes it", () =>
  run({ defaults: picks("microsoft") }, async (h) => {
    const asked = await h.planner.write(lunch, { dry: true });
    assert.equal(asked.byDefault, true);
    const made = await h.planner.write(lunch, { expect: asked });
    assert.deepEqual([made.state, made.byDefault], ["done", true]);
  }));

test("the choices mark the default's main calendar and list; a signed-out default marks none", async () => {
  await run({ defaults: picks("microsoft") }, async (h) => {
    const { calendars, lists, unavailable } = await h.planner.choices();
    for (const list of [calendars, lists]) {
      const marked = list.filter((c) => c.preselect);
      assert.deepEqual(
        marked.map((c) => [c.account, c.provider, c.byDefault]),
        [[M, "microsoft", true]],
      );
    }
    assert.equal(unavailable, undefined);
  });
  await run({ defaults: picks("google"), out: G }, async (h) => {
    const { calendars, unavailable } = await h.planner.choices();
    assert.deepEqual(
      calendars.filter((c) => c.preselect),
      [],
    );
    assert.equal(unavailable.calendar, `Your default account (${G}) is signed out.`);
  });
});

test("a create refused for a date that isn't one keeps no such date on its card's record", () =>
  run({ defaults: picks("microsoft") }, async (h) => {
    for (const [op, words] of [
      [{ op: "todo.create", fields: { title: "Milk", due: "tomorrow" } }, /due date/],
      [{ op: "event.create", fields: { title: "Swim", date: "tomorrow", start: "09:00" } }, /day/],
      [
        { op: "event.create", fields: { title: "Swim", date: "2026-12-20", start: "1pm" } },
        /HH:MM/,
      ],
    ])
      await assert.rejects(h.planner.write(op), (error) => {
        assert.match(error.message, words);
        const { change } = error;
        assert.equal(change.state, "refused");
        assert.doesNotMatch(JSON.stringify([change.day, change.after]), /tomorrow|1pm/);
        return true;
      });
    assert.deepEqual(h.writes(), []);
  }));
