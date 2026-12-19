import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "@tntfx/jai-core-client";
import { stdioTransport } from "@tntfx/jai-core-client/node";
import { MAX_SENDS } from "@tntfx/jai-core-client/protocol";

// Longer than both the example's three-second read deadline and its 20-second hello deadline.
const HOLD_MS = 21_000;
const phrase = "Hold fixture reply";
function launch(profile) {
  const child = spawn(process.execPath, [
    new URL("../src/fixture-cli.ts", import.meta.url).pathname,
    "--profile",
    profile,
  ]);
  return { child, pipe: stdioTransport(child) };
}

test(
  "long-running sends retain their slots, permit control calls, and never replay after loss",
  { timeout: 90000 },
  async () => {
    const profile = await mkdtemp(join(tmpdir(), "jai-core-long-send-"));
    let { child, pipe } = launch(profile);
    try {
      const client = await connect(pipe);
      const decisionChat = await client.createChat();
      await client.send(decisionChat.id, "Ask me a question", "fake:model");
      const decision = (await client.getChat(decisionChat.id)).decision;
      assert.ok(decision);
      const chats = [];
      for (let i = 0; i <= MAX_SENDS; i++) chats.push(await client.createChat());
      const replies = new Map();
      let started;
      const allStreaming = new Promise((resolve) => {
        started = resolve;
      });
      const unsubscribe = client.onChange((event) => {
        if (event.type === "delta" && event.delta === "Waiting.") {
          replies.set(event.chatId, event.messageId);
          if (replies.size === MAX_SENDS) started();
        }
      });
      const settled = new Set();
      const sends = chats.slice(0, MAX_SENDS).map((chat) =>
        client.send(chat.id, phrase, "fake:model").then(
          (value) => {
            settled.add(chat.id);
            return { value };
          },
          (error) => {
            settled.add(chat.id);
            return { error };
          },
        ),
      );
      try {
        await allStreaming;
        await delay(HOLD_MS);
        assert.equal(
          settled.size,
          0,
          "long-running sends must remain pending beyond ordinary deadlines",
        );
        await assert.rejects(client.send(chats[MAX_SENDS].id, phrase, "fake:model"), {
          code: "BUSY",
        });
        const first = chats[0];
        const [status, answered, stopped] = await Promise.all([
          client.providerStatus(),
          client.answerDecision(decision.id, 1),
          client.stopReply(first.id, replies.get(first.id)),
        ]);
        assert.ok(status.length);
        assert.ok(answered);
        assert.equal(stopped, true);
        await sends[0];
        assert.equal(settled.size, 1);
        // Each other reply has durably admitted the message and emitted its first delta.
        child.kill("SIGKILL");
        const outcomes = await Promise.all(sends.slice(1));
        for (const outcome of outcomes) assert.equal(outcome.error?.code, "OUTCOME_UNKNOWN");
        await pipe.close();
        ({ child, pipe } = launch(profile));
        const reopened = await connect(pipe);
        for (const chat of chats.slice(0, MAX_SENDS)) {
          const saved = await reopened.getChat(chat.id);
          assert.equal(
            saved.messages.filter(
              (message) => message.role === "user" && message.content === phrase,
            ).length,
            1,
          );
        }
        const refused = await reopened.getChat(chats[MAX_SENDS].id);
        assert.equal(refused.messages.filter((message) => message.role === "user").length, 0);
        await reopened.close();
      } finally {
        unsubscribe();
      }
    } finally {
      await pipe.close();
      await rm(profile, { recursive: true, force: true });
    }
  },
);
