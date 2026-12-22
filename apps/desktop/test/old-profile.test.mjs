import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FixtureChatEngine } from "../../../packages/engine/test/fixtures/engine.mjs";
import { schemaVersion } from "@jai/engine/schema";
import { ownProfile } from "../src/profile-ownership.ts";
import { seedOldProfile } from "./fixtures/old-profile.mjs";

test("a sanitized older profile retains chat, draft, attachment, queue, decision, settings, account and schedule across upgrade and reopen", async (t) => {
  const profile = mkdtempSync(path.join(tmpdir(), "jai-old-profile-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const { dbPath, content, accounts } = await seedOldProfile(profile);
  for (let attempt = 0; attempt < 2; attempt++) {
    const release = ownProfile(profile);
    const engine = new FixtureChatEngine({
      dbPath,
      transport: { run: async () => "ok" },
      retriever: null,
    });
    const chat = engine.getChat("chat");
    assert.equal(chat.title, "Fixture");
    assert.equal(chat.draft, "draft text");
    assert.equal(chat.messages[0].content, "hello");
    assert.equal(chat.queuedMessages[0].content, "waiting");
    assert.equal(chat.decision.id, "decision");
    assert.equal(chat.draftAttachments[0].filename, "note.txt");
    assert.equal(engine.readAttachmentPreview("chat", "attachment").text, content.toString());
    assert.equal(engine.schedules.get("schedule").schedule.name, "Fixture schedule");
    assert.equal(
      engine.db.prepare("SELECT value FROM settings WHERE key='fixture'").get().value,
      '"setting"',
    );
    assert.equal(engine.db.prepare("PRAGMA user_version").get().user_version, schemaVersion);
    assert.equal(await accounts().getKey("google:fixture@example.test"), "fixture-token");
    await engine.close();
    release();
  }
  // One copy of the database as the older JAI left it, made at the first start only.
  const backups = path.join(profile, "data", "backups");
  assert.deepEqual(readdirSync(backups), ["jai-v12.sqlite"]);
  const copy = new DatabaseSync(path.join(backups, "jai-v12.sqlite"), { readOnly: true });
  assert.equal(copy.prepare("PRAGMA user_version").get().user_version, 12);
  assert.equal(copy.prepare("SELECT title FROM chats WHERE id='chat'").get().title, "Fixture");
  assert.equal(
    copy.prepare("SELECT content FROM messages WHERE id='message'").get().content,
    "hello",
  );
  copy.close();
});
