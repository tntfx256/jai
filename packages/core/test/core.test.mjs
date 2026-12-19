import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { connect } from "@tntfx/jai-core-client";
import { stdioTransport } from "@tntfx/jai-core-client/node";
import { fixtureRuntime } from "../src/fixture.ts";

const profile = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jai-core-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const launch = (dir) =>
  stdioTransport(
    spawn(process.execPath, [
      new URL("../src/fixture-cli.ts", import.meta.url).pathname,
      "--profile",
      dir,
    ]),
  );
test("shared Core engine persists a streamed turn and enforces profile ownership", async (t) => {
  const dir = await profile(t);
  const runtime = fixtureRuntime(dir);
  assert.throws(() => fixtureRuntime(dir), { code: "PROFILE_IN_USE" });
  const chat = await runtime.call("createChat", []);
  const events = [];
  runtime.onChange((event) => events.push(event));
  const result = await runtime.call("send", [chat.id, "Hello"]);
  assert.match(result.messages.at(-1).content, /JAI Core/);
  assert.ok(events.some((event) => event.type === "delta"));
  await runtime.close();
  const reopened = fixtureRuntime(dir);
  assert.equal(
    (await reopened.call("getChat", [chat.id])).messages.at(-1).content,
    "Hello from JAI Core.",
  );
  await reopened.close();
});
test("a real private stdio child streams, persists and cleans up", async (t) => {
  const dir = await profile(t);
  const pipe = launch(dir);
  try {
    const client = await connect(pipe);
    const chat = await client.createChat();
    const events = [];
    client.onChange((event) => events.push(event));
    await client.createFolder("Example");
    assert.ok(
      events.some(
        (event) =>
          event.chatId === null &&
          event.type === "folders" &&
          event.layout?.folders.some((folder) => folder.name === "Example"),
      ),
    );
    await client.send(chat.id, "Hello");
    assert.equal(
      events
        .filter((event) => event.type === "delta")
        .map((event) => event.delta)
        .join(""),
      "Hello from JAI Core.",
    );
    assert.equal((await client.getChat(chat.id)).messages.at(-1).content, "Hello from JAI Core.");
    await assert.rejects(
      client.send(chat.id, "x", undefined, {
        refs: [{ id: "x", kind: "file", path: "/etc/passwd" }],
      }),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
    const attached = await client.addTextAttachment(chat.id, "notes.txt", "Synthetic attachment");
    const withAttachment = await client.send(chat.id, "Read the note", undefined, {
      attachmentIds: [attached.id],
    });
    assert.ok(
      withAttachment.messages.some((message) =>
        message.attachments?.some((item) => item.id === attached.id),
      ),
    );
    await client.close();
  } finally {
    await pipe.close();
  }
  const reopen = launch(dir);
  try {
    const client = await connect(reopen);
    assert.equal((await client.listChatSummaries()).length, 1);
    await client.close();
  } finally {
    await reopen.close();
  }
});

test("a large transcript pages through the real pipe without truncation", async (t) => {
  const dir = await profile(t);
  const runtime = fixtureRuntime(dir);
  const chat = await runtime.call("createChat", []);
  await runtime.call("send", [chat.id, "Hello"]);
  await runtime.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "core.sqlite"));
  const content = "a".repeat(9 * 1024 * 1024) + "🌿";
  db.prepare("UPDATE messages SET content=? WHERE chat_id=? AND role='assistant'").run(
    content,
    chat.id,
  );
  db.close();
  const pipe = launch(dir);
  try {
    const client = await connect(pipe);
    const result = await client.getChat(chat.id);
    assert.equal(result.messages.at(-1).content, content);
    const renamed = await client.renameChat(chat.id, "Long transcript");
    assert.equal(renamed.title, "Long transcript");
    assert.equal(renamed.messages.at(-1).content, content);
    assert.equal((await client.getChat(chat.id)).title, "Long transcript");
    await client.close();
  } finally {
    await pipe.close();
  }
});

test("the fixture opens a decision and stops a long-running exact reply", async (t) => {
  const pipe = launch(await profile(t));
  try {
    const client = await connect(pipe);
    const chat = await client.createChat();
    await client.send(chat.id, "Ask me a question", "fake:model");
    const asked = await client.getChat(chat.id);
    assert.equal(asked.decision?.question, "Continue the fixture?");
    await client.answerDecision(asked.decision.id, 1);
    const second = await client.createChat();
    let observed;
    const started = new Promise((resolve) => {
      observed = resolve;
    });
    const off = client.onChange((event) => {
      if (event.chatId === second.id && event.type === "delta") observed(event.messageId);
    });
    const sending = client.send(second.id, "Slow reply", "fake:model");
    const replyId = await started;
    assert.equal(await client.stopReply(second.id, replyId), true);
    await sending.catch(() => {});
    off();
    const stopped = await client.getChat(second.id);
    assert.notEqual(stopped.messages.at(-1).status, "streaming");
    await client.close();
  } finally {
    await pipe.close();
  }
});

test("closing waits for admitted protected-store writes before allowing another profile owner", async (t) => {
  const { createTransport } = await import("@jai/providers");
  const { openRuntime } = await import("../src/runtime.ts");
  const dir = await profile(t);
  let begun, release;
  const started = new Promise((resolve) => {
    begun = resolve;
  });
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const store = {
    get: async () => null,
    set: async () => {
      begun();
      await hold;
    },
    delete: async () => {},
  };
  const runtime = openRuntime({ profile: dir, keyStore: store }, createTransport());
  const saving = runtime.call("saveProviderKey", ["openrouter", "synthetic-key"]);
  await started;
  const closing = runtime.close();
  await assert.rejects(runtime.call("createChat", []), { code: "BUSY" });
  assert.throws(() => fixtureRuntime(dir), { code: "PROFILE_IN_USE" });
  release();
  await saving;
  await closing;
  const second = fixtureRuntime(dir);
  await second.close();
});

test("a saved console logger does not corrupt sidecar stdout", async (t) => {
  const dir = await profile(t);
  const runtime = fixtureRuntime(dir);
  await runtime.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "core.sqlite"));
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").run(
    "logger",
    JSON.stringify("console@1"),
  );
  db.close();
  const pipe = launch(dir);
  try {
    const client = await connect(pipe);
    const chat = await client.createChat();
    await client.send(chat.id, "Hello");
    assert.equal((await client.getChat(chat.id)).messages.at(-1).content, "Hello from JAI Core.");
    await client.close();
  } finally {
    await pipe.close();
  }
});

test("profile preflight rejects linked lock/database sidecars and official profiles before mutation", async (t) => {
  const { symlink, mkdir, writeFile, access } = await import("node:fs/promises");
  const outside = await profile(t);
  for (const name of [
    "core.sqlite",
    "core-lock.sqlite",
    "core.sqlite-wal",
    "core.sqlite-shm",
    "core-lock.sqlite-journal",
  ]) {
    const dir = await profile(t);
    const target = join(outside, name);
    await symlink(target, join(dir, name));
    assert.throws(() => fixtureRuntime(dir), { code: "PERMISSION_DENIED" });
    await assert.rejects(access(target));
  }
  const official = await profile(t);
  await mkdir(join(official, "data"));
  await writeFile(join(official, "data", "jai.sqlite"), "fixture");
  assert.throws(() => fixtureRuntime(official), { code: "PERMISSION_DENIED" });
  await assert.rejects(access(join(official, "core.sqlite")));
});

test("large draft survives paged reads and reconnect", async (t) => {
  const dir = await profile(t);
  const draft = "a".repeat(1_100_000) + "🌿";
  let pipe = launch(dir);
  try {
    let client = await connect(pipe);
    const chat = await client.createChat();
    await client.saveDraft(chat.id, draft);
    assert.equal((await client.getChat(chat.id)).draft, draft);
    await client.close();
    await pipe.close();
    pipe = launch(dir);
    client = await connect(pipe);
    assert.equal((await client.getChat(chat.id)).draft, draft);
    await client.close();
  } finally {
    await pipe.close();
  }
});

test("oversized request is rejected locally before dispatch", async (t) => {
  const pipe = launch(await profile(t));
  try {
    const client = await connect(pipe);
    const chat = await client.createChat();
    await assert.rejects(client.saveDraft(chat.id, "x".repeat(8_500_000)), {
      code: "PAYLOAD_TOO_LARGE",
    });
    assert.equal((await client.getChat(chat.id)).draft ?? "", "");
    await client.close();
  } finally {
    await pipe.close();
  }
});

test("large message metadata, summaries and folder invalidations reconstruct without loss", async (t) => {
  const dir = await profile(t);
  const runtime = fixtureRuntime(dir);
  const chat = await runtime.call("createChat", []);
  await runtime.call("send", [chat.id, "Hello"]);
  await runtime.call("createFolder", ["Seed"]);
  await runtime.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "core.sqlite"));
  const long = "x".repeat(1_100_000) + "🌿";
  db.prepare("UPDATE messages SET route_reason=? WHERE chat_id=? AND role='assistant'").run(
    long,
    chat.id,
  );
  db.prepare("UPDATE chats SET draft=? WHERE id=?").run(long, chat.id);
  db.prepare("UPDATE folders SET name=? WHERE name='Seed'").run(long);
  db.close();
  const pipe = launch(dir);
  try {
    const client = await connect(pipe);
    assert.equal((await client.getChat(chat.id)).messages.at(-1).routeReason, long);
    assert.equal((await client.listChatSummaries())[0].draft, long);
    assert.equal((await client.layout()).folders[0].name, long);
    const changed = new Promise((resolve) =>
      client.onChange((event) => {
        if (event.chatId === null && event.layout) resolve(event.layout);
      }),
    );
    const layout = await client.createFolder("New");
    assert.equal(layout.folders[0].name, long);
    assert.equal((await changed).folders[0].name, long);
    await client.close();
  } finally {
    await pipe.close();
  }
});

test(
  "a valid nine MiB transcript remains readable during streaming and reconnect",
  { timeout: 90000 },
  async (t) => {
    const dir = await profile(t);
    const runtime = fixtureRuntime(dir);
    const chat = await runtime.call("createChat", []);
    const seed = "Fixture seed " + "a".repeat(4_600_000) + "🌿";
    try {
      for (let i = 0; i < 2; i++) {
        const saved = await runtime.call("send", [chat.id, seed, "fake:model"]);
        assert.equal(saved.messages.at(-1).content, "Seed recorded.");
      }
    } finally {
      await runtime.close();
    }
    let pipe = launch(dir);
    try {
      let pageSeen;
      const observedPipe = {
        ...pipe,
        send(message) {
          pipe.send(message);
          if (message.method === "core.getChatPage" && pageSeen) {
            pageSeen();
            pageSeen = undefined;
          }
        },
      };
      let client = await connect(observedPipe);
      await client.saveDraft(chat.id, "draft before send");
      const transitions = [];
      let start;
      const started = new Promise((resolve) => {
        start = resolve;
      });
      const off = client.onChange((event) => {
        if (event.chatId === chat.id && event.invalidated) transitions.push(event);
        if (event.chatId === chat.id && event.type === "delta") start(event.messageId);
      });
      const sending = client.send(chat.id, "Slow reply", "fake:model");
      const replyId = await started;
      const paging = new Promise((resolve) => {
        pageSeen = resolve;
      });
      const reading = client.getChat(chat.id);
      await paging;
      await client.saveDraft(chat.id, "draft during paging");
      const snapshot = await reading;
      assert.equal(snapshot.messages.filter((m) => m.content === seed).length, 2);
      const queued = await client.send(chat.id, "queued next", "fake:model");
      assert.equal(queued.queued, true);
      const startTransition = transitions.find((event) => event.type === "started");
      const queuedTransition = transitions.find((event) => event.type === "queued");
      assert.ok(startTransition && queuedTransition);
      assert.ok(transitions.indexOf(startTransition) < transitions.indexOf(queuedTransition));
      assert.equal(startTransition.transition.draftCleared, true);
      assert.equal(startTransition.transition.chatStatus, "running");
      assert.equal(startTransition.transition.reply.id, replyId);
      assert.equal(queuedTransition.transition.draftCleared, true);
      assert.equal(queuedTransition.transition.queuedCount, 1);
      assert.equal(await client.stopReply(chat.id, replyId), true);
      await sending.catch(() => {});
      off();
      const stopped = await client.getChat(chat.id);
      assert.equal(stopped.draft, "");
      assert.notEqual(stopped.messages.find((m) => m.id === replyId).status, "streaming");
      await client.close();
      await pipe.close();
      pipe = launch(dir);
      client = await connect(pipe);
      const restored = await client.getChat(chat.id);
      assert.equal(restored.messages.filter((m) => m.content === seed).length, 2);
      assert.equal(restored.draft, "");
      assert.equal(restored.queuedMessages.length, 1);
      await client.removeQueued(chat.id, restored.queuedMessages[0].id);
      let began;
      const beginning = new Promise((resolve) => {
        began = resolve;
      });
      const finalTransitions = [];
      let quickPending = false;
      let quickCompletedBeforeResult = false;
      const stopListening = client.onChange((event) => {
        if (event.chatId === chat.id && event.invalidated) finalTransitions.push(event);
        if (event.chatId === chat.id && event.type === "completed" && quickPending)
          quickCompletedBeforeResult = true;
        if (event.chatId === chat.id && event.type === "delta") began();
      });
      const finishing = client.send(chat.id, "Slow reply", "fake:model");
      await beginning;
      const whileStreaming = await client.getChat(chat.id);
      assert.equal(whileStreaming.messages.filter((m) => m.content === seed).length, 2);
      const completed = await finishing;
      const completion = finalTransitions.find((event) => event.type === "completed");
      assert.ok(completion);
      assert.equal(completion.transition.reply.id, completed.messages.at(-1).id);
      assert.equal(completion.transition.reply.status, "complete");
      assert.equal(completed.messages.at(-1).content, "Working… ".repeat(100));
      assert.equal(
        (await client.getChat(chat.id)).messages.at(-1).content,
        "Working… ".repeat(100),
      );
      await client.saveDraft(chat.id, "draft for quick turn");
      const beforeQuick = finalTransitions.length;
      quickPending = true;
      const quick = await client.send(chat.id, "Fixture seed quick", "fake:model");
      quickPending = false;
      assert.equal(quickCompletedBeforeResult, true);
      const quickEvents = finalTransitions.slice(beforeQuick);
      const quickStart = quickEvents.findIndex((event) => event.type === "started");
      const quickDone = quickEvents.findIndex((event) => event.type === "completed");
      assert.ok(quickStart >= 0 && quickDone > quickStart);
      assert.equal(quickEvents[quickStart].transition.draftCleared, true);
      assert.equal(quickEvents[quickDone].transition.reply.id, quick.messages.at(-1).id);
      assert.equal(quickEvents[quickDone].transition.reply.status, "complete");
      assert.equal(quick.messages.at(-1).content, "Seed recorded.");
      const asked = await client.send(chat.id, "Ask me a question", "fake:model");
      assert.ok(asked.decision?.id);
      assert.ok(
        finalTransitions.some(
          (event) =>
            event.type === "decision" && event.transition?.decisionId === asked.decision.id,
        ),
      );
      await client.answerDecision(asked.decision.id, 1);
      assert.ok(
        finalTransitions.some(
          (event) => event.type === "decision" && event.transition?.decisionId === null,
        ),
      );
      stopListening();
      await client.close();
    } finally {
      await pipe.close();
    }
  },
);

test(
  "56 held sends leave control capacity for status, decisions and stop",
  { timeout: 90000 },
  async (t) => {
    const pipe = launch(await profile(t));
    try {
      const client = await connect(pipe);
      const decisionChat = await client.createChat();
      await client.send(decisionChat.id, "Ask me a question", "fake:model");
      const decision = (await client.getChat(decisionChat.id)).decision;
      assert.ok(decision);
      const chats = [];
      for (let i = 0; i < 57; i++) chats.push(await client.createChat());
      const replies = new Map();
      let complete;
      const started = new Promise((resolve) => {
        complete = resolve;
      });
      const off = client.onChange((event) => {
        if (event.type === "delta" && event.delta === "Waiting.") {
          replies.set(event.chatId, event.messageId);
          if (replies.size === 56) complete();
        }
      });
      const sends = chats
        .slice(0, 56)
        .map((chat) =>
          client.send(chat.id, "Hold fixture reply", "fake:model").catch((error) => error),
        );
      try {
        await started;
        await assert.rejects(client.send(chats[56].id, "Hold fixture reply", "fake:model"), {
          code: "BUSY",
        });
        assert.ok((await client.providerStatus()).length);
        assert.ok(await client.answerDecision(decision.id, 1));
        for (const [chatId, messageId] of replies)
          assert.equal(await client.stopReply(chatId, messageId), true);
        await Promise.all(sends);
      } finally {
        off();
      }
      await client.close();
    } finally {
      await pipe.close();
    }
  },
);

test(
  "loss before dispatch and after durable admission never replays mutations",
  { timeout: 30000 },
  async (t) => {
    const dir = await profile(t);
    const spawnPipe = () => {
      const child = spawn(process.execPath, [
        new URL("../src/fixture-cli.ts", import.meta.url).pathname,
        "--profile",
        dir,
      ]);
      return { child, pipe: stdioTransport(child) };
    };
    let { child, pipe } = spawnPipe();
    const before = {
      ...pipe,
      send(message) {
        if (message.method === "send") {
          child.kill("SIGKILL");
          throw new Error("lost before dispatch");
        }
        pipe.send(message);
      },
    };
    let client = await connect(before);
    const chat = await client.createChat();
    await assert.rejects(client.send(chat.id, "before admission", "fake:model"), {
      code: "OUTCOME_UNKNOWN",
    });
    await pipe.close();
    ({ child, pipe } = spawnPipe());
    client = await connect(pipe);
    assert.ok(
      !(await client.getChat(chat.id)).messages.some((m) => m.content === "before admission"),
    );
    let begun;
    const admitted = new Promise((resolve) => {
      begun = resolve;
    });
    client.onChange((event) => {
      if (event.chatId === chat.id && event.delta === "Waiting.") begun();
    });
    const result = client.send(chat.id, "Hold fixture reply", "fake:model");
    const rejected = assert.rejects(result, { code: "OUTCOME_UNKNOWN" });
    await admitted;
    child.kill("SIGKILL");
    await rejected;
    await pipe.close();
    ({ pipe } = spawnPipe());
    try {
      client = await connect(pipe);
      const state = await client.getChat(chat.id);
      assert.equal(state.messages.filter((m) => m.content === "Hold fixture reply").length, 1);
      assert.ok(!state.messages.some((m) => m.content === "before admission"));
      await client.close();
    } finally {
      await pipe.close();
    }
  },
);

test("newer profile refusal leaves directory and database untouched without a lock", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = await profile(t);
  const dbFile = join(dir, "core.sqlite");
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA user_version=999999");
  db.close();
  const names = await readdir(dir);
  const bytes = await readFile(dbFile);
  assert.throws(() => fixtureRuntime(dir), /newer JAI/);
  assert.deepEqual(await readdir(dir), names);
  assert.deepEqual(await readFile(dbFile), bytes);
});

test("invalid hello minor versions refuse before opening the profile", async (t) => {
  const { readdir } = await import("node:fs/promises");
  for (const version of [
    { major: 1 },
    { major: 1, minor: -1 },
    { major: 1, minor: 0.5 },
    { major: 1, minor: 1 },
  ]) {
    const dir = await profile(t);
    const pipe = launch(dir);
    try {
      const response = new Promise((resolve) => pipe.onMessage(resolve));
      pipe.send({ jsonrpc: "2.0", id: 1, method: "core.hello", params: [version] });
      assert.equal((await response).error.data.code, "VERSION_UNSUPPORTED");
      assert.deepEqual(await readdir(dir), []);
    } finally {
      await pipe.close();
    }
  }
});
