import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSystemNotifications } from "../src/system-notifications.ts";

const here = dirname(fileURLToPath(import.meta.url));
async function load(file) {
  const built = await build({
    entryPoints: [join(resolve(here, "..", "renderer", "src", "mac"), file)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
  });
  return import(`data:text/javascript,${encodeURIComponent(built.outputFiles[0].text)}`);
}
const { createNotificationRules } = await load("notificationRules.ts");
const { createNotificationCenter } = await load("notificationCenter.ts");

const question = {
  id: "d1",
  question: "Cookie or token?",
  options: ["Cookie", "Token", "Both"],
  recommended: 1,
};
const chat = (extra = {}) => ({
  id: "a",
  title: "Sign-in",
  messages: [],
  inbox: { waiting: null },
  ...extra,
});
const turn = (extra) => ({ chatId: "a", messageId: "m", more: false, ...extra });

test("a question is raised once, recommended answer first, and taken back when it is answered", () => {
  const rules = createNotificationRules();
  const [notice] = rules.chat(chat({ decision: question })).raise;
  assert.deepEqual(
    notice.actions.map((a) => a.label),
    ["Token", "Cookie", "Open Chat"],
  );
  assert.deepEqual(notice.actions[0].deed, {
    do: "answer",
    chatId: "a",
    decisionId: "d1",
    option: 1,
  });
  assert.equal(rules.chat(chat({ decision: question })).raise.length, 0, "the same one again");
  assert.deepEqual(rules.chat(chat()).clear, ["question:a"]);
});

test("a skill card's toast only opens the chat: Save is pressed on the card, where the file is shown", () => {
  const rules = createNotificationRules();
  const skill = {
    id: "d2",
    question: "Save the new skill “notes”?",
    options: ["Save", "Don’t Save"],
    recommended: 1,
    card: "skill",
  };
  const [notice] = rules.chat(chat({ decision: skill })).raise;
  assert.deepEqual(
    notice.actions.map((a) => a.label),
    ["Open Chat"],
  );
});

test("what was already so when JAI opened is not news", () => {
  const rules = createNotificationRules();
  rules.seed([chat({ decision: question, inbox: { waiting: "loop" } })]);
  assert.deepEqual(rules.chat(chat({ decision: question, inbox: { waiting: "loop" } })).raise, []);
  assert.deepEqual(rules.agents("a", [{ id: "x", title: "Old", workState: "failed" }]).raise, []);
});

test("a reply is ready only when nothing follows it, and a Stop says nothing", () => {
  const rules = createNotificationRules();
  rules.chat(chat({ messages: [{ id: "m", role: "assistant", content: "**All** done." }] }));
  assert.deepEqual(rules.turn(turn({ outcome: "complete", more: true })).raise, []);
  assert.deepEqual(rules.turn(turn({ outcome: "stopped" })).raise, []);
  const [done] = rules.turn(turn({ outcome: "complete" })).raise;
  assert.deepEqual([done.title, done.body, done.needsYou], ["Reply ready", "All done.", false]);
});

test("a failure is one notice: waiting messages can be resumed, a limit or sign-in points to Providers", () => {
  const rules = createNotificationRules();
  rules.chat(
    chat({
      queuedMessages: [{}, {}],
      messages: [{ id: "m", role: "assistant", content: "", error: "No answer." }],
    }),
  );
  const [failed] = rules.turn(turn({ outcome: "failed" })).raise;
  assert.equal(failed.body, "No answer. 2 messages are waiting.");
  assert.deepEqual(
    failed.actions.map((a) => a.label),
    ["Resume", "Open Chat"],
  );
  for (const [why, title] of [
    ["limit", "Usage limit reached"],
    ["signin", "Sign-in or key rejected"],
  ]) {
    const [notice] = rules.turn(turn({ outcome: "failed", why })).raise;
    assert.deepEqual([notice.title, notice.actions[0].label], [title, "Open Providers"]);
  }
});

test("an agent seen working that ends in trouble is news, once, read from its outcome", () => {
  const rules = createNotificationRules();
  const working = { id: "x", title: "Links", workState: "working" };
  // As the engine lists them: a blocked or timed-out agent is `ready`, and only its outcome says why.
  for (const [outcome, title] of [
    ["blocked", "Agent blocked"],
    ["timed_out", "Agent timed out"],
    ["failed", "Agent failed"],
  ]) {
    rules.agents("a", [working]);
    const ended = { ...working, workState: outcome === "failed" ? "failed" : "ready", outcome };
    const [notice] = rules.agents("a", [ended]).raise;
    assert.deepEqual([notice.title, notice.source], [title, "Links"]);
    assert.deepEqual(rules.agents("a", [ended]).raise, []);
  }
  rules.agents("a", [working]);
  assert.deepEqual(
    rules.agents("a", [{ ...working, workState: "ready", outcome: "stopped" }]).raise,
    [],
  );
  assert.ok(rules.forget("a").clear.includes("agent:x"), "gone with its chat");
});

test("a question reads as asked, and one that opens again after its answer was taken back is not news", () => {
  const rules = createNotificationRules();
  const decision = {
    id: "d9",
    question: "Keep > 30 days of __pycache__?",
    options: ["C#", "C"],
    recommended: 0,
  };
  const [notice] = rules.chat(chat({ decision })).raise;
  assert.equal(notice.body, "Keep > 30 days of __pycache__?");
  assert.deepEqual(
    notice.actions.slice(0, 2).map((a) => a.label),
    ["C#", "C"],
  );
  rules.chat(chat());
  assert.deepEqual(rules.chat(chat({ decision })).raise, []);
});

test("an announcement is shown also for the chat on screen, and leaves by itself", () => {
  const rules = createNotificationRules();
  rules.chat(chat());
  const [notice] = rules.announcement({
    chatId: "a",
    id: "1",
    title: "Tests are green",
    message: "All pass.",
  }).raise;
  assert.deepEqual(
    [notice.title, notice.source, notice.needsYou, notice.chatId],
    ["Tests are green", "Sign-in", false, undefined],
  );
});

test("a failure stays through a report's turn, and goes once the person says something more", () => {
  const rules = createNotificationRules();
  const mine = { id: "u1", role: "user", content: "go", sender: "user" };
  const reply = { id: "m", role: "assistant", content: "", error: "No." };
  rules.chat(chat({ messages: [mine, reply] }));
  const [failed] = rules.turn(turn({ outcome: "failed" })).raise;
  assert.equal(failed.key, "failed:a");
  const report = { id: "r", role: "user", content: "report", sender: "agent" };
  assert.ok(
    !rules.chat(chat({ messages: [mine, reply, report] }), true).clear.includes("failed:a"),
  );
  const [done] = rules.turn(turn({ outcome: "complete" })).raise;
  assert.equal(done.key, "turn:a", "the report's reply does not take its place");
  const again = { id: "u2", role: "user", content: "again", sender: "user" };
  assert.ok(
    rules.chat(chat({ messages: [mine, reply, report, again] }), true).clear.includes("failed:a"),
  );
});

test("a question that was open at launch is not news when it opens again", () => {
  const rules = createNotificationRules();
  rules.seed([chat({ decision: question })]);
  rules.chat(chat());
  assert.deepEqual(rules.chat(chat({ decision: question })).raise, []);
});

function center({ focused, active = "other", paused = false }) {
  const posted = [];
  const cleared = [];
  const done = [];
  const made = createNotificationCenter({
    api: () => ({
      notify: async (notice) => (
        posted.push(notice),
        paused ? { focused, paused: true } : { focused }
      ),
      notifyClear: async (key) => void cleared.push(key),
    }),
    active: () => active,
    run: (deed) => done.push(deed),
  });
  const rules = createNotificationRules();
  return { made, rules, posted, cleared, done };
}
const settle = () => new Promise((r) => setImmediate(r));

test("in front: a toast for another chat, none for the one on show", async () => {
  for (const [active, count] of [
    ["other", 1],
    ["a", 0],
  ]) {
    const { made, rules } = center({ focused: true, active });
    made.apply(rules.chat(chat({ decision: question })));
    await settle();
    assert.equal(made.toasts().length, count, active);
  }
});

test("behind: the system is told; what needs you also waits as a toast, what only informs does not", async () => {
  const { made, rules, posted } = center({ focused: false, active: "a" });
  made.apply(rules.chat(chat({ decision: question })));
  made.apply(rules.download({ chatId: "a", text: "", file: "/d/x.pdf" }));
  await settle();
  assert.deepEqual(
    posted.map((p) => [p.title, p.button]),
    [
      ["Question", undefined],
      ["Download finished", "Show in Finder"],
    ],
  );
  assert.deepEqual(
    made.toasts().map((n) => n.title),
    ["Question"],
  );
});

test("acting runs the deed and takes the notice back; a click on the system's opens the place", async () => {
  const { made, rules, done, cleared } = center({ focused: false });
  made.apply(rules.chat(chat({ decision: question })));
  await settle();
  made.fromSystem({ key: "question:a", button: false });
  assert.deepEqual(done, [{ do: "open", chatId: "a" }]);
  assert.deepEqual(cleared, ["question:a"]);
  assert.deepEqual(made.toasts(), []);
});

test("macOS: nothing while JAI is in front; behind, one per key, held, and a click brings the window forward", () => {
  let focused = true;
  const made = [];
  const sent = [];
  const window = { isDestroyed: () => false, isFocused: () => focused };
  const system = createSystemNotifications({
    window: () => window,
    // The one way JAI comes forward (main.ts `showWindow`: restore, show, make the app active, focus).
    show: () => sent.push("show"),
    supported: () => true,
    create: (options) => {
      const handlers = {};
      const one = {
        options,
        handlers,
        closed: false,
        on: (e, l) => (handlers[e] = l),
        show() {},
        close() {
          this.closed = true;
        },
      };
      made.push(one);
      return one;
    },
    send: (event) => sent.push(event),
  });
  assert.deepEqual(system.post({ key: "k", title: "T" }), { focused: true });
  assert.equal(made.length, 0);
  focused = false;
  system.post({ key: "k", title: "T", body: "x".repeat(400), button: "Resume" });
  system.post({ key: "k", title: "T2" });
  assert.equal(made[0].closed, true, "replaced");
  assert.equal(made[0].options.body.length, 250);
  assert.deepEqual(made[0].options.actions, [{ type: "button", text: "Resume" }]);
  made[1].handlers.action();
  assert.deepEqual(sent, ["show", { key: "k", button: true }]);
  // A click on the banner itself does the same, and a window that is gone is not shown.
  made[1].handlers.click();
  assert.deepEqual(sent.slice(2), ["show", { key: "k", button: false }]);
});

test("a click on a banner whose window is gone brings nothing forward", () => {
  const sent = [];
  let handlers;
  const system = createSystemNotifications({
    window: () => ({ isDestroyed: () => true, isFocused: () => false }),
    show: () => sent.push("show"),
    supported: () => true,
    create: () => ({ on: (e, l) => ((handlers ??= {})[e] = l), show() {}, close() {} }),
    send: (event) => sent.push(event),
  });
  system.post({ key: "k", title: "T" });
  handlers.click();
  assert.deepEqual(sent, []);
});

test("Ghost mode: the page shows every notice as a toast when the system is told nothing, even one that only informs", async () => {
  const { made, rules, posted } = center({ focused: false, active: "a", paused: true });
  made.apply(rules.chat(chat({ decision: question })));
  made.apply(rules.download({ chatId: "a", text: "", file: "/d/x.pdf" }));
  await settle();
  assert.deepEqual(
    made
      .toasts()
      .map((n) => n.title)
      .sort(),
    ["Download finished", "Question"],
  );
  assert.equal(posted.length, 2, "the main process is still asked, and answers `paused`");
});

function macSystem({ paused }) {
  const made = [];
  const window = { isDestroyed: () => false, isFocused: () => false };
  const system = createSystemNotifications({
    window: () => window,
    show() {},
    paused: () => paused.on,
    supported: () => true,
    create: (options) => {
      const one = {
        options,
        closed: false,
        on() {},
        show() {},
        close() {
          this.closed = true;
        },
      };
      made.push(one);
      return one;
    },
    send() {},
  });
  return { system, made };
}

test("Ghost mode: no macOS notification is posted, and the answer says so; the mode turning off posts nothing from before", () => {
  const paused = { on: true };
  const { system, made } = macSystem({ paused });
  assert.deepEqual(system.post({ key: "k", title: "T" }), { focused: false, paused: true });
  assert.equal(made.length, 0);
  paused.on = false;
  assert.equal(made.length, 0, "dropped, not replayed");
  assert.deepEqual(system.post({ key: "k", title: "T" }), { focused: false });
  assert.equal(made.length, 1);
});

test("Ghost mode turning on closes the notifications that are up", () => {
  const paused = { on: false };
  const { system, made } = macSystem({ paused });
  system.post({ key: "a", title: "A" });
  system.post({ key: "b", title: "B" });
  system.closeAll();
  assert.deepEqual(
    made.map((n) => n.closed),
    [true, true],
  );
  system.closeAll();
});

test("Ghost mode: with JAI in front the chat on show still gets no toast; behind, the page shows the notice", async () => {
  const paused = { on: true };
  const state = { focused: true };
  const system = createSystemNotifications({
    window: () => ({ isDestroyed: () => false, isFocused: () => state.focused }),
    show() {},
    paused: () => paused.on,
    supported: () => true,
    create: () => assert.fail("no banner while Ghost mode is on"),
    send() {},
  });
  const made = createNotificationCenter({
    api: () => ({
      notify: async (notice) => system.post(notice, { fromPage: true }),
      notifyClear: async () => {},
    }),
    active: () => "a",
    run() {},
  });
  const rules = createNotificationRules();
  made.apply(rules.chat(chat({ decision: question })));
  await settle();
  assert.deepEqual(made.toasts(), [], "in front, the open chat's question is on screen: no toast");
  state.focused = false;
  made.apply(rules.chat(chat({ id: "b", decision: { ...question, id: "d2" } })));
  await settle();
  assert.equal(made.toasts().length, 1);
});

test("Ghost mode: a notice the main process raised itself reaches the page as a toast, and one the page raised does not come back", () => {
  const paused = { on: true };
  const told = [];
  const system = createSystemNotifications({
    window: () => ({ isDestroyed: () => false, isFocused: () => false }),
    show() {},
    paused: () => paused.on,
    onPaused: (notice) => told.push(notice),
    supported: () => true,
    create: () =>
      paused.on ? assert.fail("no banner while paused") : { on() {}, show() {}, close() {} },
    send() {},
  });
  assert.deepEqual(
    system.post({ key: "run:c1", title: "Nightly failed", body: "Its run failed." }),
    { focused: false, paused: true },
  );
  assert.deepEqual(system.post({ key: "question:a", title: "Question" }, { fromPage: true }), {
    focused: false,
    paused: true,
  });
  assert.deepEqual(told, [{ key: "run:c1", title: "Nightly failed", body: "Its run failed." }]);
  paused.on = false;
  system.post({ key: "x", title: "T" });
  assert.equal(told.length, 1, "not told when nothing is paused");
});

test("a paused notice from the main process is a toast that waits; a run's opens its chat", () => {
  const done = [];
  const made = createNotificationCenter({
    api: () => undefined,
    active: () => "other",
    run: (deed) => done.push(deed),
  });
  made.showPaused({
    key: "run:c1",
    title: "Nightly failed",
    body: "Its run failed.",
    kind: "failed",
  });
  made.showPaused({ key: "run:c2", title: "Nightly is waiting for you", kind: "question" });
  assert.deepEqual(
    made
      .toasts()
      .map((n) => n.kind)
      .sort(),
    ["failed", "question"],
  );
  made.dismiss("run:c2");
  made.showPaused({
    key: "permission",
    title: "Permission needed",
    body: "Antigravity wants to run a tool.",
  });
  assert.deepEqual(
    made
      .toasts()
      .map((n) => n.title)
      .sort(),
    ["Nightly failed", "Permission needed"],
  );
  made.act("run:c1", 0);
  assert.deepEqual(done, [{ do: "open-run", chatId: "c1" }]);
  assert.deepEqual(
    made.toasts().map((n) => n.title),
    ["Permission needed"],
  );
});

test("wiring: a paused run's toast opens its chat through the path that reads a chat that is not in the list; a cleared sheet takes its toast", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../renderer/src/mac/JaiApp.tsx", import.meta.url), "utf8");
  assert.match(app, /deed\.do === "open-run"\) openChatFromSchedules\(deed\.chatId\)/);
  assert.match(
    app,
    /onPausedNotice\?\.\(\(notice\) => notifications\.center\.showPaused\(notice\)\)/,
  );
  assert.match(app, /onNoticeCleared\?\.\(\(key\) => notifications\.center\.dismiss\(key\)\)/);
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /sendToWindow\("jai:notice-cleared", "permission"\)/);
  assert.match(main, /onPaused: \(notice\) => sendToWindow\("jai:notice-paused", notice\)/);
  const schedules = readFileSync(new URL("../src/schedules-host.ts", import.meta.url), "utf8");
  assert.match(schedules, /kind: state === "failed" \? "failed" : "question"/);
});

test("a line JAI says about itself stays until it is closed, raises no banner, and leaves nothing for the system to clear", async () => {
  const calls = [];
  const center = createNotificationCenter({
    api: () => ({
      notify: async (notice) => (calls.push(["notify", notice.key]), { focused: true }),
      notifyClear: async (key) => void calls.push(["clear", key]),
      onNotificationOpen: () => () => {},
    }),
    active: () => "",
    run: () => assert.fail("a line with no action runs nothing"),
  });
  center.showLocal({
    key: "menu-bar-intro",
    title: "JAI is in the menu bar",
    body: "Where it went.",
  });
  const [notice] = center.toasts();
  assert.deepEqual(
    [notice.kind, notice.needsYou, notice.actions.length, notice.title, notice.body],
    ["announcement", true, 0, "JAI is in the menu bar", "Where it went."],
    "needsYou keeps it from leaving by itself",
  );
  center.showLocal({ key: "menu-bar-intro", title: "JAI is in the menu bar" });
  assert.equal(center.toasts().length, 1, "the same key replaces itself");
  center.dismiss("menu-bar-intro");
  assert.equal(center.toasts().length, 0);
  assert.deepEqual(calls, [], "no macOS notification was posted or cleared");
});

test("a paused inbox says what waits: a job's end alone, reports alone, or both", () => {
  const job = { kind: "job", sourceId: "j1" };
  const report = { kind: "report", sourceId: "agent-1" };
  const raised = (items) =>
    createNotificationRules().chat(chat({ inbox: { waiting: "loop", items } })).raise[0];
  assert.equal(raised([job]).title, "Job results waiting");
  assert.equal(raised([job]).body, "Paused: the chat is going in circles.");
  assert.equal(raised([report]).title, "Reports waiting");
  assert.equal(raised([job, report]).title, "Reports and job results waiting");
  // An unverified agent listed from its row is not a waiting report.
  assert.equal(raised([job, { kind: "unverified" }]).title, "Job results waiting");
  assert.equal(
    raised(undefined).title,
    "Reports waiting",
    "an inbox without items reads as before",
  );
});
