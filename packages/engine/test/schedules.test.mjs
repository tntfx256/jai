import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createTransport } from "../../providers/src/index.ts";

// Schedules (src/schedules.ts, docs/schedules-plan.md): stored, run as hidden chats, missed and late runs, the run's outcome from its
// turn, and an agent's card that saves only on the user's click.

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(5);
  }
};

function setup(t, run = async () => "Done.", { clock, engineOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-schedules-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  let now = clock ?? new Date(2026, 11, 8, 8, 0);
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    transport: { run },
    scheduleClock: () => now,
    ...engineOptions,
  });
  const events = [];
  engine.on("schedules", (e) => events.push(e));
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    engine,
    dir,
    events,
    set: (date) => {
      now = date;
    },
  };
}
const weekdays = {
  name: "Morning brief",
  task: "Summarise my day.",
  trigger: { kind: "time", cron: "0 9 * * 1-5" },
};
const runsOf = (engine, id) => engine.schedules.get(id).runs;

test("a schedule is stored, listed with words and its next run, changed and switched off", (t) => {
  const { engine, events } = setup(t);
  const s = engine.schedules.create({ ...weekdays, wake: true });
  assert.equal(s.words, "Weekdays at 09:00");
  assert.equal(new Date(s.next).getHours(), 9);
  assert.equal(s.enabled, true);
  assert.equal(s.wake, true);
  assert.deepEqual(
    engine.schedules.list().map((x) => x.name),
    ["Morning brief"],
  );
  const changed = engine.schedules.update(s.id, { name: "Brief" });
  assert.equal(changed.name, "Brief");
  assert.equal(changed.task, "Summarise my day.");
  const off = engine.schedules.setEnabled(s.id, false);
  assert.equal(off.next, null);
  assert.ok(events.some((e) => e.type === "created") && events.some((e) => e.type === "updated"));
  assert.throws(
    () => engine.schedules.create({ ...weekdays, trigger: { kind: "time", cron: "99 * * * *" } }),
    /out of range/,
  );
  assert.throws(() => engine.schedules.create({ ...weekdays, task: " " }), /needs a task/);
  // An email schedule never wakes the Mac.
  assert.equal(
    engine.schedules.create({ ...weekdays, trigger: { kind: "email", from: "x@y.z" }, wake: true })
      .wake,
    false,
  );
});

test("a due time runs as a hidden chat with the task, and the run ends done", async (t) => {
  const seen = [];
  const { engine, set } = setup(t, async ({ messages }) => {
    seen.push(messages.findLast((m) => m.role === "user").content);
    return "Here is your day.";
  });
  const s = engine.schedules.create(weekdays);
  set(new Date(2026, 11, 8, 9, 0, 20));
  engine.schedules.check();
  await until(() => runsOf(engine, s.id)[0]?.state === "done");
  const [run] = runsOf(engine, s.id);
  assert.equal(run.cause, "time");
  assert.equal(run.reason, null);
  assert.deepEqual(seen, ["Summarise my day."]);
  // Not in the chat list, the summaries or the layout; its chat names the schedule.
  assert.equal(engine.listChats().length, 0);
  assert.equal(engine.listChatSummaries().length, 0);
  assert.deepEqual(engine.getLayout().items[""], []);
  const chat = engine.getChat(run.chatId);
  assert.equal(chat.scheduleId, s.id);
  assert.match(chat.title, /^Morning brief · /);
  assert.equal(engine.schedules.runOfChat(run.chatId).schedule.id, s.id);
  // A second check in the same minute starts nothing.
  engine.schedules.check();
  assert.equal(runsOf(engine, s.id).length, 1);
});

test("after a sleep: the latest due time runs late, the earlier ones are missed", async (t) => {
  const { engine, set } = setup(t);
  const s = engine.schedules.create(weekdays);
  // Tue 08:00 → Fri 11:30: Tue, Wed, Thu, Fri at 09:00 were due.
  set(new Date(2026, 11, 11, 11, 30));
  engine.schedules.check();
  await until(() => runsOf(engine, s.id).some((r) => r.state === "done"));
  const runs = runsOf(engine, s.id);
  assert.deepEqual(
    runs.map((r) => r.state),
    ["done", "missed", "missed", "missed"],
  );
  assert.match(runs[0].reason, /^Ran 2h 30m late: JAI wasn't running or the Mac was asleep\.$/);
  assert.match(runs[1].reason, /Only the latest missed run is made up/);
});

test("a fire while a run works is missed, Run Now refuses, and a failed turn fails the run with its error", async (t) => {
  let release;
  let calls = 0;
  const { engine, set } = setup(t, async () => {
    calls++;
    if (calls === 1) await new Promise((r) => (release = r));
    if (calls === 2) throw new Error("The account is out of credit.");
    return "ok";
  });
  const s = engine.schedules.create({ ...weekdays, trigger: { kind: "time", cron: "* * * * *" } });
  set(new Date(2026, 11, 8, 8, 1));
  engine.schedules.check();
  await until(() => release);
  set(new Date(2026, 11, 8, 8, 2));
  engine.schedules.check();
  assert.equal(runsOf(engine, s.id)[0].state, "missed");
  assert.equal(runsOf(engine, s.id)[0].reason, "The run before was still working.");
  assert.throws(() => engine.schedules.runNow(s.id), /still working/);
  assert.equal(engine.schedules.attention(), "working");
  assert.equal(engine.schedules.working(), true);
  release();
  await until(() => runsOf(engine, s.id).some((r) => r.state === "done"));
  assert.equal(engine.schedules.working(), false);
  const again = engine.schedules.runNow(s.id, true);
  assert.equal(again.cause, "again");
  await until(() => runsOf(engine, s.id).some((r) => r.state === "failed"));
  const failed = runsOf(engine, s.id).find((r) => r.state === "failed");
  assert.match(failed.reason, /out of credit/);
  assert.equal(engine.schedules.attention(), "failed");
  engine.schedules.markSeen();
  assert.equal(engine.schedules.attention(), null);
});

test("an Automatic schedule without a Router pauses on multiple models until the user pins one", async (t) => {
  const calls = [];
  const alternate = { ...route, id: "test:alternate", model: "alternate" };
  const { engine, set } = setup(
    t,
    async ({ route }) => {
      calls.push(route.id);
      return "Done.";
    },
    { engineOptions: { routers: {}, routes: [route, alternate] } },
  );
  const schedule = engine.schedules.create(weekdays);
  engine.schedules.runNow(schedule.id);
  await until(() => runsOf(engine, schedule.id)[0]?.state === "failed");
  assert.equal(engine.schedules.get(schedule.id).schedule.enabled, false);
  assert.match(runsOf(engine, schedule.id)[0].reason, /Choose a model or install a Router plugin/);
  assert.deepEqual(calls, []);
  set(new Date(2026, 11, 8, 10, 0));
  engine.schedules.check();
  assert.equal(runsOf(engine, schedule.id).length, 1);
  engine.schedules.update(schedule.id, { route: alternate.id, enabled: true });
  engine.schedules.runNow(schedule.id);
  await until(() => runsOf(engine, schedule.id)[0]?.state === "done");
  assert.deepEqual(calls, [alternate.id]);
});

test("a stopped run is stopped; a run cut by a quit is failed at the next launch", async (t) => {
  const { engine, dir } = setup(t, async ({ signal }) => {
    await new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  });
  const s = engine.schedules.create(weekdays);
  const run = engine.schedules.runNow(s.id);
  await until(() => engine.runs.has(run.chatId));
  assert.equal(engine.schedules.stopRun(run.id), true);
  await until(() => runsOf(engine, s.id)[0].state === "stopped");
  // A working row left by a quit.
  engine.db
    .prepare("UPDATE schedule_runs SET state='working',ended_at=NULL WHERE id=?")
    .run(run.id);
  const again = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    transport: { run: async () => "ok" },
  });
  t.after(() => again.close());
  const [after] = again.schedules.get(s.id).runs;
  assert.equal(after.state, "failed");
  assert.equal(after.reason, "JAI quit during the run.");
});

test("an email run gets the task and the email as data; deleting a schedule deletes its run chats", async (t) => {
  const seen = [];
  const { engine } = setup(t, async ({ messages }) => {
    seen.push(messages.findLast((m) => m.role === "user").content);
    return "Filed.";
  });
  const s = engine.schedules.create({
    ...weekdays,
    name: "Invoices",
    trigger: { kind: "email", from: "billing@hetzner.com" },
  });
  assert.equal(s.words, "Email from billing@hetzner.com");
  assert.equal(engine.schedules.list()[0].next, null);
  const run = engine.schedules.fireEmail(s.id, {
    from: "Hetzner <billing@hetzner.com>",
    subject: "Invoice 42",
    data: "EMAIL BLOCK",
  });
  await until(() => runsOf(engine, s.id)[0].state === "done");
  assert.deepEqual(seen, ["Summarise my day.\n\nEMAIL BLOCK"]);
  assert.deepEqual(runsOf(engine, s.id)[0].email, {
    from: "Hetzner <billing@hetzner.com>",
    subject: "Invoice 42",
  });
  await engine.schedules.remove(s.id);
  assert.throws(() => engine.getChat(run.chatId), /Chat not found/);
  assert.equal(engine.schedules.list().length, 0);
});

test("a run is deleted with its chat, a run that works is refused, and the schedule and its other runs stay", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const { engine, events } = setup(t, async () => {
    if (++calls === 2) await gate;
    return "Done.";
  });
  const s = engine.schedules.create(weekdays);
  const first = engine.schedules.runNow(s.id);
  await until(() => runsOf(engine, s.id)[0].state === "done");
  const second = engine.schedules.runNow(s.id);
  await until(() => engine.runs.has(second.chatId));
  // Working: refused, and nothing is lost.
  await assert.rejects(engine.schedules.removeRun(second.id), /Stop the run first/);
  assert.equal(runsOf(engine, s.id).length, 2);
  release();
  await until(() => runsOf(engine, s.id).every((r) => r.state === "done"));
  events.length = 0;
  await engine.schedules.removeRun(first.id);
  assert.deepEqual(
    runsOf(engine, s.id).map((r) => r.id),
    [second.id],
  );
  assert.throws(() => engine.getChat(first.chatId), /Chat not found/);
  assert.ok(engine.getChat(second.chatId));
  assert.ok(events.some((e) => e.scheduleId === s.id && e.type === "runs"));
  assert.equal(engine.schedules.get(s.id).schedule.last.id, second.id);
  await assert.rejects(engine.schedules.removeRun(first.id), /Run not found/);
  // A chat that cannot be deleted keeps its run in the list, so deleting it can be tried again.
  const real = engine.deleteChat.bind(engine);
  engine.deleteChat = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(engine.schedules.removeRun(second.id), /disk full/);
  assert.deepEqual(
    runsOf(engine, s.id).map((r) => r.id),
    [second.id],
  );
  engine.deleteChat = real;
  // A missed run has no chat: its row goes.
  engine.db
    .prepare(
      "INSERT INTO schedule_runs(id,schedule_id,cause,state,due_at,reason,created_at) VALUES('missed1',?,'time','missed',?,'The Mac was off.',?)",
    )
    .run(
      s.id,
      new Date(2026, 11, 8, 8, 0).toISOString(),
      new Date(2026, 11, 8, 8, 0).toISOString(),
    );
  await engine.schedules.removeRun("missed1");
  assert.equal(
    runsOf(engine, s.id).some((r) => r.id === "missed1"),
    false,
  );
});

test("Run Now with an email runs with it as data, Run Again repeats it, and Run Now alone has none", async (t) => {
  const seen = [];
  const { engine } = setup(t, async ({ messages }) => {
    seen.push(messages.findLast((m) => m.role === "user").content);
    return "Filed.";
  });
  const s = engine.schedules.create({
    ...weekdays,
    name: "Invoices",
    trigger: { kind: "email", from: "hetzner" },
  });
  const run = engine.schedules.runNow(s.id, false, {
    from: "Hetzner <billing@hetzner.com>",
    subject: "Invoice 42",
    date: "2026-12-09T08:00:00Z",
    data: "EMAIL BLOCK",
  });
  await until(() => runsOf(engine, s.id)[0].state === "done");
  assert.deepEqual(seen, ["Summarise my day.\n\nEMAIL BLOCK"]);
  const [first] = runsOf(engine, s.id);
  assert.equal(first.cause, "now");
  assert.deepEqual(first.email, {
    from: "Hetzner <billing@hetzner.com>",
    subject: "Invoice 42",
    date: "2026-12-09T08:00:00Z",
  });
  engine.schedules.runNow(s.id, run.id);
  await until(() => seen.length === 2 && runsOf(engine, s.id)[0].state === "done");
  assert.equal(seen[1], seen[0]);
  assert.equal(runsOf(engine, s.id)[0].cause, "again");
  // With no email, as before: the task alone.
  engine.schedules.runNow(s.id);
  await until(() => seen.length === 3 && runsOf(engine, s.id)[0].state === "done");
  assert.equal(seen[2], "Summarise my day.");
  assert.equal(runsOf(engine, s.id)[0].email ?? null, null);
});

test("wake times: switched-on time schedules that wake, a minute early, soonest first", (t) => {
  const { engine } = setup(t);
  engine.schedules.create({ ...weekdays, wake: true });
  engine.schedules.create({
    ...weekdays,
    name: "Quiet",
    trigger: { kind: "time", cron: "0 7 * * *" },
  });
  const times = engine.schedules.wakeTimes(3);
  assert.deepEqual(
    times.map((d) => `${d.getDate()} ${d.getHours()}:${d.getMinutes()}`),
    ["8 8:59", "9 8:59", "10 8:59"],
  );
  const due = engine.schedules.nextWakeRun();
  assert.equal(`${due.getDate()} ${due.getHours()}:${due.getMinutes()}`, "8 9:0");
});

// ---- An agent's card.

function agentSetup(t, script) {
  let turn = 0;
  const ctx = setup(t, async ({ tools, messages }) => script(++turn, tools, messages));
  return ctx;
}
const asTool = ({ task, ...rest }) => ({ ...rest, message: task });
const call = (tools, name, args) =>
  tools.call({ id: `${name}-${Math.random()}`, name, arguments: args });

test("the preview refuses model requests to enable automatic wake", async (t) => {
  const outcomes = [];
  const { engine } = agentSetup(t, async (_turn, tools) => {
    const [saved] = JSON.parse((await call(tools, "schedule_list", {})).content);
    outcomes.push(await call(tools, "schedule_create", { ...asTool(weekdays), wake: true }));
    outcomes.push(await call(tools, "schedule_change", { id: saved.id, wake: true }));
    return "OK";
  });
  const saved = engine.schedules.create(weekdays);
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Enable automatic wake.");
  assert.equal(outcomes.length, 2);
  for (const result of outcomes) {
    assert.equal(result.isError, true);
    assert.match(result.content, /coming soon/);
  }
  assert.equal(engine.schedules.get(saved.id).schedule.wake, false);
  assert.equal(engine.getChat(chat.id).decision, null);
});

test("schedule_create opens a card; Save Schedule saves it and records the chat that made it", async (t) => {
  const results = [];
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      assert.ok(tools.definitions.some((d) => d.name === "schedule_create"));
      // Runs are read only in a schedule's own chat (docs/design/schedule-chat.md).
      assert.ok(!tools.definitions.some((d) => d.name === "schedule_runs"));
      results.push(
        await call(tools, "schedule_create", { ...asTool(weekdays), model: "automatic" }),
      );
      return "Here is the schedule; save it if it looks right.";
    }
    return "Saved.";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Brief me every weekday at nine.");
  assert.equal(results[0].isError, false, results[0].content);
  assert.equal(engine.schedules.list().length, 0, "nothing is saved before the click");
  const decision = engine.getChat(chat.id).decision;
  assert.equal(decision.card, "schedule");
  assert.deepEqual(decision.options, ["Save Schedule", "Don't Save"]);
  let [card] = engine
    .toolActivity(chat.id)
    .filter((a) => a.scheduleCard)
    .map((a) => a.scheduleCard);
  assert.equal(card.state, "asking");
  assert.equal(card.words, "Weekdays at 09:00");
  engine.answerDecision(decision.id, 0);
  const [saved] = engine.schedules.list();
  assert.equal(saved.name, "Morning brief");
  assert.equal(saved.madeBy.chatId, chat.id);
  [card] = engine
    .toolActivity(chat.id)
    .filter((a) => a.scheduleCard)
    .map((a) => a.scheduleCard);
  assert.equal(card.state, "done");
  assert.equal(card.scheduleId, saved.id);
  await engine.whenIdle();
});

test("Don't Save and a typed answer leave the schedules as they were", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn % 2 === 1) await call(tools, "schedule_create", asTool(weekdays));
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "one");
  engine.answerDecision(engine.getChat(chat.id).decision.id, 1);
  await engine.whenIdle();
  await engine.send(chat.id, "two");
  // Typing "Save Schedule" is words, not the click.
  await engine.send(chat.id, "Save Schedule");
  await engine.whenIdle();
  assert.equal(engine.schedules.list().length, 0);
  const states = engine
    .toolActivity(chat.id)
    .filter((a) => a.scheduleCard)
    .map((a) => a.scheduleCard.state);
  assert.deepEqual(states, ["declined", "declined"]);
});

test("schedule_change and schedule_delete save on the click; a second card in one turn is refused", async (t) => {
  let id;
  const results = [];
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      const list = JSON.parse((await call(tools, "schedule_list", {})).content);
      id = list[0].id;
      results.push(
        await call(tools, "schedule_change", { id, trigger: { kind: "time", cron: "30 8 * * *" } }),
      );
      results.push(await call(tools, "schedule_delete", { id }));
    }
    if (turn === 3) results.push(await call(tools, "schedule_delete", { id }));
    return "ok";
  });
  engine.schedules.create(weekdays);
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Make it 8:30 daily.");
  assert.equal(results[0].isError, false);
  assert.equal(results[1].isError, true);
  assert.match(results[1].content, /already open/);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  const [changed] = engine.schedules.list();
  assert.equal(changed.words, "Every day at 08:30");
  assert.equal(changed.changedBy.chatId, chat.id);
  await engine.send(chat.id, "Now delete it.");
  assert.deepEqual(engine.getChat(chat.id).decision.options, ["Delete", "Keep It"]);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  assert.equal(engine.schedules.list().length, 0);
});

test("a run's chat is not offered the schedule tools", async (t) => {
  const offered = [];
  const { engine } = agentSetup(t, async (_turn, tools) => {
    offered.push(tools.definitions.some((d) => d.name.startsWith("schedule_")));
    return "ok";
  });
  const s = engine.schedules.create(weekdays);
  engine.schedules.runNow(s.id);
  await until(() => runsOf(engine, s.id)[0].state === "done");
  const chat = engine.createChat("Plain");
  await engine.send(chat.id, "hi");
  assert.deepEqual(offered, [false, true]);
});

test("a run whose agent asked the user is waiting, and ends when the answer's turn does", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      await call(tools, "ask_user", {
        question: "Which inbox?",
        options: ["Work", "Home"],
        recommended: 1,
      });
      return "I asked.";
    }
    return "Done.";
  });
  const s = engine.schedules.create(weekdays);
  const run = engine.schedules.runNow(s.id);
  await until(() => runsOf(engine, s.id)[0].state === "waiting");
  assert.equal(engine.schedules.working(), false);
  engine.answerDecision(engine.getChat(run.chatId).decision.id, 0);
  await until(() => runsOf(engine, s.id)[0].state === "done");
});

test("a change saved after the user's own edit keeps the edit, and changes only what the agent asked", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      const [s] = JSON.parse((await call(tools, "schedule_list", {})).content);
      await call(tools, "schedule_change", { id: s.id, name: "Brief" });
    }
    return "ok";
  });
  const s = engine.schedules.create(weekdays);
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Rename it.");
  engine.schedules.update(s.id, { task: "Edited by hand." });
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  const [after] = engine.schedules.list();
  assert.equal(after.name, "Brief");
  assert.equal(after.task, "Edited by hand.");
});

test("a waiting run holds up no other run, and leaves no waiting words once it ends", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      await call(tools, "ask_user", { question: "Which?", options: ["A", "B"], recommended: 1 });
      return "asked";
    }
    return "Done.";
  });
  const s = engine.schedules.create(weekdays);
  const first = engine.schedules.runNow(s.id);
  await until(() => runsOf(engine, s.id)[0].state === "waiting");
  const second = engine.schedules.runNow(s.id);
  await until(() => runsOf(engine, s.id).find((r) => r.id === second.id)?.state === "done");
  engine.answerDecision(engine.getChat(first.chatId).decision.id, 0);
  await until(() => runsOf(engine, s.id).find((r) => r.id === first.id)?.state === "done");
  assert.equal(runsOf(engine, s.id).find((r) => r.id === first.id).reason, null);
});

test("each email has its own run; Run Again repeats an email run with its email; older mail starts nothing", async (t) => {
  const seen = [];
  let release;
  const { engine, set } = setup(t, async ({ messages }) => {
    seen.push(messages.findLast((m) => m.role === "user").content);
    if (seen.length === 1) await new Promise((r) => (release = r));
    return "ok";
  });
  const s = engine.schedules.create({ ...weekdays, trigger: { kind: "email" } });
  set(new Date(2026, 11, 8, 9, 0));
  const mail = (n) => ({
    from: "a@b.c",
    subject: `S${n}`,
    date: new Date(2026, 11, 8, 8, 30).toISOString(),
    data: `EMAIL ${n}`,
  });
  const one = engine.schedules.fireEmail(s.id, mail(1));
  await until(() => release);
  engine.schedules.fireEmail(s.id, mail(2));
  await until(() => seen.length === 2);
  release();
  await until(() => runsOf(engine, s.id).every((r) => r.state === "done"));
  engine.schedules.runNow(s.id, one.id);
  await until(() => seen.length === 3);
  assert.equal(seen[2], "Summarise my day.\n\nEMAIL 1");
  assert.equal(
    engine.schedules.fireEmail(s.id, { ...mail(4), date: new Date(2026, 11, 7).toISOString() }),
    null,
  );
});

test("emails that come together run three at a time; the rest are Missed with their email, and Run Again sends it", async (t) => {
  const releases = [];
  const seen = [];
  const { engine, set } = setup(t, async ({ messages }) => {
    seen.push(messages.findLast((m) => m.role === "user").content);
    if (seen.length <= 3) await new Promise((r) => releases.push(r));
    return "ok";
  });
  const s = engine.schedules.create({ ...weekdays, trigger: { kind: "email" } });
  set(new Date(2026, 11, 8, 9, 0));
  const mail = (n) => ({
    from: "a@b.c",
    subject: `S${n}`,
    date: new Date(2026, 11, 8, 8, 30).toISOString(),
    data: `EMAIL ${n}`,
  });
  for (let n = 1; n <= 5; n++) engine.schedules.fireEmail(s.id, mail(n));
  await until(() => releases.length === 3);
  const missed = runsOf(engine, s.id).filter((r) => r.state === "missed");
  assert.equal(missed.length, 2);
  assert.match(missed[0].reason, /^3 runs of this schedule were working/);
  releases.forEach((r) => r());
  await until(() => runsOf(engine, s.id).filter((r) => r.state === "done").length === 3);
  engine.schedules.runNow(s.id, missed[0].id);
  await until(() => seen.length === 4);
  assert.match(seen[3], /EMAIL [45]$/);
});

test("opening at login follows whether a schedule is on until the person chooses, and their choice is kept", (t) => {
  const { engine } = setup(t);
  assert.equal(engine.schedules.openAtLogin(), null);
  assert.equal(engine.schedules.wantsLogin(), false);
  const s = engine.schedules.create(weekdays);
  assert.equal(engine.schedules.wantsLogin(), true);
  engine.schedules.setOpenAtLogin(false);
  assert.equal(engine.schedules.openAtLogin(), false);
  assert.equal(engine.schedules.wantsLogin(), false);
  engine.schedules.setEnabled(s.id, false);
  engine.schedules.setOpenAtLogin(true);
  assert.equal(engine.schedules.wantsLogin(), true);
});

// ---- A schedule's own chat (docs/design/schedule-chat.md).

test("a schedule's chat is made once, stays out of the chat list, is not a run, and is told what it is about", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create(weekdays);
  const chatId = engine.schedules.chatOf(s.id);
  assert.equal(engine.schedules.chatOf(s.id), chatId, "the same chat each time");
  assert.equal(engine.schedules.scheduleOfChat(chatId), s.id);
  assert.equal(engine.schedules.runOfChat(chatId), null, "not a run");
  assert.ok(!engine.listChats().some((c) => c.id === chatId));
  assert.equal(engine.getChat(chatId).scheduleId, s.id);
  const context = engine.roleContext(chatId);
  assert.match(context.roleInstructions.join("\n"), /schedule_runs/);
  assert.match(context.volatile.join("\n"), new RegExp(s.id));
  assert.equal(engine.roleContext(engine.createChat("Other").id), null);
});

test("a schedule's chat lists its runs, reads a run's chat, and is refused another schedule's run", async (t) => {
  const results = {};
  let runChat, otherRun;
  const { engine } = agentSetup(t, async (turn, tools, messages) => {
    const last = messages.at(-1)?.content ?? "";
    if (/^Summarise|^Other/.test(String(last))) return "Two commits; CI is red.";
    results.offered = tools.definitions.map((d) => d.name);
    results.runs = JSON.parse((await call(tools, "schedule_runs", { id: results.id })).content);
    results.read = await call(tools, "chat_read", { id: runChat });
    results.refused = await call(tools, "chat_read", { id: otherRun });
    return "It ran once and found CI red.";
  });
  const s = engine.schedules.create(weekdays);
  const other = engine.schedules.create({ ...weekdays, name: "Other", task: "Other task." });
  results.id = s.id;
  runChat = engine.schedules.runNow(s.id).chatId;
  otherRun = engine.schedules.runNow(other.id).chatId;
  await until(() => runsOf(engine, s.id)[0].state === "done");
  await until(() => runsOf(engine, other.id)[0].state === "done");
  const chatId = engine.schedules.chatOf(s.id);
  await engine.send(chatId, "How has it been doing?");
  await engine.whenIdle();
  for (const name of ["schedule_runs", "schedule_change", "schedule_delete", "chat_read"])
    assert.ok(results.offered.includes(name), name);
  assert.equal(results.runs.length, 1);
  assert.equal(results.runs[0].state, "done");
  assert.equal(results.runs[0].chatId, runChat);
  assert.equal(results.runs[0].link, `jai:chat/${runChat}`);
  assert.equal(results.read.isError, false, results.read.content);
  assert.match(results.read.content, /CI is red/);
  assert.equal(results.refused.isError, true);
});

test("a change from a schedule's chat shows each field as it was and as it will be", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      const [s] = JSON.parse((await call(tools, "schedule_list", {})).content);
      await call(tools, "schedule_change", {
        id: s.id,
        trigger: { kind: "time", cron: "30 8 * * 1-5" },
        enabled: false,
      });
    }
    return "ok";
  });
  const s = engine.schedules.create(weekdays);
  const chatId = engine.schedules.chatOf(s.id);
  await engine.send(chatId, "Run it at 08:30 and pause it for now.");
  const card = () =>
    engine
      .toolActivity(chatId)
      .map((a) => a.scheduleCard)
      .find(Boolean);
  assert.deepEqual(card().changes, [
    { label: "Starts", was: "Weekdays at 09:00", now: "Weekdays at 08:30" },
    { label: "Runs", was: "On", now: "Paused" },
  ]);
  engine.answerDecision(engine.getChat(chatId).decision.id, 0);
  await engine.whenIdle();
  const [saved] = engine.schedules.list();
  assert.equal(saved.words, "Weekdays at 08:30");
  assert.equal(saved.enabled, false);
  assert.equal(card().state, "done");
  assert.equal(card().changes[0].was, "Weekdays at 09:00", "the card keeps what it was");
});

test("deleting a schedule from its own chat deletes its runs' chats, and its own chat once the answer's turn ends", async (t) => {
  let turns = 0;
  const { engine } = agentSetup(t, async (turn, tools, messages) => {
    if (String(messages.at(-1)?.content ?? "").startsWith("Summarise")) return "ran";
    turns++;
    if (turns === 1) {
      const [s] = JSON.parse((await call(tools, "schedule_list", {})).content);
      await call(tools, "schedule_delete", { id: s.id });
    }
    return "ok";
  });
  const s = engine.schedules.create(weekdays);
  const runChat = engine.schedules.runNow(s.id).chatId;
  await until(() => runsOf(engine, s.id)[0].state === "done");
  const chatId = engine.schedules.chatOf(s.id);
  await engine.send(chatId, "Delete it.");
  engine.answerDecision(engine.getChat(chatId).decision.id, 0);
  assert.equal(engine.schedules.list().length, 0);
  await engine.whenIdle();
  await until(() => {
    try {
      engine.getChat(runChat);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(turns, 2, "the answer's turn ran in the chat");
  await until(() => {
    try {
      engine.getChat(chatId);
      return false;
    } catch {
      return true;
    }
  });
});

test("deleting a schedule from its page deletes its own chat too", async (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create(weekdays);
  const chatId = engine.schedules.chatOf(s.id);
  await engine.schedules.remove(s.id);
  assert.throws(() => engine.getChat(chatId));
});

test("a schedule's chat reads its own schedule's runs only", async (t) => {
  let result;
  const { engine } = agentSetup(t, async (_turn, tools) => {
    result = await call(tools, "schedule_runs", { id: other.id });
    return "ok";
  });
  const s = engine.schedules.create(weekdays);
  const other = engine.schedules.create({ ...weekdays, name: "Other" });
  await engine.send(engine.schedules.chatOf(s.id), "And the other one?");
  await engine.whenIdle();
  assert.equal(result.isError, true);
  assert.match(result.content, /own schedule only/);
});

test("on start, chats of a schedule that is gone are deleted; a schedule's and its runs' chats stay", async (t) => {
  const { engine, dir } = setup(t);
  const kept = engine.schedules.create(weekdays);
  const keptChat = engine.schedules.chatOf(kept.id);
  const gone = engine.schedules.create({ ...weekdays, name: "Gone" });
  const left = engine.schedules.chatOf(gone.id);
  // As if the app quit before the chat's last turn ended: the schedule is deleted, its chat is not.
  engine.db.prepare("DELETE FROM schedules WHERE id=?").run(gone.id);
  // The next launch: another engine on the same database.
  const tools = createMacTools({ workspaceRoot: dir });
  const again = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: tools,
    transport: { run: async () => "ok" },
  });
  t.after(async () => {
    again.close();
    await tools.shutdown();
  });
  await until(() => {
    try {
      again.getChat(left);
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(again.getChat(keptChat).scheduleId, kept.id);
});

// ---- An email trigger's account (docs/planner-plan.md, part 1).

const mailTrigger = { kind: "email", from: "billing@hetzner.com" };

test("an email trigger carries its account: kept as an address in lower case, refused when it isn't one", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: { ...mailTrigger, account: " Nick@Example.COM " },
  });
  assert.deepEqual(s.trigger, {
    kind: "email",
    from: "billing@hetzner.com",
    account: "nick@example.com",
  });
  for (const account of ["gmail", "a b@example.com", `${"a".repeat(320)}@example.com`])
    assert.throws(
      () => engine.schedules.create({ ...weekdays, trigger: { ...mailTrigger, account } }),
      /mailbox's address/,
      account,
    );
  // A time trigger has no account to carry.
  const timed = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "time", cron: "0 9 * * *", account: "x@example.com" },
  });
  assert.equal("account" in timed.trigger, false);
});

test("a change to an email trigger keeps the schedule's account unless it names one; '' clears it", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: { ...mailTrigger, account: "second@example.com" },
  });
  const changed = engine.schedules.update(s.id, { trigger: { kind: "email", subject: "Invoice" } });
  assert.deepEqual(changed.trigger, {
    kind: "email",
    subject: "Invoice",
    account: "second@example.com",
  });
  assert.equal(
    engine.schedules.update(s.id, { name: "Renamed" }).trigger.account,
    "second@example.com",
  );
  assert.equal(
    engine.schedules.update(s.id, { trigger: { kind: "email", account: "Other@Example.com" } })
      .trigger.account,
    "other@example.com",
  );
  assert.equal(
    "account" in engine.schedules.update(s.id, { trigger: { kind: "email", account: "" } }).trigger,
    false,
  );
});

// ---- An email trigger's sources (docs/design/schedules.md).

const jobSources = [
  { from: "jobalerts-noreply@linkedin.com", account: "A@Gmail.com" },
  { from: "arc.dev", account: "a@gmail.com" },
  { from: "toptal.com", account: "B@Outlook.com", provider: "microsoft" },
];

test("an email trigger can have several sources, each with its own account; one source is saved as the trigger's own fields", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", sources: jobSources },
  });
  assert.deepEqual(s.trigger, {
    kind: "email",
    sources: [
      { from: "jobalerts-noreply@linkedin.com", account: "a@gmail.com" },
      { from: "arc.dev", account: "a@gmail.com" },
      { from: "toptal.com", account: "b@outlook.com", provider: "microsoft" },
    ],
  });
  assert.equal(
    s.words,
    "Email from jobalerts-noreply@linkedin.com, arc.dev or toptal.com, in 2 accounts",
  );
  // One source given as sources is the same as the fields on the trigger, as every schedule was saved before.
  const one = engine.schedules.create({
    ...weekdays,
    name: "One",
    trigger: { kind: "email", sources: [{ from: "arc.dev", account: "a@gmail.com" }] },
  });
  assert.deepEqual(one.trigger, { kind: "email", from: "arc.dev", account: "a@gmail.com" });
  assert.equal(one.words, "Email from arc.dev");
  // Words for a source with a subject, one with neither fields' worth of From, and the same mailbox twice.
  assert.equal(
    engine.schedules.create({
      ...weekdays,
      name: "Words",
      trigger: {
        kind: "email",
        sources: [{ from: "billing@hetzner.com", subject: "Invoice" }, { subject: "Receipt" }],
      },
    }).words,
    "Email from billing@hetzner.com about “Invoice” or anyone about “Receipt”",
  );
});

test("sources are checked: at least one, at most ten, each asking for something, and not beside the trigger's own fields", (t) => {
  const { engine } = setup(t);
  const make = (trigger) => () => engine.schedules.create({ ...weekdays, trigger });
  assert.throws(make({ kind: "email", sources: [] }), /at least one source/);
  assert.throws(
    make({
      kind: "email",
      sources: Array.from({ length: 11 }, (_, i) => ({ from: `s${i}.test` })),
    }),
    /at most 10 sources/,
  );
  assert.throws(
    make({ kind: "email", sources: [{ from: "a.test" }, {}] }),
    /needs a from or a subject/,
  );
  assert.throws(
    make({ kind: "email", from: "a.test", sources: [{ from: "b.test" }] }),
    /not beside it/,
  );
  assert.throws(make({ kind: "email", sources: ["a.test"] }), /A source is an object/);
  assert.throws(
    make({ kind: "email", sources: [{ from: "a.test", account: "nobody" }] }),
    /mailbox's address/,
  );
  assert.throws(
    make({ kind: "email", sources: [{ from: "a.test", provider: "yahoo" }] }),
    /"google" or "microsoft"/,
  );
  // One source with nothing still takes every email, as it always did.
  assert.equal(make({ kind: "email", sources: [{}] })().words, "Any email");
});

test("a change keeps a source's account by its From, never by its place, and asks when it can't tell", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", sources: jobSources },
  });
  assert.deepEqual(engine.schedules.update(s.id, { name: "Renamed" }).trigger, s.trigger);
  // Reordered and with one dropped: each keeps the account of the source with its From.
  const reordered = engine.schedules.update(s.id, {
    trigger: {
      kind: "email",
      sources: [{ from: "toptal.com", subject: "New Job" }, { from: "ARC.dev" }],
    },
  });
  assert.deepEqual(reordered.trigger.sources, [
    { from: "toptal.com", subject: "New Job", account: "b@outlook.com", provider: "microsoft" },
    { from: "ARC.dev", account: "a@gmail.com" },
  ]);
  // A source whose From isn't there, in a schedule that reads two mailboxes: which one is not known.
  assert.throws(
    () =>
      engine.schedules.update(s.id, {
        trigger: { kind: "email", sources: [{ from: "new.test" }] },
      }),
    /more than one mailbox: give an account for the source from new.test/,
  );
  // Named, it is the one named; and a provider can be named with it.
  const named = engine.schedules.update(s.id, {
    trigger: {
      kind: "email",
      sources: [{ from: "new.test", account: "c@gmail.com" }, { from: "arc.dev" }],
    },
  });
  assert.equal(named.trigger.sources[0].account, "c@gmail.com");
  // With one mailbox read by all, a new source reads it too.
  const one = engine.schedules.create({
    ...weekdays,
    name: "One mailbox",
    trigger: {
      kind: "email",
      sources: [
        { from: "a.test", account: "x@y.test", provider: "microsoft" },
        { from: "b.test", account: "x@y.test", provider: "microsoft" },
      ],
    },
  });
  assert.deepEqual(
    engine.schedules.update(one.id, {
      trigger: { kind: "email", sources: [{ from: "a.test" }, { from: "c.test" }] },
    }).trigger.sources,
    [
      { from: "a.test", account: "x@y.test", provider: "microsoft" },
      { from: "c.test", account: "x@y.test", provider: "microsoft" },
    ],
  );
  // The trigger's own fields, or none, would drop all but one of the sources unseen.
  for (const trigger of [{ kind: "email", subject: "Invoice" }, { kind: "email" }])
    assert.throws(
      () => engine.schedules.update(s.id, { trigger }),
      /several sources: change them with sources/,
    );
  // Back to one source, by sources.
  assert.deepEqual(
    engine.schedules.update(s.id, {
      trigger: { kind: "email", sources: [{ from: "arc.dev" }] },
    }).trigger,
    { kind: "email", from: "arc.dev", account: "a@gmail.com" },
  );
});

test("an agent's change of sources saves the accounts its card showed, even if the schedule changed meanwhile", async (t) => {
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1)
      await call(tools, "schedule_change", {
        id: engine.schedules.list()[0].id,
        trigger: { kind: "email", sources: [{ from: "toptal.com" }, { from: "arc.dev" }] },
      });
    return "ok";
  });
  const made = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", sources: jobSources },
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Drop LinkedIn.");
  // The schedule is changed before the click: it now reads one mailbox only.
  engine.schedules.update(made.id, {
    trigger: { kind: "email", sources: [{ from: "toptal.com", account: "z@gmail.com" }] },
  });
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  assert.deepEqual(engine.schedules.list()[0].trigger.sources, [
    { from: "toptal.com", account: "b@outlook.com", provider: "microsoft" },
    { from: "arc.dev", account: "a@gmail.com" },
  ]);
});

test("a schedule with several sources lets as many emails work at once as it has sources", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { engine } = setup(t, async () => {
    await gate;
    return "Done.";
  });
  const email = (n) => ({ from: "a.test", subject: `Mail ${n}`, data: "d" });
  const two = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", sources: [{ from: "a.test" }, { from: "b.test" }] },
  });
  const started = [1, 2, 3, 4, 5, 6, 7].map((n) => engine.schedules.fireEmail(two.id, email(n)));
  assert.equal(started.filter(Boolean).length, 6);
  assert.match(
    engine.schedules.get(two.id).runs.find((run) => run.state === "missed").reason,
    /^6 runs of this schedule were working/,
  );
  release();
  await engine.whenIdle();
});

test("a source with no account shows the legacy one, and stores none", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: {
      kind: "email",
      sources: [{ from: "a.test" }, { from: "b.test", account: "x@y.test" }],
    },
  });
  engine.schedules.setLegacyEmailAccount("nick@example.com");
  assert.deepEqual(
    engine.schedules.get(s.id).schedule.trigger.sources.map((source) => source.account),
    ["nick@example.com", "x@y.test"],
  );
  const stored = JSON.parse(
    engine.db.prepare("SELECT trigger FROM schedules WHERE id=?").get(s.id).trigger,
  );
  assert.equal("account" in stored.sources[0], false);
});

test("the legacy account is recorded once; a trigger with no account shows it, and stores none", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({ ...weekdays, trigger: mailTrigger });
  assert.equal(engine.schedules.legacyEmailAccount(), null);
  assert.equal("account" in engine.schedules.get(s.id).schedule.trigger, false);
  assert.equal(engine.schedules.setLegacyEmailAccount(" Nick@Example.com "), "nick@example.com");
  // A second, different address doesn't replace the first.
  assert.equal(engine.schedules.setLegacyEmailAccount("other@example.com"), "nick@example.com");
  assert.equal(engine.schedules.legacyEmailAccount(), "nick@example.com");
  assert.equal(engine.schedules.get(s.id).schedule.trigger.account, "nick@example.com");
  assert.equal(engine.schedules.list()[0].trigger.account, "nick@example.com");
  // Its words are still the filter's; and a time schedule gets no account.
  assert.equal(engine.schedules.list()[0].words, "Email from billing@hetzner.com");
  const timed = engine.schedules.create({ ...weekdays, name: "Timed" });
  assert.equal("account" in timed.trigger, false);
  // A change that leaves the trigger alone doesn't write the legacy address into it, so the schedule still follows the legacy account.
  engine.schedules.update(s.id, { name: "Renamed" });
  engine.schedules.setLegacyEmailAccount("other@example.com");
  assert.equal(engine.schedules.get(s.id).schedule.trigger.account, "nick@example.com");
  for (const bad of ["", "nobody", "a b@c.d"])
    assert.throws(() => engine.schedules.setLegacyEmailAccount(bad), /address/);
});

test("the legacy account is kept across a restart of the database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-legacy-account-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () =>
    new FixtureChatEngine({
      dbPath: join(dir, "db.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: createMacTools({ workspaceRoot: dir }),
      transport: { run: async () => "ok" },
    });
  const first = open();
  first.schedules.setLegacyEmailAccount("nick@example.com");
  first.close();
  const second = open();
  t.after(() => second.close());
  assert.equal(second.schedules.legacyEmailAccount(), "nick@example.com");
});

test("the schedule tools take an account on an email trigger, say so, and keep it on a change", async (t) => {
  const results = [];
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      const create = tools.definitions.find((d) => d.name === "schedule_create");
      const trigger = create.inputSchema.properties.trigger;
      assert.equal(trigger.properties.account.type, "string");
      assert.match(trigger.description, /account is the mailbox's address/);
      assert.match(trigger.description, /keeps the schedule's account/);
      results.push(
        await call(
          tools,
          "schedule_create",
          asTool({ ...weekdays, trigger: { ...mailTrigger, account: "Second@Example.com" } }),
        ),
      );
    }
    if (turn === 3) {
      const id = engine.schedules.list()[0].id;
      results.push(
        await call(tools, "schedule_change", {
          id,
          trigger: { kind: "email", subject: "Invoice" },
        }),
      );
      // Not a field a trigger has.
      results.push(
        await call(tools, "schedule_change", {
          id,
          trigger: { kind: "email", attendees: ["x@example.com"] },
        }),
      );
    }
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Watch my second inbox.");
  assert.equal(results[0].isError, false, results[0].content);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  assert.equal(engine.schedules.list()[0].trigger.account, "second@example.com");
  await engine.send(chat.id, "Only invoices.");
  assert.equal(results[1].isError, false, results[1].content);
  assert.equal(results[2].isError, true);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  assert.deepEqual(engine.schedules.list()[0].trigger, {
    kind: "email",
    subject: "Invoice",
    account: "second@example.com",
  });
});

test("the schedule tools take sources on an email trigger, check each one, and save them on the user's yes", async (t) => {
  const results = [];
  const { engine } = agentSetup(t, async (turn, tools) => {
    if (turn === 1) {
      const create = tools.definitions.find((d) => d.name === "schedule_create");
      const trigger = create.inputSchema.properties.trigger;
      assert.equal(trigger.properties.sources.type, "array");
      assert.equal(trigger.properties.sources.items.properties.provider.enum.length, 2);
      assert.match(trigger.description, /matches any source starts one run/);
      // A field a source doesn't have, and a source that isn't an object.
      results.push(
        await call(
          tools,
          "schedule_create",
          asTool({
            ...weekdays,
            trigger: { kind: "email", sources: [{ from: "a.test", attendees: ["x@y.test"] }] },
          }),
        ),
      );
      results.push(
        await call(
          tools,
          "schedule_create",
          asTool({ ...weekdays, trigger: { kind: "email", sources: ["a.test"] } }),
        ),
      );
      results.push(
        await call(
          tools,
          "schedule_create",
          asTool({
            ...weekdays,
            trigger: {
              kind: "email",
              sources: [
                { from: "linkedin.com", account: "a@gmail.com" },
                { from: "toptal.com", account: "b@outlook.com", provider: "microsoft" },
              ],
            },
          }),
        ),
      );
    }
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Watch both inboxes for job alerts.");
  assert.equal(results[0].isError, true);
  assert.match(results[0].content, /Unknown argument for schedule_create's source: attendees/);
  assert.equal(results[1].isError, true);
  assert.equal(results[2].isError, false, results[2].content);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  assert.deepEqual(engine.schedules.list()[0].trigger, {
    kind: "email",
    sources: [
      { from: "linkedin.com", account: "a@gmail.com" },
      { from: "toptal.com", account: "b@outlook.com", provider: "microsoft" },
    ],
  });
});

test("an email trigger names whose mailbox it reads; it goes with the account, and none means Google", (t) => {
  const { engine } = setup(t);
  const s = engine.schedules.create({
    ...weekdays,
    trigger: { ...mailTrigger, account: "both@example.com", provider: "microsoft" },
  });
  assert.equal(s.trigger.provider, "microsoft");
  const change = (trigger) => engine.schedules.update(s.id, { trigger }).trigger;
  assert.equal(change({ kind: "email", subject: "Invoice" }).provider, "microsoft");
  // A change that names an account names its provider too.
  assert.equal("provider" in change({ kind: "email", account: "both@example.com" }), false);
  assert.equal("provider" in change({ kind: "email", account: "", provider: "microsoft" }), false);
  assert.throws(
    () => change({ kind: "email", account: "both@example.com", provider: "yahoo" }),
    /"google" or "microsoft"/,
  );
});

test("an incoming email cannot trigger ChatGPT plan usage or implicit key billing", async (t) => {
  const plan = { id: "codex:plan:fixture", provider: "codex", model: "fixture", billing: "plan" };
  const key = {
    id: "openrouter:key:fixture",
    provider: "openrouter",
    model: "fixture",
    billing: "key",
  };
  const calls = [];
  const discoveries = [];
  const adapter = (route) => ({
    routes: async () => {
      discoveries.push(route.id);
      return [route];
    },
    run: async ({ route }) => {
      calls.push(route.id);
      return "Done.";
    },
  });
  const transport = createTransport({ chatgpt: adapter(plan), keyedRouters: adapter(key) });
  const { engine } = setup(t, undefined, {
    engineOptions: { restrictBackgroundPlanUsage: true, routes: undefined, transport },
  });
  const schedule = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", from: "example.test" },
  });
  assert.ok(
    engine.schedules.fireEmail(schedule.id, {
      from: "sender@example.test",
      subject: "Hello",
      data: "Synthetic mail",
    }),
  );
  await engine.whenIdle();
  assert.deepEqual(calls, []);
  assert.deepEqual(discoveries, []);
  await engine.agentRoutes();
  await engine.allRoutes();
  await engine.routeFree(null);
  assert.deepEqual(discoveries, []);
  const chat = engine.createChat();
  await engine.send(chat.id, "A fresh interactive request.");
  assert.deepEqual(calls, [plan.id]);
  assert.deepEqual(discoveries, [plan.id]);
});

test("session consent permits time schedules, denies email even when granted, and revokes active work", async (t) => {
  const plan = { id: "codex:plan:fixture", provider: "codex", model: "fixture", billing: "plan" };
  let discoveries = 0,
    runs = 0,
    stopped = false;
  const transport = createTransport({
    chatgpt: {
      routes: async () => {
        discoveries++;
        return [plan];
      },
      run: async ({ signal }) => {
        runs++;
        try {
          await delay(10_000, undefined, { signal });
        } catch (error) {
          stopped = signal.aborted;
          throw error;
        }
        return "Done.";
      },
    },
  });
  const { engine } = setup(t, undefined, {
    engineOptions: { restrictBackgroundPlanUsage: true, routes: undefined, transport },
  });
  const time = engine.schedules.create(weekdays);
  const email = engine.schedules.create({
    ...weekdays,
    trigger: { kind: "email", from: "example.test" },
  });
  engine.setChatGPTBackgroundConsent(true);
  const emailRun = engine.schedules.fireEmail(email.id, {
    from: "sender@example.test",
    subject: "Hello",
    data: "Synthetic mail",
  });
  await engine.whenIdle();
  assert.equal(discoveries, 0);
  assert.equal(runs, 0);
  // A persisted descendant of an email run cannot discover ChatGPT during a failed pinned attempt or its recovery.
  const agentId = "email-agent-fixture";
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,role,parent_chat_id,work_state,created_at,updated_at,last_used_at) VALUES(?,?,'agent',?,'working',?,?,?)",
    )
    .run(
      agentId,
      "Fixture agent",
      emailRun.chatId,
      "2026-12-18T00:00:00Z",
      "2026-12-18T00:00:00Z",
      "2026-12-18T00:00:00Z",
    );
  assert.deepEqual(await engine.agentRoutes(agentId), []);
  await engine
    .runTurn(agentId, { text: "Work from email", preferred: "codex:fixture" })
    .catch(() => {});
  await engine.whenIdle();
  assert.equal(discoveries, 0);
  assert.equal(runs, 0);
  engine.schedules.runNow(time.id);
  await until(() => runs === 1);
  engine.setChatGPTBackgroundConsent(false);
  await engine.whenIdle();
  assert.equal(stopped, true);
  assert.equal(discoveries, 1);
  engine.schedules.runNow(time.id);
  await engine.whenIdle();
  assert.equal(runs, 1);
});

test("a schedule's own chat accepts a fresh interactive request without background consent", async (t) => {
  const plan = { id: "codex:plan:fixture", provider: "codex", model: "fixture", billing: "plan" };
  const calls = [];
  const { engine } = setup(
    t,
    async ({ route }) => {
      calls.push(route.id);
      return "Done.";
    },
    { engineOptions: { restrictBackgroundPlanUsage: true, routes: [plan] } },
  );
  const schedule = engine.schedules.create(weekdays);
  const chatId = engine.schedules.chatOf(schedule.id);
  await engine.send(chatId, "Edit this schedule.");
  assert.deepEqual(calls, [plan.id]);
});
