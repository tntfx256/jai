import test from "node:test";
import assert from "node:assert/strict";
import { canSend, needsYou } from "../src/composer.ts";

test("Send is allowed while any chat runs, and needs something to send and a model", () => {
  assert.equal(canSend({ status: "running" }, "hi", true), true);
  assert.equal(canSend({ status: "idle" }, "hi", true), true);
  assert.equal(canSend({ status: "running" }, "  ", true), false);
  assert.equal(canSend({ status: "idle" }, "  ", true), false);
  assert.equal(canSend({ status: "idle" }, "hi", false), false);
  // Attachments enable send on an empty draft unless any attachment is still processing or in error.
  assert.equal(canSend({ status: "idle" }, "  ", true, true, false), true);
  assert.equal(canSend({ status: "idle" }, "hi", true, true, true), false);
  assert.equal(canSend({ status: "idle" }, "", true, true, true), false);
  assert.equal(canSend({ status: "idle" }, "", true, false, false), false);
});

test("a chat needs the user while its question is open or reports wait for a Resume, and not while it runs them itself", () => {
  assert.equal(needsYou({ decision: { id: "d" }, inbox: { waiting: null } }), true);
  assert.equal(needsYou({ decision: { id: "d" }, status: "running" }), true);
  assert.equal(needsYou({ decision: null, inbox: { waiting: "loop" } }), true);
  assert.equal(needsYou({ decision: null, inbox: { waiting: "pending" } }), true);
  assert.equal(needsYou({ decision: null, inbox: { waiting: "running" } }), false);
  assert.equal(needsYou({ decision: null, inbox: { waiting: null } }), false);
  assert.equal(needsYou({ decision: null }), false);
  assert.equal(needsYou(undefined), false);
});
