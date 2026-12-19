import test from "node:test";
import assert from "node:assert/strict";
import { countWork, createQuitGuard, quitWarning } from "../src/quit-guard.ts";

// Quit JAI asks only while chats or agents are working (docs/design/fullscreen-overlay.md, open choice 5).

test("the words follow the Permissions page's reopen question", () => {
  assert.equal(quitWarning({ chats: 0, agents: 0 }), "");
  assert.equal(quitWarning({ chats: 1, agents: 0 }), "Quitting stops the 1 chat at work.");
  assert.equal(quitWarning({ chats: 0, agents: 2 }), "Quitting stops the 2 agents at work.");
  assert.equal(
    quitWarning({ chats: 2, agents: 1 }),
    "Quitting stops the 2 chats and 1 agent at work.",
  );
});

test("the work is counted as the Permissions page counts it: running chats, and each chat's working agents", () => {
  const chats = [
    { id: "a", status: "running" },
    { id: "b", status: "idle" },
    { id: "c", status: "error" },
  ];
  const agents = {
    a: [{ workState: "working" }, { workState: "done" }],
    b: [{ workState: "working" }, { workState: "working" }],
    c: [],
  };
  assert.deepEqual(
    countWork(chats, (id) => agents[id]),
    { chats: 1, agents: 3 },
  );
  assert.deepEqual(
    countWork([], () => []),
    { chats: 0, agents: 0 },
  );
});

test("nothing working: quit at once, without a question", () => {
  let asked = 0;
  const guard = createQuitGuard({
    work: () => ({ chats: 0, agents: 0 }),
    confirm: async () => (asked++, true),
  });
  assert.equal(guard.check(), null);
  assert.equal(asked, 0);
});

test("work running: the question carries what quitting stops, and the answer decides", async () => {
  const asked = [];
  let answer = false;
  const guard = createQuitGuard({
    work: () => ({ chats: 0, agents: 2 }),
    confirm: async (detail) => (asked.push(detail), answer),
  });
  assert.equal(await guard.check(), false, "Cancel keeps JAI running");
  answer = true;
  assert.equal(await guard.check(), true);
  assert.deepEqual(asked, [
    "Quitting stops the 2 agents at work.",
    "Quitting stops the 2 agents at work.",
  ]);
});

test("a second ⌘Q while the question is on screen is the same question", async () => {
  let release;
  let asked = 0;
  const guard = createQuitGuard({
    work: () => ({ chats: 1, agents: 0 }),
    confirm: () => (asked++, new Promise((resolve) => (release = resolve))),
  });
  const first = guard.check();
  assert.equal(guard.check(), first);
  release(true);
  assert.equal(await first, true);
  assert.equal(asked, 1);
  // Answered: the next quit asks again.
  const next = guard.check();
  assert.notEqual(next, first);
  release(false);
  assert.equal(await next, false);
});

test("a count that fails does not hold a quit, and a dialog that fails does not quit", async () => {
  const noCount = createQuitGuard({
    work: () => {
      throw new Error("db closed");
    },
    confirm: async () => true,
  });
  assert.equal(noCount.check(), null);
  const noDialog = createQuitGuard({
    work: () => ({ chats: 1, agents: 0 }),
    confirm: async () => {
      throw new Error("no window");
    },
  });
  assert.equal(await noDialog.check(), false);
});
