// The phone host's chats on the phone's aliases: a scripted turn, the order of what the screens are told, stopping, a restart, the question
// card, and the text the model is sent (docs/mobile-step-3-plan.md, P3b, tests 1 to 4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatStore } from "@jai/chat-state/store";
import { fsCalls, makeHost, memorySecrets, route, scripted, until } from "./helpers.mjs";

/** A store over the bridge, told of the host's changes as the Mac's window is. */
function windowOver(host) {
  const { bridge } = host;
  const store = createChatStore({
    listChatSummaries: () => bridge.listChatSummaries(),
    getChat: (id) => bridge.getChat(id),
    createChat: () => bridge.createChat(),
    setPreferredRoute: (id, value) => bridge.setPreferredRoute(id, value),
    setPreferredEffort: (id, value) => bridge.setPreferredEffort(id, value),
  });
  const events = [];
  host.onChange((change) => {
    if (change.kind !== "chat") return;
    events.push(change.event);
    store.applyEvent(change.event);
  });
  return { store, events };
}

const streaming = (pieces) =>
  scripted(async (request) => {
    for (const piece of pieces) {
      request.onDelta?.(piece);
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
    return pieces.join("");
  });

test("a scripted turn tells the screens in the order the store expects, and ends in the store with the whole reply", async () => {
  const provider = streaming(["The ferry ", "leaves ", "at ten."]);
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const { store, events } = windowOver(host);
  await store.boot();
  const chat = await bridge.createChat();
  store.addChat(chat);
  await bridge.send(chat.id, "When does the ferry leave?", route.id);
  await host.engine.whenIdle();
  await until(() =>
    store.getChat(chat.id)?.messages.some((m) => m.role === "assistant" && m.status === "complete"),
  );

  const reply = store.getChat(chat.id).messages.findLast((m) => m.role === "assistant");
  assert.equal(reply.content, "The ferry leaves at ten.");
  assert.equal(reply.status, "complete");
  // A delta never reaches the screens before the chat's copy that holds the message it adds to.
  const copied = new Set();
  let deltas = 0;
  for (const event of events) {
    for (const message of event.chat?.messages ?? []) copied.add(message.id);
    if (event.type === "delta") {
      deltas++;
      assert.ok(copied.has(event.messageId), `a delta for ${event.messageId} came before its chat`);
    }
  }
  assert.ok(deltas >= 1, "the reply streamed");
  // Coalescing joined pieces without losing or reordering text.
  assert.equal(
    events
      .filter((e) => e.type === "delta")
      .map((e) => e.delta)
      .join(""),
    "The ferry leaves at ten.",
  );
  await host.close();
});

test("stopping a running turn ends it, and the chat can be used again", async () => {
  let started;
  const running = new Promise((resolve) => (started = resolve));
  const provider = scripted(async (request, n) => {
    if (n > 0) return "second";
    started();
    await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
    throw new DOMException("stopped", "AbortError");
  });
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  // `send` answers when the turn is over, so a turn that is to be stopped is not awaited.
  const sent = bridge.send(chat.id, "go", route.id);
  await running;
  const streaming = (await bridge.getChat(chat.id)).messages.findLast(
    (m) => m.role === "assistant",
  );
  assert.equal(await bridge.stopReply(chat.id, streaming.id), true);
  // The turn's own promise ends with the stop, as the Mac's `jai:send` does.
  await assert.rejects(sent, /Stopped/);
  await host.engine.whenIdle();
  const after = await bridge.getChat(chat.id);
  assert.notEqual(after.status, "working");
  assert.ok(!after.messages.some((m) => m.status === "streaming"));
  await bridge.send(chat.id, "again", route.id);
  await host.engine.whenIdle();
  const last = (await bridge.getChat(chat.id)).messages.findLast((m) => m.role === "assistant");
  assert.equal(last.content, "second");
  await host.close();
});

test("the queue: a message sent while a turn runs waits, and is edited, held and removed", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const provider = scripted(async (request, n) => (n === 0 ? (await gate, "first") : "next"));
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  const first = bridge.send(chat.id, "one", route.id);
  await until(() => provider.seen.length === 1);
  await bridge.send(chat.id, "two", route.id);
  const waiting = (await bridge.getChat(chat.id)).queuedMessages;
  assert.equal(waiting.length, 1);
  await bridge.editQueued(chat.id, waiting[0].id, "two, edited");
  assert.equal((await bridge.getChat(chat.id)).queuedMessages[0].content, "two, edited");
  await bridge.removeQueued(chat.id, waiting[0].id);
  assert.equal((await bridge.getChat(chat.id)).queuedMessages.length, 0);
  await bridge.restoreQueued(chat.id, waiting[0].id);
  assert.equal((await bridge.getChat(chat.id)).queuedMessages.length, 1);
  await bridge.holdQueued(chat.id, waiting[0].id, true);
  await bridge.holdQueued(chat.id, waiting[0].id, false);
  await bridge.resumeQueue(chat.id);
  release();
  await first;
  await host.engine.whenIdle();
  await until(async () =>
    (await bridge.getChat(chat.id)).messages.some((m) => m.content === "next"),
  );
  await host.close();
});

test("a restart reloads the chats, their messages and the draft, and a chat keeps its route", async () => {
  const secrets = memorySecrets();
  const dbPath = "/restart.sqlite";
  const provider = scripted(async () => "hello phone");
  const first = await makeHost({ secrets, dbPath, extraProviders: [provider.entry] });
  const chat = await first.bridge.createChat();
  await first.bridge.send(chat.id, "hi", route.id);
  await first.host.engine.whenIdle();
  await first.bridge.saveDraft(chat.id, "half a thought");
  await first.bridge.setPreferredRoute(chat.id, route.id);
  await first.host.close();

  const second = await makeHost({ secrets, dbPath, extraProviders: [provider.entry] });
  const summaries = await second.bridge.listChatSummaries();
  assert.deepEqual(
    summaries.map((s) => s.id),
    [chat.id],
  );
  const again = await second.bridge.getChat(chat.id);
  assert.ok(again.messages.some((m) => m.role === "assistant" && m.content === "hello phone"));
  assert.equal(again.draft, "half a thought");
  assert.equal(again.preferredRoute, route.id);
  await second.host.close();
});

test("the question card: ask_user opens it, answering continues the turn with the option as the user's words", async () => {
  const provider = scripted(async (request, n) => {
    if (n === 0) {
      await request.tools.call({
        id: "q1",
        name: "ask_user",
        arguments: {
          question: "Which ferry?",
          options: ["The 10:00", "The 12:00"],
          recommended: 1,
        },
      });
      return "Asking.";
    }
    return `Booked: ${request.messages.findLast((m) => m.role === "user").content}`;
  });
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "book a ferry", route.id);
  await host.engine.whenIdle();
  const asked = await bridge.getChat(chat.id);
  assert.equal(asked.decision?.question, "Which ferry?");
  await bridge.answerDecision(asked.decision.id, 1);
  await host.engine.whenIdle();
  await until(async () =>
    (await bridge.getChat(chat.id)).messages.some((m) => m.content.startsWith("Booked")),
  );
  const done = await bridge.getChat(chat.id);
  assert.match(done.messages.findLast((m) => m.role === "assistant").content, /The 12:00/);
  await assert.rejects(bridge.answerDecision(asked.decision.id, 0), /already answered/);
  await host.close();
});

test("what the model is sent: the phone's facts, no tool that sends, no shell and no folder, the phone's tools; and the file system is asked for nothing new", async () => {
  const provider = scripted(async () => "ok");
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "hello", route.id);
  await host.engine.whenIdle();
  const request = provider.seen[0];
  const system = request.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  assert.match(system, /iOS 27\.2/);
  assert.match(system, /English, United States/);
  assert.doesNotMatch(system, /macOS|Operating system: Mac/i);
  assert.doesNotMatch(system, /\bShell\b|\bzsh\b|\bbash\b/);
  const names = request.tools.definitions.map((d) => d.name);
  assert.ok(
    names.includes("calendar_read") && names.includes("web_search") && names.includes("ask_user"),
  );
  for (const name of ["bash", "read_file", "edit_file", "browser", "skill_read", "view_image"])
    assert.ok(!names.includes(name), name);
  // Nothing a phone offers sends: no tool is named for sending, and none takes attendees (a draft has addresses, and is never sent: the Planner tests below watch the requests).
  for (const definition of request.tools.definitions) {
    assert.doesNotMatch(definition.name, /send|reply|forward|invite/i, definition.name);
    assert.doesNotMatch(
      JSON.stringify(definition.inputSchema ?? {}),
      /attendee|invite/i,
      definition.name,
    );
  }
  // What the file system is asked for while modules load (paths they build as they load, answered "nothing there", as P2 found) depends
  // on what ran before in this process; what a host asks for each time it starts and takes a turn does not. A second host does the same
  // work and asks for nothing: a new read in the host or the engine's start or a turn shows here, whatever order the tests run in.
  await host.close();
  const settled = new Map(fsCalls);
  const again = await makeHost({ extraProviders: [provider.entry] });
  const second = await again.bridge.createChat();
  await again.bridge.send(second.id, "hello again", route.id);
  await again.host.engine.whenIdle();
  const asked = Object.fromEntries([...fsCalls].filter(([k, v]) => v !== (settled.get(k) ?? 0)));
  assert.deepEqual(asked, {});
  await again.host.close();
});
