import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createTranscriptRenderer } from "../../examples/alternate-ui-tauri/src/transcript.js";

test("stream updates retain and never rewrite large unchanged messages", () => {
  const window = new Window();
  globalThis.document = window.document;
  try {
    const container = document.createElement("div");
    const render = createTranscriptRenderer(container);
    const huge = "x".repeat(4_600_000) + "🌿";
    const user = { id: "user", role: "user", content: huge, status: "complete" };
    const reply = { id: "reply", role: "assistant", content: "a", status: "streaming" };
    render([user, reply]);
    const userNode = container.children[0];
    const originalTextNode = userNode.querySelector("div").firstChild;
    const replyNode = container.children[1];
    render([user, { ...reply, content: "abc" }]);
    assert.equal(container.children[0], userNode);
    assert.equal(userNode.querySelector("div").firstChild, originalTextNode);
    assert.equal(userNode.querySelector("div").textContent, huge);
    assert.equal(container.children[1], replyNode);
    assert.equal(replyNode.querySelector("div").textContent, "abc");
    render([{ ...reply, content: "abc", error: "Interrupted" }]);
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0], replyNode);
    assert.equal(replyNode.querySelector("small").textContent, "Interrupted");
    render([{ ...reply, content: "done", status: "complete" }]);
    assert.equal(replyNode.querySelector("small"), null);
  } finally {
    delete globalThis.document;
    window.happyDOM.abort();
  }
});
