import test from "node:test";
import assert from "node:assert/strict";
import { COALESCE_MS, createDeltaCoalescer, flushAround } from "@jai/chat-state/delta-coalescer";
import { createDeltaSync } from "@jai/chat-state/delta-sync";

// Timers the test runs itself, so the window is exact and a timer left alive is seen: `live()` is how many are waiting.
function fakeTimers(t) {
  const waiting = new Map();
  let now = 0,
    serial = 0;
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    const handle = { id: ++serial };
    waiting.set(handle, { at: now + ms, fn });
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => {
    waiting.delete(handle);
  });
  return {
    live: () => waiting.size,
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...waiting]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        waiting.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
    },
  };
}

const delta = (chatId, messageId, offset, text) => ({
  chatId,
  type: "delta",
  messageId,
  delta: text,
  offset,
});
const setup = (t) => {
  const clock = fakeTimers(t);
  const sent = [];
  const coalescer = createDeltaCoalescer({ send: (event) => sent.push(event) });
  return { clock, sent, coalescer };
};

test("deltas inside the window go out as one, when the window ends", (t) => {
  const { clock, sent, coalescer } = setup(t);
  coalescer.push(delta("c", "m", 0, "Hel"));
  clock.tick(10);
  coalescer.push(delta("c", "m", 3, "lo, "));
  clock.tick(COALESCE_MS - 11);
  assert.deepEqual(sent, [], "nothing is sent before the window ends");
  clock.tick(1);
  assert.deepEqual(sent, [delta("c", "m", 0, "Hello, ")]);
  assert.equal(clock.live(), 0);
});

test("the window opens with the first delta and does not slide with the next", (t) => {
  const { clock, sent, coalescer } = setup(t);
  for (let at = 0; at < 100; at += 5) {
    coalescer.push(delta("c", "m", at, "abcde"));
    clock.tick(5);
  }
  // 100 ms of a delta every 5 ms: a window of 28 ms ends at 28, 56, 84 (a slid window would never end while they keep coming).
  assert.equal(sent.length >= 3, true);
  assert.equal(
    sent[0].delta.length,
    30,
    "the first window held the deltas of 0 to 28 ms, and the one at 30 was not in it yet",
  );
});

test("coalesced text and offsets equal the uncoalesced stream", (t) => {
  const { clock, sent, coalescer } = setup(t);
  // A fixed pseudo-random stream: pieces of 1 to 90 characters, arriving 0 to 9 ms apart (a model's tokens arrive about that fast).
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let text = "",
    pieces = 0;
  for (let i = 0; i < 400; i++) {
    const piece = String.fromCharCode(97 + (i % 26)).repeat(1 + Math.floor(random() * 90));
    coalescer.push(delta("c", "m", text.length, piece));
    text += piece;
    pieces++;
    clock.tick(Math.floor(random() * 10));
  }
  coalescer.flush("c");
  let shown = "";
  for (const event of sent) {
    assert.equal(event.type, "delta");
    assert.equal(event.offset, shown.length, "each delta starts where the text shown so far ends");
    shown += event.delta;
  }
  assert.equal(shown, text);
  assert.equal(sent.length < pieces / 3, true, `${sent.length} messages for ${pieces} pieces`);
  assert.equal(clock.live(), 0);
});

test("a delta that does not continue the held text sends it first", (t) => {
  const { clock, sent, coalescer } = setup(t);
  coalescer.push(delta("c", "m", 0, "abc"));
  // A gap (the held text ends at 3, this one starts at 5), another message, and a delta that starts before the end.
  coalescer.push(delta("c", "m", 5, "xy"));
  assert.deepEqual(sent, [delta("c", "m", 0, "abc")]);
  coalescer.push(delta("c", "other", 7, "z"));
  assert.deepEqual(sent.at(-1), delta("c", "m", 5, "xy"));
  coalescer.push(delta("c", "other", 5, "w"));
  assert.deepEqual(sent.at(-1), delta("c", "other", 7, "z"));
  clock.tick(COALESCE_MS);
  assert.deepEqual(sent.at(-1), delta("c", "other", 5, "w"));
  assert.equal(sent.length, 4);
});

test("a non-delta event never arrives before the deltas that came before it", (t) => {
  const { clock, sent, coalescer } = setup(t);
  const log = [];
  // What the engine would emit, in order: deltas of two chats, and events of both.
  const stream = [
    delta("a", "m1", 0, "one "),
    delta("b", "m2", 0, "uno "),
    delta("a", "m1", 4, "two"),
    { chatId: "a", type: "messages", chat: { id: "a" } },
    delta("a", "m1", 7, " three"),
    delta("b", "m2", 4, "dos"),
    { chatId: "a", type: "completed", chat: { id: "a" } },
    { chatId: "b", type: "completed", chat: { id: "b" } },
  ];
  for (const event of stream) {
    coalescer.push(event);
    log.push(event);
    clock.tick(3);
  }
  clock.tick(100);
  // Per chat, the sent events replay the emitted ones: deltas joined, events where they were.
  for (const chatId of ["a", "b"]) {
    const sentIds = sent
      .filter((e) => e.chatId === chatId)
      .map((e) => (e.type === "delta" ? "delta" : e.type));
    const emittedIds = [];
    for (const e of log.filter((e) => e.chatId === chatId))
      if (e.type !== "delta" || emittedIds.at(-1) !== "delta") emittedIds.push(e.type);
    assert.deepEqual(sentIds, emittedIds, `chat ${chatId}`);
    // And no event carries text that a later delta repeats: the text of the deltas sent before an event is all the text emitted before it.
    let shown = "";
    for (const e of sent.filter((e) => e.chatId === chatId)) {
      if (e.type === "delta") {
        assert.equal(e.offset, shown.length);
        shown += e.delta;
      } else {
        const emittedBefore = log
          .slice(0, log.indexOf(log.find((x) => x.type === e.type && x.chatId === chatId)))
          .filter((x) => x.type === "delta" && x.chatId === chatId)
          .map((x) => x.delta)
          .join("");
        assert.equal(shown, emittedBefore, `${e.type} of ${chatId}`);
      }
    }
  }
  assert.equal(clock.live(), 0);
});

test("a non-delta event goes out at once, after the text held for its chat and not for another", (t) => {
  const { sent, coalescer } = setup(t);
  coalescer.push(delta("a", "m", 0, "text of a"));
  coalescer.push(delta("b", "m", 0, "text of b"));
  coalescer.push({ chatId: "a", type: "workState", chat: {} });
  assert.deepEqual(
    sent.map((e) => [e.chatId, e.type]),
    [
      ["a", "delta"],
      ["a", "workState"],
    ],
  );
});

test("flush(chatId) sends what is held for that chat only; flush() sends all", (t) => {
  const { clock, sent, coalescer } = setup(t);
  coalescer.push(delta("a", "m", 0, "A"));
  coalescer.push(delta("b", "m", 0, "B"));
  coalescer.flush("a");
  assert.deepEqual(sent, [delta("a", "m", 0, "A")]);
  coalescer.flush("a");
  assert.equal(sent.length, 1, "a second flush sends nothing");
  coalescer.flush();
  assert.deepEqual(sent.at(-1), delta("b", "m", 0, "B"));
  assert.equal(clock.live(), 0);
  clock.tick(1000);
  assert.equal(sent.length, 2);
});

test("a deleted chat drops the text held for it and for what went with it", (t) => {
  const { clock, sent, coalescer } = setup(t);
  coalescer.push(delta("gone", "m", 0, "x"));
  coalescer.push(delta("agent", "m", 0, "y"));
  coalescer.push(delta("kept", "m", 0, "z"));
  coalescer.push({ chatId: "gone", type: "deleted", removed: ["gone", "agent"] });
  assert.deepEqual(sent, [{ chatId: "gone", type: "deleted", removed: ["gone", "agent"] }]);
  clock.tick(1000);
  assert.deepEqual(sent.at(-1), delta("kept", "m", 0, "z"), "another chat's text is still sent");
  assert.equal(sent.length, 2);
  // A delete that waits out Undo has no `removed`, and drops its own chat's text.
  coalescer.push(delta("later", "m", 0, "q"));
  coalescer.push({ chatId: "later", type: "deleted", pending: true });
  clock.tick(1000);
  assert.equal(sent.length, 3);
  assert.equal(clock.live(), 0);
});

test("dispose sends what is held, leaves no timer, and later events pass straight through", (t) => {
  const { clock, sent, coalescer } = setup(t);
  coalescer.push(delta("a", "m", 0, "A"));
  coalescer.push(delta("b", "m", 0, "B"));
  assert.equal(clock.live(), 2);
  coalescer.dispose();
  assert.equal(clock.live(), 0);
  assert.equal(sent.length, 2);
  coalescer.push(delta("a", "m", 1, "!"));
  coalescer.push({ chatId: "a", type: "completed" });
  assert.deepEqual(
    sent.slice(2).map((e) => e.type),
    ["delta", "completed"],
  );
  assert.equal(clock.live(), 0, "nothing is held after dispose");
  coalescer.dispose();
  clock.tick(1000);
  assert.equal(sent.length, 4);
});

test("a send that throws from the timer is logged, not thrown, and the next window works", (t) => {
  const clock = fakeTimers(t);
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  let broken = true;
  const sent = [];
  const coalescer = createDeltaCoalescer({
    send: (event) => {
      if (broken) throw new Error("the window is gone");
      sent.push(event);
    },
  });
  coalescer.push(delta("c", "m", 0, "lost"));
  assert.doesNotThrow(() => clock.tick(COALESCE_MS));
  assert.equal(errors.length, 1);
  broken = false;
  coalescer.push(delta("c", "m", 4, "kept"));
  clock.tick(COALESCE_MS);
  assert.deepEqual(sent, [delta("c", "m", 4, "kept")]);
  assert.equal(clock.live(), 0);
});

test("an event that is not a well-formed delta is sent as it is, after the held text", (t) => {
  const { sent, coalescer } = setup(t);
  coalescer.push(delta("c", "m", 0, "abc"));
  coalescer.push({ chatId: "c", type: "delta", messageId: "m", offset: 3 });
  assert.deepEqual(
    sent.map((e) => e.delta),
    ["abc", undefined],
  );
});

// A window that applies deltas the way the renderer does (deltaSync, which takes only the end of a delta that starts before the text it has) and that
// replaces a chat with a copy returned by an IPC call, as JaiApp does with the result of a handler.
function window(t) {
  const clock = fakeTimers(t);
  const shown = { content: "" };
  const sync = createDeltaSync({
    lengthOf: () => shown.content.length,
    append: (_chat, _message, at, text) => {
      if (shown.content.length === at) shown.content += text;
    },
    reload: async () => shown.content.length,
  });
  const engine = { text: "" };
  const coalescer = createDeltaCoalescer({
    send: (event) => {
      if (event.type === "delta")
        sync.delta(event.chatId, event.messageId, event.offset, event.delta);
    },
  });
  // The engine streams `text`; getChat returns everything streamed so far.
  const stream = (text) => {
    coalescer.push(delta("c", "m", engine.text.length, text));
    engine.text += text;
  };
  const getChat = () => ({ content: engine.text });
  const merge = (copy) => {
    shown.content = copy.content;
    sync.seen([{ id: "m", content: copy.content }]);
  };
  return { clock, shown, engine, coalescer, stream, getChat, merge };
}

test("a copy of the chat returned by a handler wrapped in flushAround never freezes the reply", async (t) => {
  const w = window(t);
  for (let i = 0; i < 5; i++) w.stream(`a${i} `);
  w.clock.tick(40);
  w.stream("b0 ");
  w.stream("b1 ");
  // A handler that returns the chat while text for it is held: b0 and b1 are in the copy, and a batch that covers them is held.
  const handler = flushAround(w.coalescer, () => w.getChat());
  w.merge(await handler());
  w.stream("b2 ");
  w.stream("b3 ");
  w.clock.tick(40);
  assert.equal(w.shown.content, w.engine.text, "text after the copy reaches the window");
  for (let i = 0; i < 3; i++) {
    w.stream(`c${i} `);
    w.clock.tick(40);
  }
  assert.equal(w.shown.content, w.engine.text);
});

// Before the window took the missing end of a delta that starts inside what it shows (deltaSync, Step 2 of the performance plan), a copy
// taken without flushAround made it drop what followed: this was the failure flushAround was written for. The window now takes the end
// of the batch, so the same sequence loses nothing; flushAround still keeps the batch from starting before the copy at all.
test("without flushAround a copy taken while text is held does not freeze the reply: the window takes the end of the batch that starts inside the copy", async (t) => {
  const w = window(t);
  for (let i = 0; i < 5; i++) w.stream(`a${i} `);
  w.clock.tick(40);
  w.stream("b0 ");
  w.stream("b1 ");
  w.merge(w.getChat());
  w.stream("b2 ");
  w.stream("b3 ");
  w.clock.tick(40);
  assert.equal(
    w.shown.content,
    w.engine.text,
    "the batch that began before the copy added its end",
  );
  for (let i = 0; i < 3; i++) {
    w.stream(`c${i} `);
    w.clock.tick(40);
  }
  assert.equal(w.shown.content, w.engine.text);
});

test("flushAround sends what is held before the handler runs and again before its result goes back, and passes the result and errors through", async (t) => {
  const { sent, coalescer } = setup(t);
  const seen = [];
  const handler = flushAround(coalescer, async (a, b) => {
    seen.push(sent.length);
    coalescer.push(delta("c", "m", 3, "def"));
    return a + b;
  });
  coalescer.push(delta("c", "m", 0, "abc"));
  assert.equal(await handler(1, 2), 3);
  assert.deepEqual(seen, [1], "abc was sent before the handler ran");
  assert.deepEqual(
    sent.map((e) => e.delta),
    ["abc", "def"],
    "and def, which came while it ran, before the result",
  );
  await assert.rejects(
    flushAround(coalescer, () => {
      throw new Error("refused");
    })(),
    /refused/,
  );
});
