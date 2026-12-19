// What the Chats list reads besides the store (docs/mobile-step-3-plan.md, P4a): each chat's last words, and the rule for "no usable model".
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHost, route, scripted } from "./helpers.mjs";

test("chatPreviews: the newest user or assistant words of each chat, on one line, cut at 140; a chat with no words has none", async () => {
  const long = `${"word ".repeat(60)}\n\nend`;
  const provider = scripted(async (_request, n) =>
    n === 0 ? "Saturday is\n  Sultanahmet." : long,
  );
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const first = await bridge.createChat("Istanbul");
  await bridge.send(first.id, "Plan the weekend.", route.id);
  await host.engine.whenIdle();
  const second = await bridge.createChat("Long");
  await bridge.send(second.id, "Say a lot.", route.id);
  await host.engine.whenIdle();
  const empty = await bridge.createChat("Empty");

  const previews = new Map((await bridge.chatPreviews()).map((p) => [p.id, p.preview]));
  assert.equal(previews.get(first.id), "Saturday is Sultanahmet.");
  const cut = previews.get(second.id);
  assert.equal(cut.length, 140);
  assert.ok(cut.endsWith("…"));
  assert.ok(!/\s{2}/.test(cut) && !cut.includes("\n"));
  assert.equal(previews.has(empty.id), false, "a chat with no words has no preview");
  await host.close();
});

test("a new host has no usable model, so the first launch shows; the Chats list is empty and no chat is made for it", async () => {
  const { host, bridge } = await makeHost();
  assert.deepEqual(await bridge.routes(), []);
  assert.deepEqual(await bridge.listChatSummaries(), []);
  assert.deepEqual(await bridge.chatPreviews(), []);
  await host.close();
});

/** A message put straight into the table, so the order and the text are exactly what a test says. */
function put(host, chatId, id, role, content, seq) {
  host.engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,seq,created_at) VALUES(?,?,?,?,'complete',?,?)",
    )
    .run(id, chatId, role, content, seq, new Date().toISOString());
}

test("chatPreviews: the transcript's order (seq, then insertion) decides the newest, whitespace-only words are skipped, a cut never splits a character", async () => {
  const { host, bridge } = await makeHost();
  const chat = await bridge.createChat("Order");
  // Inserted last but earlier in the transcript (a steering message): `seq` wins over the row's position.
  put(host, chat.id, "m-late", "assistant", "Newest by seq", 30);
  put(host, chat.id, "m-early", "assistant", "Inserted last, older by seq", 10);
  put(host, chat.id, "m-blank", "assistant", " \n\t  ", 40);
  const emoji = await bridge.createChat("Emoji");
  put(host, emoji.id, "e-1", "assistant", "😀".repeat(200), 1);
  const blank = await bridge.createChat("Blank");
  put(host, blank.id, "b-1", "user", "   \n ", 1);

  const previews = new Map((await bridge.chatPreviews()).map((p) => [p.id, p.preview]));
  assert.equal(previews.get(chat.id), "Newest by seq", "the blank newest is skipped, then seq");
  const cut = [...previews.get(emoji.id)];
  assert.equal(cut.length, 140);
  assert.equal(cut.at(-1), "…");
  assert.ok(
    cut.slice(0, -1).every((c) => c === "😀"),
    "no half of a character is left",
  );
  assert.equal(previews.has(blank.id), false, "a chat with only blanks has no preview");
  await host.close();
});
