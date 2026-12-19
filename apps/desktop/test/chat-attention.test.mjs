import test, { after } from "node:test";
import assert from "node:assert/strict";
import { load } from "./fixtures/renderer-load.mjs";
import { stop as stopEsbuild } from "esbuild";

const { createAttention } = await load("chatAttention");
await stopEsbuild();
after(() => {});

const chat = (id, status = "idle", extra = {}) => ({ id, role: "chat", status, ...extra });
const ask = { decision: { question: "Which?" } };
const dots = (attention, chats, active) => Object.fromEntries(attention.observe(chats, active));

test("the chat in front has no dot; the others show what is true of them", () => {
  const attention = createAttention();
  const now = dots(
    attention,
    [
      chat("a"),
      chat("b", "running"),
      chat("c", "idle", ask),
      chat("d", "error"),
      chat("e", "interrupted"),
    ],
    "a",
  );
  assert.deepEqual(now, { a: null, b: "working", c: "question", d: "error", e: "interrupted" });
  const front = dots(attention, [chat("b", "running"), chat("c", "idle", ask)], "c");
  assert.deepEqual(front, { b: "working", c: null });
});

test("a reply that ends while the chat is not in front is done, until the chat is opened", () => {
  const attention = createAttention();
  dots(attention, [chat("a"), chat("b", "running")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b")], "a").b, "done");
  assert.equal(
    dots(attention, [chat("a"), chat("b")], "a").b,
    "done",
    "asked again, nothing changed",
  );
  assert.equal(dots(attention, [chat("a"), chat("b")], "b").b, null, "opened");
  assert.equal(dots(attention, [chat("a"), chat("b")], "a").b, null, "left: seen once");
});

test("a reply that ends in the chat in front is not done when it is left", () => {
  const attention = createAttention();
  dots(attention, [chat("a", "running"), chat("b")], "a");
  dots(attention, [chat("a"), chat("b")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b")], "b").a, null);
});

test("a chat that starts working again is working, and done only once it ends again", () => {
  const attention = createAttention();
  dots(attention, [chat("a"), chat("b", "running")], "a");
  dots(attention, [chat("a"), chat("b")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b", "running")], "a").b, "working");
  assert.equal(dots(attention, [chat("a"), chat("b")], "a").b, "done");
});

test("an error and an interruption are cleared by opening the chat, and come back when the status changes again", () => {
  const attention = createAttention();
  assert.equal(dots(attention, [chat("a"), chat("b", "error")], "a").b, "error");
  assert.equal(dots(attention, [chat("a"), chat("b", "error")], "b").b, null);
  assert.equal(dots(attention, [chat("a"), chat("b", "error")], "a").b, null, "seen");
  dots(attention, [chat("a"), chat("b", "running")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b", "interrupted")], "a").b, "interrupted");
  assert.equal(dots(attention, [chat("a"), chat("b", "idle")], "b").b, null);
  dots(attention, [chat("a"), chat("b", "running")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b", "error")], "a").b, "error", "a new error");
});

test("a question and work come back when the chat is left, since both are still true", () => {
  const attention = createAttention();
  assert.equal(dots(attention, [chat("a"), chat("b", "idle", ask)], "b").b, null);
  assert.equal(dots(attention, [chat("a"), chat("b", "idle", ask)], "a").b, "question");
  assert.equal(
    dots(attention, [chat("a"), chat("b", "idle", { inbox: { waiting: "pending" } })], "a").b,
    "question",
  );
});

test("an error from before is shown until the chat is opened; a reply that ended before is not done", () => {
  const attention = createAttention();
  assert.deepEqual(dots(attention, [chat("a"), chat("b", "error"), chat("c")], "a"), {
    a: null,
    b: "error",
    c: null,
  });
});

test("agents have no row, and a chat that is gone is forgotten", () => {
  const attention = createAttention();
  const out = dots(attention, [chat("a"), { id: "g", role: "agent", status: "running" }], "a");
  assert.deepEqual(Object.keys(out), ["a"]);
  dots(attention, [chat("a"), chat("b", "running")], "a");
  dots(attention, [chat("a")], "a");
  assert.equal(dots(attention, [chat("a"), chat("b")], "a").b, null, "a new b has no history");
});
