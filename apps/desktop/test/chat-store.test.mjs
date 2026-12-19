// The window's stores for chats, thumbnails and agents (renderer/src/mac/chatStore.ts, thumbStore.ts, agentStore.ts): what is read at
// boot, what is read when a chat opens, what each kind of event changes, and who is told. The shell reads summaries; a chat's full copy
// is read when the chat is shown and kept in a small LRU. The engine is a fake that counts every call.
import test from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const {
  MAX_LOADED_CHATS,
  createChatStore,
  summaryFrom,
  chatStore,
  useChatSummaries,
  useLoadedChat,
  MAX_THUMB_URLS,
  createThumbStore,
  thumbStore,
  useChatThumbs,
  agentStore,
  createAgentStore,
  useChatAgents,
} = await load("chatStore", "thumbStore", "agentStore");
await stopEsbuild();
const h = React.createElement;

/* ---------- Fixtures ---------- */

const KEYS = [
  "id",
  "title",
  "draft",
  "status",
  "role",
  "parentChatId",
  "workState",
  "preferredRoute",
  "preferredEffort",
  "folderId",
  "workspacePath",
  "position",
  "createdAt",
  "updatedAt",
  "lastUsedAt",
  "outcome",
  "resultSummary",
  "decision",
  "inbox",
];
const summary = (id, extra = {}) => ({
  id,
  title: `Chat ${id}`,
  draft: "",
  status: "idle",
  role: "chat",
  parentChatId: null,
  workState: null,
  preferredRoute: "automatic",
  preferredEffort: null,
  folderId: null,
  workspacePath: null,
  position: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: "2026-01-01T00:00:00.000Z",
  outcome: null,
  resultSummary: null,
  decision: null,
  inbox: { items: [], remaining: 0, waiting: null },
  ...extra,
});
const message = (id, content, status = "complete") => ({
  id,
  role: "assistant",
  content,
  status,
  route: null,
  routeReason: null,
  error: null,
  attachments: [],
});
/** What getChat returns: the summary's fields except `position`, and the transcript. */
const full = (id, messages = [], extra = {}) => {
  const { position: _position, ...fields } = summary(id);
  return {
    ...fields,
    messages,
    queuedMessages: [],
    draftAttachments: [],
    ...extra,
  };
};

/** The engine as the window sees it. Every call is counted; `hold(id)` keeps the answer to getChat(id) until `release(id)`. */
function fakeEngine(ids, { chats = {}, rows = {} } = {}) {
  const calls = { list: 0, getChat: [], createChat: 0 };
  const held = new Map();
  const data = new Map(ids.map((id) => [id, chats[id] ?? full(id, [message(`${id}-m`, "hi")])]));
  const api = {
    listChatSummaries: async () => {
      calls.list++;
      return ids.map((id) => summary(id, rows[id]));
    },
    getChat: (id) => {
      calls.getChat.push(id);
      const answer = () => structuredClone(data.get(id));
      if (!held.has(id)) return Promise.resolve(answer());
      return new Promise((resolve) => (held.get(id).release = () => resolve(answer())));
    },
    createChat: async () => {
      calls.createChat++;
      return full("fresh");
    },
  };
  return {
    api,
    calls,
    data,
    hold: (id) => held.set(id, {}),
    release: (id) => {
      const entry = held.get(id);
      held.delete(id);
      entry.release();
    },
  };
}
const ids = (n, prefix = "c") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Counts the notifications each subscription gets. */
function listen(store) {
  const counts = {};
  const add = (name, subscribe) => {
    counts[name] = 0;
    return subscribe(() => counts[name]++);
  };
  return {
    counts,
    list: () => add("list", store.subscribeList),
    summary: (id) => add(`summary:${id}`, (cb) => store.subscribeSummary(id, cb)),
    chat: (id) => add(`chat:${id}`, (cb) => store.subscribeChat(id, cb)),
    draft: (id) => add(`draft:${id}`, (cb) => store.subscribeDraft(id, cb)),
  };
}
const streamingChat = (id, content = "") =>
  full(id, [message(`${id}-user`, "go"), message(`${id}-reply`, content, "streaming")], {
    status: "running",
  });
const delta = (chatId, offset, text) => ({
  chatId,
  type: "delta",
  messageId: `${chatId}-reply`,
  offset,
  delta: text,
});
const textOf = (store, id) =>
  store.getChat(id).messages.find((m) => m.id === `${id}-reply`).content;

/* ---------- Boot ---------- */

test("boot reads the summaries of every chat once, and the transcript of the one it opens once", async () => {
  const engine = fakeEngine(ids(100));
  const store = createChatStore(engine.api);
  const active = await store.boot();
  await store.loadChat(active);
  assert.equal(active, "c0");
  assert.equal(engine.calls.list, 1);
  assert.deepEqual(engine.calls.getChat, ["c0"]);
  assert.equal(store.getSummaries().length, 100);
  assert.deepEqual(store.loadedIds(), ["c0"]);
  // The drafts of every chat come with the summaries.
  assert.equal(store.getDraft("c42"), "");
  // The list is the engine's order, and its first chat is the one to open.
  const second = createChatStore(fakeEngine(["b", "a"]).api);
  assert.equal(await second.boot(), "b");
  assert.equal(MAX_LOADED_CHATS, 24);
  assert.equal(MAX_THUMB_URLS, 150);
});

test("with no chat yet, boot makes one and shows it without reading it again", async () => {
  const engine = fakeEngine([]);
  const store = createChatStore(engine.api);
  assert.equal(await store.boot(), "fresh");
  await store.loadChat("fresh");
  assert.equal(engine.calls.createChat, 1);
  assert.deepEqual(engine.calls.getChat, []);
  assert.equal(store.getSummaries().length, 1);
});

/* ---------- Opening a chat ---------- */

test("opening a chat reads it once however many ask, and a chat already read is not read again", async () => {
  const engine = fakeEngine(ids(10));
  const store = createChatStore(engine.api);
  await store.boot();
  const [a, b, c] = await Promise.all([
    store.loadChat("c5"),
    store.loadChat("c5"),
    store.loadChat("c5"),
  ]);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(engine.calls.getChat.filter((id) => id === "c5").length, 1);
  await store.loadChat("c5");
  assert.equal(engine.calls.getChat.filter((id) => id === "c5").length, 1);
  // A failed read is not kept: asking again reads again.
  engine.data.delete("c6");
  engine.api.getChat = async () => Promise.reject(new Error("Chat not found"));
  await assert.rejects(store.loadChat("c6"), /not found/);
  await assert.rejects(store.loadChat("c6"), /not found/);
});

test("a chat that was deleted while it was being read is not kept, and neither is one deleted with Undo still possible", async () => {
  const engine = fakeEngine(ids(10));
  const store = createChatStore(engine.api);
  await store.boot();
  engine.hold("c3");
  const reading = store.loadChat("c3");
  store.applyEvent({ chatId: "c3", type: "deleted" });
  engine.release("c3");
  assert.equal(await reading, undefined);
  assert.equal(store.isLoaded("c3"), false);
  assert.equal(store.getSummary("c3"), undefined);
  assert.equal(
    store.getSummaries().some((s) => s.id === "c3"),
    false,
  );

  engine.hold("c4");
  const second = store.loadChat("c4");
  store.markPendingDelete("c4");
  engine.release("c4");
  assert.equal(await second, undefined);
  assert.equal(store.isLoaded("c4"), false);
  // Its events are ignored until it is restored.
  assert.equal(
    store.applyEvent({ chatId: "c4", type: "completed", chat: full("c4") }).handled,
    "ignored",
  );
  store.applyEvent({ chatId: "c4", type: "restored", chat: full("c4") });
  assert.equal(store.isPendingDelete("c4"), false);
});

test("a copy read before deltas that arrived since does not shorten the reply, and the reply goes on from where it is", async () => {
  const engine = fakeEngine(ids(10));
  const store = createChatStore(engine.api);
  await store.boot();
  // The chat is open, and being read; the copy the engine answers with is the older one.
  store.setPinned(["c8"]);
  engine.data.set("c8", streamingChat("c8", "Hello"));
  engine.hold("c8");
  const reading = store.loadChat("c8");
  // The reply started: the event carries the chat, which is shown at once. Its deltas follow.
  store.applyEvent({ chatId: "c8", type: "started", chat: streamingChat("c8", "") });
  assert.equal(store.isLoaded("c8"), true);
  store.applyEvent(delta("c8", 0, "Hello"));
  store.applyEvent(delta("c8", 5, ", world"));
  assert.equal(textOf(store, "c8"), "Hello, world");
  engine.release("c8");
  await reading;
  assert.equal(textOf(store, "c8"), "Hello, world");
  store.applyEvent(delta("c8", 12, "!"));
  assert.equal(textOf(store, "c8"), "Hello, world!");
  // Nothing was read again for it.
  assert.deepEqual(
    engine.calls.getChat.filter((id) => id === "c8"),
    ["c8"],
  );
});

test("a delta that starts inside what is shown and runs past it adds only the end", async () => {
  const engine = fakeEngine(ids(3), { chats: { c1: streamingChat("c1", "Hello") } });
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("c1");
  store.applyEvent(delta("c1", 3, "lo, world"));
  assert.equal(textOf(store, "c1"), "Hello, world");
  // c0 was read at boot, c1 when it was asked for, and the delta read nothing.
  assert.deepEqual(engine.calls.getChat, ["c0", "c1"]);
});

/* ---------- Who is told ---------- */

test("200 deltas of a chat in the background, its agents, and its drafts tell no list, summary or other chat's subscriber", async () => {
  const engine = fakeEngine(ids(100), { chats: { c7: streamingChat("c7", "") } });
  const store = createChatStore(engine.api);
  const agents = createAgentStore();
  const active = await store.boot();
  await store.loadChat(active);
  store.setPinned([active]);
  await store.loadChat("c7");
  const watch = listen(store);
  watch.list();
  watch.summary(active);
  watch.summary("c7");
  watch.chat(active);
  watch.chat("c7");
  watch.draft(active);
  let activeAgents = 0;
  agents.subscribe(active, () => activeAgents++);
  const reads = engine.calls.getChat.length;

  for (let i = 0; i < 200; i++) {
    store.applyEvent(delta("c7", i, "x"));
    // A chat nobody has read: its deltas are dropped, and nothing is read for them.
    store.applyEvent(delta("c50", i + 100, "y"));
  }
  agents.set("c7", [{ id: "a" }]);
  agentStore.set("c7", [{ id: "a" }]);
  store.setDraft("c7", "typed in the background");
  // What this window itself saved a moment ago, reaching it again, changes nothing.
  store.applyEvent({ chatId: active, type: "draft", draft: "an older text" });

  assert.equal(textOf(store, "c7").length, 200);
  assert.equal(watch.counts["chat:c7"], 200);
  assert.deepEqual(
    Object.entries(watch.counts).filter(([name, n]) => n !== 0 && name !== "chat:c7"),
    [],
  );
  assert.equal(activeAgents, 0);
  assert.equal(engine.calls.getChat.length, reads);
  assert.equal(store.isLoaded("c50"), false);
});

test("a delta moves nothing a snapshot shows except the reply's own chat: list and summaries keep their identity", async () => {
  const engine = fakeEngine(ids(5), {
    chats: { c2: streamingChat("c2", "") },
    rows: { c2: { status: "running" } },
  });
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("c2");
  const list = store.getSummaries();
  const row = store.getSummary("c2");
  const copy = store.getChat("c2");
  store.applyEvent(delta("c2", 0, "abc"));
  assert.equal(store.getSummaries(), list);
  assert.equal(store.getSummary("c2"), row);
  assert.notEqual(store.getChat("c2"), copy);
  assert.equal(store.getChat("c2"), store.getChat("c2"));
  // The same summary arriving again is not a change.
  const watch = listen(store);
  watch.list();
  watch.summary("c2");
  store.applyEvent({ chatId: "c2", type: "messages", chat: store.getChat("c2") });
  assert.equal(store.getSummaries(), list);
  assert.deepEqual(watch.counts, { list: 0, "summary:c2": 0 });
  // A different one is.
  store.applyEvent({
    chatId: "c2",
    type: "completed",
    chat: { ...store.getChat("c2"), status: "idle", title: "Renamed" },
  });
  assert.notEqual(store.getSummaries(), list);
  assert.equal(store.getSummary("c2").title, "Renamed");
  assert.deepEqual(watch.counts, { list: 1, "summary:c2": 1 });
});

/* ---------- Events ---------- */

test("an event that carries a chat always updates its summary, and its full copy only when the chat is read or on screen", async () => {
  const engine = fakeEngine(ids(10));
  const store = createChatStore(engine.api);
  const active = await store.boot();
  await store.loadChat(active);
  store.setPinned([active]);
  await store.loadChat("c2");
  const reads = engine.calls.getChat.length;

  // Not read, not on screen: the summary changes and no transcript is kept.
  let result = store.applyEvent({ chatId: "c9", type: "started", chat: streamingChat("c9", "") });
  assert.deepEqual(result, { handled: "chat", known: true });
  assert.equal(store.getSummary("c9").status, "running");
  assert.equal(store.isLoaded("c9"), false);
  // Read: both.
  result = store.applyEvent({ chatId: "c2", type: "started", chat: streamingChat("c2", "") });
  assert.equal(store.getSummary("c2").status, "running");
  assert.equal(store.getChat("c2").status, "running");
  // On screen and not read yet: the event's copy is the one shown.
  store.setPinned([active, "c4"]);
  store.applyEvent({ chatId: "c4", type: "workState", chat: full("c4", [message("m", "now")]) });
  assert.equal(store.getChat("c4").messages[0].content, "now");
  assert.equal(engine.calls.getChat.length, reads);

  // A chat the window did not have is added at the front; a hidden agent never is.
  result = store.applyEvent({ chatId: "new", type: "created", chat: full("new") });
  assert.deepEqual(result, { handled: "chat", known: false });
  assert.equal(store.getSummaries()[0].id, "new");
  store.applyEvent({ chatId: "ag", type: "created", chat: full("ag", [], { role: "agent" }) });
  assert.equal(store.getSummary("ag"), undefined);

  // The summary has the summary's keys and nothing of the transcript, and keeps what getChat does not say (position).
  assert.deepEqual(Object.keys(store.getSummary("c9")).sort(), [...KEYS].sort());
  assert.equal(store.getSummary("c9").position, 3);
  assert.equal(summaryFrom(full("z")).position, 0);
});

test("started and queued empty the composer's draft; metadata events change the route and effort and leave typed text alone", async () => {
  const engine = fakeEngine(ids(4));
  const store = createChatStore(engine.api);
  const active = await store.boot();
  await store.loadChat(active);
  store.setDraft(active, "hello wor");
  // The echo of the draft this window saved a moment ago must not take back what was typed since.
  store.applyEvent({ chatId: active, type: "draft", draft: "hello" });
  assert.equal(store.getDraft(active), "hello wor");
  store.applyEvent({ chatId: active, type: "preferredRoute", preferredRoute: "claude-opus" });
  store.applyEvent({ chatId: active, type: "preferredEffort", preferredEffort: "high" });
  assert.equal(store.getSummary(active).preferredRoute, "claude-opus");
  assert.equal(store.getChat(active).preferredRoute, "claude-opus");
  assert.equal(store.getChat(active).preferredEffort, "high");
  // A chat that has no entry gets the saved one.
  store.applyEvent({ chatId: "c2", type: "draft", draft: "saved" });
  assert.equal(store.getDraft("c2"), "");
  store.applyEvent({ chatId: "new", type: "created", chat: full("new") });
  store.applyEvent({ chatId: "new", type: "draft", draft: "saved" });
  assert.equal(store.getDraft("new"), "saved");
  // Sending empties it.
  store.applyEvent({ chatId: active, type: "started", chat: streamingChat(active, "") });
  assert.equal(store.getDraft(active), "");
  store.setDraft(active, "next");
  store.applyEvent({ chatId: active, type: "queued", chat: streamingChat(active, "") });
  assert.equal(store.getDraft(active), "");
});

test("a deleted chat goes from the list, its copy and its draft, and the chat to show next is the first", async () => {
  const engine = fakeEngine(["a", "b", "c"]);
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("a");
  const watch = listen(store);
  watch.list();
  watch.chat("a");
  watch.draft("a");
  assert.equal(
    store.applyEvent({ chatId: "a", type: "deleted", pending: true }).handled,
    "deleted",
  );
  assert.equal(
    store.getSummaries().some((s) => s.id === "a"),
    false,
  );
  assert.equal(store.isLoaded("a"), false);
  assert.equal(store.getDraft("a"), undefined);
  assert.deepEqual(watch.counts, { list: 1, "chat:a": 1, "draft:a": 1 });
  assert.equal(store.fallbackChat(), "b");
  store.applyEvent({ chatId: "b", type: "deleted" });
  assert.equal(store.fallbackChat(), "c");
  store.applyEvent({ chatId: "c", type: "deleted" });
  assert.equal(store.fallbackChat(), undefined);
});

test("calls and the results of calls change a known chat only", async () => {
  const engine = fakeEngine(["p", "t"]);
  const store = createChatStore(engine.api);
  await store.boot();
  assert.equal(store.isLoaded("t"), false);
  // The result of a call for a chat that was deleted meanwhile does not bring it back.
  store.applyChat(full("gone"));
  assert.equal(store.getSummary("gone"), undefined);
  // For a known one it is merged: the newer lastUsedAt stays, and the copy is replaced.
  await store.loadChat("t");
  store.markUsed("t", "2026-02-01T00:00:00.000Z");
  store.applyChat(
    full("t", [message("x", "renamed")], {
      title: "New name",
      lastUsedAt: "2026-01-15T00:00:00.000Z",
    }),
  );
  assert.equal(store.getChat("t").title, "New name");
  assert.equal(store.getChat("t").lastUsedAt, "2026-02-01T00:00:00.000Z");
  assert.equal(store.getSummary("t").title, "New name");
  // Used a moment ago never moves back.
  store.markUsed("t", "2026-01-01T00:00:00.000Z");
  assert.equal(store.getSummary("t").lastUsedAt, "2026-02-01T00:00:00.000Z");
});

/* ---------- The cap ---------- */

test("at most MAX_LOADED_CHATS copies are kept, the chats on screen are never dropped, and a dropped chat's deltas are not followed", async () => {
  const engine = fakeEngine(ids(60), { chats: { c10: streamingChat("c10", "") } });
  const store = createChatStore(engine.api);
  const active = await store.boot();
  await store.loadChat(active);
  store.setPinned([active, "c1"]);
  await store.loadChat("c1");
  const watch = listen(store);
  watch.chat("c10");
  for (let i = 2; i < 60; i++) await store.loadChat(`c${i}`);
  assert.equal(store.loadedIds().length, MAX_LOADED_CHATS);
  assert.ok(store.isLoaded(active));
  assert.ok(store.isLoaded("c1"));
  // The oldest of the others went first, and the newest are there.
  assert.equal(store.isLoaded("c10"), false);
  assert.ok(store.isLoaded("c59"));
  assert.ok(watch.counts["chat:c10"] >= 1);
  // Its reply goes on: nothing is appended, and nothing is read for it.
  const reads = engine.calls.getChat.length;
  for (let i = 0; i < 20; i++) store.applyEvent(delta("c10", 40 + i, "z"));
  assert.equal(engine.calls.getChat.length, reads);
  // Opened again it is read, as a chat read for the first time.
  engine.data.set("c10", streamingChat("c10", "abc"));
  await store.loadChat("c10");
  store.applyEvent(delta("c10", 3, "def"));
  assert.equal(textOf(store, "c10"), "abcdef");
  // When the chat on screen changes, the one left can go.
  store.setPinned(["c59"]);
  assert.equal(store.loadedIds().length, MAX_LOADED_CHATS);
});

/* ---------- A read that is older than what arrived while it ran ---------- */

test("a copy read for a chat does not replace the copy an event brought while it was being read", async () => {
  const engine = fakeEngine(ids(8));
  const store = createChatStore(engine.api);
  await store.boot();
  const finished = (id) =>
    full(id, [message(`${id}-user`, "go"), message(`${id}-reply`, "Hello, world")], {
      status: "idle",
    });
  const answerMidReply = (id) => engine.data.set(id, streamingChat(id, "Hel"));
  // The chat on screen: the engine answers while the reply is half written, and the reply ends before the answer arrives.
  store.setPinned(["c4"]);
  answerMidReply("c4");
  engine.hold("c4");
  const shown = store.loadChat("c4");
  store.applyEvent({ chatId: "c4", type: "completed", chat: finished("c4") });
  engine.release("c4");
  await shown;
  const reply = (id) => store.getChat(id).messages.find((m) => m.id === `${id}-reply`);
  assert.deepEqual([reply("c4").status, reply("c4").content], ["complete", "Hello, world"]);
  assert.equal(store.getChat("c4").status, "idle");
  // The same for a chat that is not on screen yet but is being read (a chat that is opening).
  answerMidReply("c5");
  engine.hold("c5");
  const opening = store.loadChat("c5");
  store.applyEvent({ chatId: "c5", type: "completed", chat: finished("c5") });
  engine.release("c5");
  await opening;
  assert.deepEqual([reply("c5").status, reply("c5").content], ["complete", "Hello, world"]);
});

test("a gap that makes the open chat be read again does not let that older read replace a copy an event brought meanwhile", async () => {
  const engine = fakeEngine(ids(4), { chats: { c1: streamingChat("c1", "Hello") } });
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("c1");
  assert.equal(textOf(store, "c1"), "Hello");
  // The window missed text (it was loaded in the middle of the reply): a delta that starts at 10 makes it read the chat again.
  engine.data.set("c1", streamingChat("c1", "Hello, wor"));
  engine.hold("c1");
  store.applyEvent(delta("c1", 10, "ld"));
  assert.equal(engine.calls.getChat.filter((id) => id === "c1").length, 2);
  // The reply ends before that read is answered.
  const finished = full("c1", [message("c1-user", "go"), message("c1-reply", "Hello, world")], {
    status: "idle",
  });
  store.applyEvent({ chatId: "c1", type: "completed", chat: finished });
  engine.release("c1");
  await tick();
  const reply = store.getChat("c1").messages.find((m) => m.id === "c1-reply");
  assert.deepEqual([reply.status, reply.content], ["complete", "Hello, world"]);
  assert.equal(store.getChat("c1").status, "idle");
  // The deltas that were held while it was read are not appended to the finished reply.
  await tick();
  assert.equal(textOf(store, "c1"), "Hello, world");
  // A read that nothing overtook still brings the missing text, and does not read again for the deltas that follow it.
  engine.data.set("c2", streamingChat("c2", "Hello"));
  await store.loadChat("c2");
  engine.data.set("c2", streamingChat("c2", "Hello, wor"));
  store.applyEvent(delta("c2", 10, "ld"));
  await tick();
  await tick();
  assert.equal(textOf(store, "c2"), "Hello, world");
});

test("a copy that a call returned while the chat was being read again does not make that read be thrown away", async () => {
  const engine = fakeEngine(ids(3), { chats: { c1: streamingChat("c1", "Hello") } });
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("c1");
  // A delta that starts at 10 makes the chat be read again; the copy the engine will answer with has the text up to 10.
  engine.data.set("c1", streamingChat("c1", "Hello, wor"));
  engine.hold("c1");
  store.applyEvent(delta("c1", 10, "ld"));
  // Meanwhile a call answers with the chat (a file was removed from the draft): it was read before the delta, and it is no newer
  // than the read in flight, so the read is not thrown away for it.
  store.applyChat(streamingChat("c1", "Hello"));
  engine.release("c1");
  await tick();
  assert.equal(textOf(store, "c1"), "Hello, world");
});

/* ---------- The model and effort a chat uses ---------- */

test("the model and the effort chosen for a chat show at once, and go back to what is stored when the engine refuses", async () => {
  const engine = fakeEngine(ids(3));
  const saved = [];
  let refuse = false;
  engine.api.setPreferredRoute = async (id, route) => {
    saved.push(`route:${id}:${route}`);
    if (refuse) throw new Error("no such model");
  };
  engine.api.setPreferredEffort = async (id, effort) => {
    saved.push(`effort:${id}:${effort}`);
    if (refuse) throw new Error("no such effort");
  };
  const store = createChatStore(engine.api);
  await store.boot();
  await store.loadChat("c0");
  const pending = store.setPreferredRoute("c0", "gpt-6");
  // Shown before the engine has answered, in the summary and in the copy.
  assert.equal(store.getSummary("c0").preferredRoute, "gpt-6");
  assert.equal(store.getChat("c0").preferredRoute, "gpt-6");
  await pending;
  await store.setPreferredEffort("c0", "high");
  assert.equal(store.getChat("c0").preferredEffort, "high");
  // Refused: the engine still has what it had, and the error is the caller's to show.
  refuse = true;
  await assert.rejects(store.setPreferredRoute("c0", "other"), /no such model/);
  assert.equal(store.getSummary("c0").preferredRoute, "automatic");
  assert.equal(store.getChat("c0").preferredRoute, "automatic");
  await assert.rejects(store.setPreferredEffort("c0", "low"), /no such effort/);
  assert.equal(store.getChat("c0").preferredEffort, null);
  assert.deepEqual(saved, ["route:c0:gpt-6", "effort:c0:high", "route:c0:other", "effort:c0:low"]);
});

test("a read that failed is kept until the chat is asked for again, is told to its readers, and goes with the chat", async () => {
  const engine = fakeEngine(ids(6));
  const store = createChatStore(engine.api);
  await store.boot();
  const failing = (id) => {
    engine.api.getChat = async () => Promise.reject(new Error(`cannot read ${id}`));
  };
  const watch = listen(store);
  let told = 0;
  store.subscribeLoadFailure("c2", () => told++);
  watch.chat("c2");
  failing("c2");
  await assert.rejects(store.loadChat("c2"), /cannot read c2/);
  assert.match(String(store.getLoadFailure("c2")), /cannot read c2/);
  assert.equal(told, 1);
  // The copy has not changed, so the readers of the transcript are not drawn again.
  assert.equal(watch.counts["chat:c2"], 0);
  assert.equal(store.getLoadFailure("c1"), undefined);
  // Asking again clears it at once, and a read that succeeds leaves none.
  engine.api.getChat = async (id) => structuredClone(engine.data.get(id));
  const again = store.loadChat("c2");
  assert.equal(store.getLoadFailure("c2"), undefined);
  assert.equal(told, 2);
  await again;
  assert.equal(store.getLoadFailure("c2"), undefined);
  assert.ok(store.isLoaded("c2"));
  // A copy that an event brings (the chat is on screen) answers a failed read too.
  failing("c1");
  store.setPinned(["c1"]);
  await assert.rejects(store.loadChat("c1"), /cannot read c1/);
  assert.match(String(store.getLoadFailure("c1")), /cannot read c1/);
  store.applyEvent({ chatId: "c1", type: "completed", chat: full("c1", [message("c1-m", "hi")]) });
  assert.equal(store.getLoadFailure("c1"), undefined);
  assert.ok(store.isLoaded("c1"));
  // A read that fails after an event brought the chat's copy leaves the chat as it is: it has its transcript.
  let rejectRead;
  engine.api.getChat = (id) =>
    new Promise((_, reject) => {
      rejectRead = () => reject(new Error(`cannot read ${id}`));
    });
  const overtaken = store.loadChat("c4");
  store.applyEvent({ chatId: "c4", type: "completed", chat: full("c4", [message("c4-m", "hi")]) });
  rejectRead();
  await assert.rejects(overtaken, /cannot read c4/);
  assert.equal(store.getLoadFailure("c4"), undefined);
  assert.ok(store.isLoaded("c4"));
  // One that fails and is deleted leaves nothing behind.
  failing("c3");
  await assert.rejects(store.loadChat("c3"), /cannot read c3/);
  store.applyEvent({ chatId: "c3", type: "deleted" });
  assert.equal(store.getLoadFailure("c3"), undefined);
});

/* ---------- The order of use ---------- */

test("an event for a chat in the background does not make it the most recently used; a read or the chat on screen does", async () => {
  const engine = fakeEngine(ids(8));
  const store = createChatStore(engine.api, { maxLoaded: 3 });
  const active = await store.boot();
  store.setPinned([active]);
  await store.loadChat("c1");
  await store.loadChat("c2");
  assert.deepEqual(store.loadedIds(), ["c0", "c1", "c2"]);
  // A reply ends in c1, in the background: it stays where it was, the oldest of the chats that can go.
  store.applyEvent({
    chatId: "c1",
    type: "completed",
    chat: full("c1", [message("c1-m", "done")]),
  });
  store.patchChat("c1", { preferredRoute: "other" });
  assert.deepEqual(store.loadedIds(), ["c0", "c1", "c2"]);
  await store.loadChat("c3");
  assert.equal(store.isLoaded("c1"), false);
  assert.equal(store.isLoaded("c2"), true);
  // Reading a chat that is there is a use.
  await store.loadChat("c2");
  await store.loadChat("c4");
  assert.equal(store.isLoaded("c3"), false);
  assert.equal(store.isLoaded("c2"), true);
  // The chat on screen is used by every event: when it is let go it is as recent as its last one.
  store.setPinned(["c2"]);
  store.applyEvent({
    chatId: "c2",
    type: "completed",
    chat: full("c2", [message("c2-m", "more")]),
  });
  assert.equal(store.loadedIds().at(-1), "c2");
});

/* ---------- Thumbnails ---------- */

function thumbs(max = 3) {
  const made = [];
  const revoked = [];
  const store = createThumbStore(
    {
      fetchThumb: async () => ({ mimeType: "image/png", bytes: new Uint8Array([1]) }),
      createUrl: (_bytes, type) => {
        const url = `blob:${type}:${made.length}`;
        made.push(url);
        return url;
      },
      revokeUrl: (url) => revoked.push(url),
    },
    { max },
  );
  const image = (id) => ({ id, mimeType: "image/png" });
  return { store, made, revoked, image };
}

test("a thumbnail URL is revoked only when it is dropped for the cap or its chat is deleted, never for the chat on screen", async () => {
  const { store, made, revoked, image } = thumbs(3);
  store.setPinned(["a"]);
  store.want("a", [image("1"), image("2")]);
  await tick();
  assert.deepEqual(Object.keys(store.getChatUrls("a")).sort(), ["1", "2"]);
  assert.equal(revoked.length, 0);
  // Leaving the chat revokes nothing: it is kept for coming back.
  store.setPinned(["b"]);
  store.want("b", [image("1")]);
  await tick();
  assert.equal(revoked.length, 0);
  assert.equal(store.size(), 3);
  // The oldest of the chats that are not on screen goes when the cap is passed.
  store.want("b", [image("1"), image("2")]);
  await tick();
  assert.equal(store.size(), 3);
  assert.deepEqual(revoked, [made[0]]);
  assert.deepEqual(Object.keys(store.getChatUrls("a")), ["2"]);
  // A chat on screen keeps all of its URLs, even past the cap.
  store.want("b", [image("1"), image("2"), image("3"), image("4"), image("5")]);
  await tick();
  assert.equal(Object.keys(store.getChatUrls("b")).length, 5);
  assert.equal(revoked.includes(store.getChatUrls("b")["1"]), false);
  // Its snapshot is one object until a URL of it changes.
  const before = store.getChatUrls("b");
  assert.equal(store.getChatUrls("b"), before);
  assert.equal(store.getChatUrls("nobody"), store.getChatUrls("nobody-else"));
  // Delete revokes the chat's own.
  const own = Object.values(store.getChatUrls("b"));
  store.forgetChat("b");
  assert.ok(own.every((url) => revoked.includes(url)));
  assert.deepEqual(Object.keys(store.getChatUrls("b")), []);
});

test("a thumbnail that arrives after its chat was forgotten makes no URL, and one asked for again after the chat came back loads", async () => {
  const made = [];
  const revoked = [];
  const answers = [];
  const store = createThumbStore({
    fetchThumb: () =>
      new Promise((resolve) =>
        answers.push(() => resolve({ mimeType: "image/png", bytes: new Uint8Array([1]) })),
      ),
    createUrl: () => {
      const url = `blob:${made.length}`;
      made.push(url);
      return url;
    },
    revokeUrl: (url) => revoked.push(url),
  });
  const image = { id: "1", mimeType: "image/png" };
  store.setPinned(["a"]);
  store.want("a", [image]);
  assert.equal(answers.length, 1);
  // The chat is deleted while the picture is on its way, and the picture arrives.
  store.forgetChat("a");
  answers[0]();
  await tick();
  assert.equal(made.length, 0, "no URL for a chat that is gone");
  assert.equal(store.size(), 0);
  assert.deepEqual(Object.keys(store.getChatUrls("a")), []);
  // Undo brings the chat back under the same id, and it asks again: the answer that was ignored does not stand in for it.
  store.want("a", [image]);
  assert.equal(answers.length, 2);
  answers[1]();
  await tick();
  assert.deepEqual(Object.keys(store.getChatUrls("a")), ["1"]);
  assert.equal(made.length, revoked.length + 1);
  // Forgotten again: what is shown is revoked, as before.
  store.forgetChat("a");
  assert.deepEqual(revoked, made);
});

test("thumbnails of other chats tell only their own chat's subscribers", async () => {
  const { store, image } = thumbs(10);
  let a = 0;
  let b = 0;
  store.subscribe("a", () => a++);
  store.subscribe("b", () => b++);
  store.want("b", [image("1")]);
  await tick();
  assert.deepEqual([a, b], [0, 1]);
});

/* ---------- Agents ---------- */

test("an agents event tells the readers of that chat only, and a deleted chat's list goes", () => {
  const store = createAgentStore();
  const counts = { a: 0, b: 0 };
  store.subscribe("a", () => counts.a++);
  store.subscribe("b", () => counts.b++);
  store.set("a", [{ id: "x" }]);
  store.set("a", [{ id: "x" }, { id: "y" }]);
  assert.deepEqual(counts, { a: 2, b: 0 });
  assert.equal(store.get("a").length, 2);
  assert.equal(store.get("b"), store.get("c"));
  store.forget("a");
  assert.equal(store.get("a").length, 0);
  assert.equal(counts.a, 3);
  // No agents again (what the engine says each time a chat is opened) is no change; a list with agents always is, as a working agent's
  // card counts its time from the render.
  store.set("b", []);
  assert.equal(counts.b, 0);
  store.set("b", [{ id: "x", status: "working" }]);
  store.set("b", [{ id: "x", status: "working" }]);
  assert.equal(counts.b, 2);
  store.set("b", []);
  assert.equal(counts.b, 3);
  store.set("b", []);
  assert.equal(counts.b, 3);
});

/* ---------- The hooks, in a DOM, as React mounts them in development ---------- */

test("the hooks read the stores without looping, in StrictMode, and nothing is revoked when a mount is undone and done again", async () => {
  const revoked = [];
  const realRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => void revoked.push(url);
  dom.win.jai = {
    listChatSummaries: async () => ["c0", "c1"].map((id) => summary(id)),
    getChat: async (id) => full(id, [message(`${id}-m`, `text of ${id}`)]),
    createChat: async () => full("fresh"),
    previewAttachment: async () => ({ mimeType: "image/png", bytes: new Uint8Array([1, 2, 3]) }),
  };
  try {
    let renders = 0;
    const Probe = ({ chatId }) => {
      renders++;
      const rows = useChatSummaries();
      const chat = useLoadedChat(chatId);
      const urls = useChatThumbs(chatId);
      const agents = useChatAgents(chatId);
      React.useLayoutEffect(() => {
        thumbStore.setPinned([chatId]);
      }, [chatId]);
      React.useEffect(() => {
        thumbStore.want(chatId, [
          { id: "a1", mimeType: "image/png" },
          { id: "a2", mimeType: "image/png" },
        ]);
      }, [chatId]);
      return h(
        "p",
        { id: "probe" },
        `${rows.length} chats; ${chat ? chat.messages[0].content : "not read"}; ${Object.keys(urls).sort()}; ${agents.length} agents`,
      );
    };
    const mounted = await dom.mount(h(React.StrictMode, null, h(Probe, { chatId: "c0" })));
    const text = () => mounted.container.querySelector("#probe").textContent;
    await dom.settle(20);
    // The thumbnails of a chat are asked for whether or not its transcript has been read: the app asks once it has.
    assert.equal(text(), "0 chats; not read; a1,a2; 0 agents");
    await dom.run(async () => {
      await chatStore.boot();
    });
    await dom.settle(20);
    assert.equal(text(), "2 chats; text of c0; a1,a2; 0 agents");
    const rendersAfterBoot = renders;
    // A delta of another chat and an agents event of another chat render nothing.
    await dom.run(async () => {
      agentStore.set("c1", [{ id: "x" }]);
      chatStore.applyEvent({
        chatId: "c1",
        type: "delta",
        messageId: "c1-m",
        offset: 0,
        delta: "x",
      });
    });
    assert.equal(renders, rendersAfterBoot);
    await dom.run(async () => agentStore.set("c0", [{ id: "x" }]));
    assert.equal(text(), "2 chats; text of c0; a1,a2; 1 agents");
    // The mount is undone: nothing is revoked, and what was read is still there for the next mount.
    await mounted.unmount();
    assert.deepEqual(revoked, []);
    const again = await dom.mount(h(React.StrictMode, null, h(Probe, { chatId: "c0" })));
    assert.equal(
      again.container.querySelector("#probe").textContent,
      "2 chats; text of c0; a1,a2; 1 agents",
    );
    assert.deepEqual(revoked, []);
    await again.unmount();
  } finally {
    URL.revokeObjectURL = realRevoke;
    thumbStore.dispose();
    dom.close();
  }
});

test("a prior boot cannot replace the later boot's chat", async () => {
  const pending = [];
  const api = {
    listChatSummaries: async () => [summary("a")],
    getChat: () => {
      const result = Promise.withResolvers();
      pending.push(result);
      return result.promise;
    },
  };
  const store = createChatStore(api);
  await store.boot();
  await store.boot();
  pending[0].resolve(full("a", [message("old", "old")]));
  await tick();
  pending[1].resolve(full("a", [message("new", "new")]));
  await tick();
  assert.equal(store.getChat("a").messages[0].content, "new");
});

test("an older boot cannot restore its list after a newer boot", async () => {
  const pending = [];
  const api = {
    listChatSummaries: () => {
      const result = Promise.withResolvers();
      pending.push(result);
      return result.promise;
    },
    getChat: async (id) => full(id),
  };
  const store = createChatStore(api);
  const oldBoot = store.boot();
  const newBoot = store.boot();
  pending[1].resolve([summary("new")]);
  await newBoot;
  pending[0].resolve([summary("old")]);
  assert.equal(await oldBoot, "new");
  assert.deepEqual(
    store.getSummaries().map((row) => row.id),
    ["new"],
  );
});

test("an older failed read cannot report a failure in the later boot", async () => {
  const pending = [];
  const store = createChatStore({
    listChatSummaries: async () => [summary("a")],
    getChat: () => {
      const result = Promise.withResolvers();
      pending.push(result);
      return result.promise;
    },
  });
  await store.boot();
  await store.boot();
  pending[0].reject(new Error("old failure"));
  await tick();
  pending[1].resolve(full("a", [message("new", "new")]));
  await tick();
  assert.equal(store.getChat("a").messages[0].content, "new");
});

test("overlapping empty boots share one new chat", async () => {
  const creation = Promise.withResolvers();
  let calls = 0;
  const store = createChatStore({
    listChatSummaries: async () => [],
    createChat: () => {
      calls++;
      return creation.promise;
    },
    getChat: async (id) => full(id),
  });
  const first = store.boot();
  await tick();
  const second = store.boot();
  await tick();
  creation.resolve(full("created"));
  assert.equal(await first, "created");
  assert.equal(await second, "created");
  assert.equal(calls, 1);
});

test("a connection snapshot supersedes stale chat reads and starts delta offsets from the authoritative text", async () => {
  const { api, hold, release } = fakeEngine(["a", "b"]);
  const store = createChatStore(api);
  await store.boot();
  await tick();
  hold("b");
  const stale = store.loadChat("b");
  store.reconcileSnapshot({
    summaries: [summary("a"), summary("b")],
    chats: [full("a", [message("m", "new", "streaming")]), full("b", [message("b-m", "newer")])],
    layout: { folders: [], items: {} },
    previews: [],
    pendingDeleteIds: [],
  });
  release("b");
  await stale;
  assert.equal(store.getChat("b").messages[0].content, "newer");
  store.applyEvent({ type: "delta", chatId: "a", messageId: "m", offset: 2, delta: "w text" });
  assert.equal(store.getChat("a").messages[0].content, "new text");
  store.reconcileSnapshot({
    summaries: [summary("a")],
    chats: [full("a")],
    layout: { folders: [], items: {} },
    previews: [],
    pendingDeleteIds: ["b"],
  });
  assert.equal(store.getChat("b"), undefined);
  assert.equal(store.isPendingDelete("b"), true);
});

test("recovery keeps the unacknowledged composer input, then accepts a newer authoritative draft after acknowledgement", async () => {
  const { api } = fakeEngine(["a"]);
  const store = createChatStore(api);
  await store.boot();
  await tick();
  const snapshot = (draft) => ({
    summaries: [summary("a", { draft })],
    chats: [full("a", [], { draft })],
    layout: { folders: [], items: {} },
    previews: [],
    pendingDeleteIds: [],
  });
  store.editDraft("a", "typed locally");
  store.reconcileSnapshot(snapshot("older persisted text"));
  assert.equal(store.getDraft("a"), "typed locally");
  store.draftSaved("a", "typed locally");
  store.reconcileSnapshot(snapshot("later persisted text"));
  assert.equal(store.getDraft("a"), "later persisted text");
});
