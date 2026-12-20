import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

// The `turn` event: a chat's reply is over, how, and whether another turn follows by itself. Notifications are made from it.

const route = { id: "test:fixture", provider: "test", model: "fixture" };

async function run(t, reply) {
  const dir = mkdtempSync(join(tmpdir(), "jai-turn-"));
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    transport: { run: reply },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const turns = [];
  engine.on("turn", (turn) => turns.push(turn));
  const chat = engine.createChat("Chat");
  await engine.send(chat.id, "hello").catch(() => {});
  await engine.whenIdle();
  return { turns, chatId: chat.id };
}

test("a finished reply says so once, with nothing to follow", async (t) => {
  const { turns, chatId } = await run(t, async () => "hi");
  assert.equal(turns.length, 1);
  const [turn] = turns;
  assert.deepEqual([turn.chatId, turn.outcome, turn.more], [chatId, "complete", false]);
  assert.equal(typeof turn.messageId, "string");
});

test("a failed reply says why only for a limit or a rejected sign-in", async (t) => {
  for (const [code, why] of [
    [undefined, undefined],
    ["RATE_LIMITED", "limit"],
    ["ACCOUNT_REAUTH_REQUIRED", "signin"],
    ["KEY_REJECTED", "signin"],
  ]) {
    const { turns } = await run(t, async () => {
      throw Object.assign(new Error("No."), code ? { code } : {});
    });
    assert.deepEqual([turns.at(-1).outcome, turns.at(-1).why], ["failed", why], String(code));
  }
});
