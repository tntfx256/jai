import test from "node:test";
import assert from "node:assert/strict";
import { createDeltaSync, keepLongerText } from "@jai/chat-state/delta-sync";

// The host stands for the renderer: `shown` is its state, applied late (as React applies updates), `engine` is the full text.
function host({ shown = "", engine = "", loaded } = {}) {
  const state = { shown, engine, reloads: 0, queued: [] };
  const sync = createDeltaSync({
    ...(loaded ? { isLoaded: loaded } : {}),
    // The rendered length lags: updates are only applied by flush().
    lengthOf: () => state.shown.length,
    append: (chat, message, at, text) =>
      state.queued.push(() => {
        if (state.shown.length === at) state.shown += text;
      }),
    reload: async () => {
      state.reloads++;
      const text = state.engine;
      state.queued.push(() => {
        state.shown = text;
      });
      return text.length;
    },
  });
  const flush = () => {
    for (const update of state.queued.splice(0)) update();
  };
  return { state, sync, flush };
}

test("deltas that arrive faster than the state renders are all appended, without reading the chat again", () => {
  const { state, sync, flush } = host();
  sync.delta("c", "m", 0, "Hel");
  sync.delta("c", "m", 3, "lo");
  sync.delta("c", "m", 5, "!");
  flush();
  assert.equal(state.shown, "Hello!");
  assert.equal(state.reloads, 0);
});

test("a delta that starts past what is shown reads the chat again, whenever the state update runs", async () => {
  // The window loaded with the first five characters; the engine has since streamed more.
  const { state, sync, flush } = host({ shown: "Hello", engine: "Hello, wor" });
  sync.delta("c", "m", 8, "or");
  // Nothing was applied by a state update yet: the reload was started from the delta itself.
  assert.equal(state.reloads, 1);
  // Deltas that arrive while the chat is being read are kept and joined to what it returns.
  sync.delta("c", "m", 10, "ld");
  await new Promise((resolve) => setImmediate(resolve));
  flush();
  assert.equal(state.shown, "Hello, world");
  assert.equal(state.reloads, 1);
  sync.delta("c", "m", 12, ".");
  flush();
  assert.equal(state.shown, "Hello, world.");
  assert.equal(state.reloads, 1);
});

test("text already shown is not appended twice, and a full copy of the chat sets where the message ends", () => {
  const { state, sync, flush } = host();
  sync.delta("c", "m", 0, "abc");
  flush();
  sync.delta("c", "m", 0, "abc");
  flush();
  assert.equal(state.shown, "abc");
  // A full update replaced the text with a longer copy; the next delta continues from it.
  state.shown = "abcdef";
  sync.seen([{ id: "m", content: "abcdef" }]);
  sync.delta("c", "m", 6, "g");
  flush();
  assert.equal(state.shown, "abcdefg");
  assert.equal(state.reloads, 0);
});

test("a message that never catches up is read again only a few times", async () => {
  const { state, sync } = host({ engine: "ab" });
  for (let i = 0; i < 10; i++) {
    sync.delta("c", "m", 50 + i, "x");
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(state.reloads, 3);
});

test("a delta that arrives before the chat is shown does not leave the reply frozen once an older copy is loaded", async () => {
  // The window is loading: nothing is shown, so a reload cannot show its copy and says so.
  const state = { shown: undefined, engine: "x".repeat(520), reloads: 0, queued: [] };
  const sync = createDeltaSync({
    lengthOf: () => state.shown?.length,
    append: (chat, message, at, text) =>
      state.queued.push(() => {
        if (state.shown?.length === at) state.shown += text;
      }),
    reload: async () => {
      state.reloads++;
      if (state.shown === undefined) return undefined;
      const text = state.engine;
      state.queued.push(() => {
        state.shown = text;
      });
      return text.length;
    },
  });
  const flush = () => {
    for (const update of state.queued.splice(0)) update();
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  sync.delta("c", "m", 510, "x".repeat(10));
  await tick();
  // The first load lands with a copy read earlier, shorter than what the engine has streamed since.
  state.shown = "x".repeat(500);
  sync.reset();
  for (let at = 520; at < 610; at += 10) {
    state.engine += "y".repeat(10);
    sync.delta("c", "m", at, "y".repeat(10));
    await tick();
    flush();
  }
  assert.equal(state.shown, state.engine);
  assert.equal(state.shown.length, 610);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a delta that starts inside what is shown and runs past it appends only the missing end", () => {
  const { state, sync, flush } = host();
  sync.delta("c", "m", 0, "Hello");
  flush();
  // The main process joined two deltas into one that starts at 3; "lo" is already shown.
  sync.delta("c", "m", 3, "lo, world");
  flush();
  assert.equal(state.shown, "Hello, world");
  assert.equal(state.reloads, 0);
  // The next one continues from the new end, with no reload.
  sync.delta("c", "m", 12, "!");
  flush();
  assert.equal(state.shown, "Hello, world!");
  assert.equal(state.reloads, 0);
  // One that is shown to its end, or ends inside it, changes nothing.
  sync.delta("c", "m", 5, ", wor");
  flush();
  assert.equal(state.shown, "Hello, world!");
});

test("a delta held while the chat is read again is joined to what it returns, from where they overlap", async () => {
  const { state, sync, flush } = host({ shown: "Hello", engine: "Hello, wor" });
  // Starts past what is shown: the chat is read again, and returns ten characters.
  sync.delta("c", "m", 8, "or");
  // Held: it starts inside what the reload returns ("or" is there) and runs past it.
  sync.delta("c", "m", 8, "orld");
  // Held: entirely inside it.
  sync.delta("c", "m", 7, "wo");
  // Held: starts at the end the others reach.
  sync.delta("c", "m", 12, "!");
  await tick();
  flush();
  assert.equal(state.shown, "Hello, world!");
  assert.equal(state.reloads, 1);
  sync.delta("c", "m", 13, "?");
  flush();
  assert.equal(state.shown, "Hello, world!?");
  assert.equal(state.reloads, 1);
});

test("a delta for a chat that is not loaded is dropped, and causes no reload", async () => {
  let loaded = false;
  const { state, sync, flush } = host({ loaded: () => loaded });
  for (let at = 100; at < 300; at += 10) sync.delta("c", "m", at, "x".repeat(10));
  await tick();
  flush();
  assert.equal(state.reloads, 0);
  assert.equal(state.shown, "");
  // Once it is loaded its deltas count: this one starts past the copy that was loaded, so it reads the chat.
  loaded = true;
  state.engine = "abc";
  sync.delta("c", "m", 5, "xy");
  assert.equal(state.reloads, 1);
});

test("a chat that is forgotten has its replies read from the state again, and a read still in flight is ignored", async () => {
  const { state, sync, flush } = host({ shown: "abc", engine: "abc" });
  sync.delta("c", "m", 3, "d");
  flush();
  assert.equal(state.shown, "abcd");
  // The copy shown was replaced by one that says nothing of the reply's end (an evicted chat loaded again, short).
  sync.forgetChat("c");
  state.shown = "ab";
  sync.delta("c", "m", 2, "cd");
  flush();
  assert.equal(state.shown, "abcd");
  assert.equal(state.reloads, 0);

  // A chat that is read again for a missing piece and forgotten meanwhile: the answer is not applied, and nothing is left waiting.
  state.shown = "ab";
  state.engine = "abcdef";
  sync.forgetChat("c");
  sync.delta("c", "m", 4, "ef");
  assert.equal(state.reloads, 1);
  sync.forgetChat("c");
  await tick();
  flush();
  state.shown = "ab";
  sync.delta("c", "m", 2, "cd");
  flush();
  assert.equal(state.shown, "abcd");
  // Only the chat that was named is forgotten.
  const other = host();
  other.sync.delta("c1", "m1", 0, "x");
  other.sync.delta("c2", "m2", 0, "y");
  other.flush();
  other.sync.forgetChat("c1");
  other.state.shown = "";
  other.sync.delta("c1", "m1", 0, "x");
  other.sync.delta("c2", "m2", 0, "y");
  other.flush();
  // m1 was forgotten and starts again from the state; m2 was not, and "y" at 0 is already counted.
  assert.equal(other.state.shown, "x");
});

test("an end never moves back when a copy read earlier is seeded, and a shorter copy of a streaming reply is not kept", () => {
  const { state, sync, flush } = host();
  sync.seed([{ id: "m", content: "abcdef" }], "c");
  sync.seed([{ id: "m", content: "abc" }], "c");
  state.shown = "abcdef";
  sync.delta("c", "m", 6, "g");
  flush();
  assert.equal(state.shown, "abcdefg");
  assert.equal(state.reloads, 0);

  // The text that is kept goes with it: a copy read before deltas that were applied since leaves the longer text of a reply that is
  // still streaming, and takes the newer copy of one that was written again or has finished.
  const shown = {
    messages: [
      { id: "a", status: "streaming", content: "Hello, world" },
      { id: "b", status: "streaming", content: "new text" },
      { id: "c", status: "streaming", content: "abc" },
    ],
  };
  const read = {
    messages: [
      { id: "a", status: "streaming", content: "Hello" },
      { id: "b", status: "streaming", content: "again" },
      { id: "c", status: "complete", content: "ab" },
    ],
  };
  const kept = keepLongerText(shown, read);
  assert.deepEqual(
    kept.messages.map((m) => m.content),
    ["Hello, world", "again", "ab"],
  );
  assert.equal(keepLongerText(shown, shown), shown);
});
