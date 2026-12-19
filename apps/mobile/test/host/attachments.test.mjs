// Attachments on the phone host: a picture is kept in the engine's own database (the `attachment_bytes` table), survives a restart, is
// sent with the message, and goes when its chat does; a file that is not a picture or text says so (docs/mobile-step-3-plan.md, P3b, test 9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSqliteBlobMap } from "../../src/host/blobs.ts";
import { DatabaseSync } from "../../src/node/sqlite.ts";
import { makeHost, memorySecrets, route, scripted } from "./helpers.mjs";

// A 1 x 1 PNG.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

test("the blob map keeps bytes in a table: has, get, set, delete, and keys that are the hashes alone and safe to walk while deleting", () => {
  const db = new DatabaseSync(":memory:");
  const map = createSqliteBlobMap(db);
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  assert.equal(map.has(a), false);
  assert.equal(map.get(a), undefined);
  map.set(a, Buffer.from([1, 2, 3]));
  map.set(b, Buffer.from([4]));
  assert.deepEqual([...map.get(a)], [1, 2, 3]);
  assert.ok(Buffer.isBuffer(map.get(a)));
  const seen = [];
  for (const key of map.keys()) {
    seen.push(key);
    map.delete(key);
  }
  assert.deepEqual(seen.sort(), [a, b]);
  assert.equal(map.has(a), false);
  assert.equal(map.delete(a), false);
  // The table is made again without harm, and keeps what it had.
  map.set(a, Buffer.from([9]));
  assert.deepEqual([...createSqliteBlobMap(db).get(a)], [9]);
});

test("a picture attached to a draft is read back, goes with the message to the model, survives a restart, and goes when its chat is deleted", async () => {
  const secrets = memorySecrets();
  const dbPath = "/attachments.sqlite";
  const provider = scripted(async () => "A pixel.");
  const first = await makeHost({ secrets, dbPath, extraProviders: [provider.entry] });
  const chat = await first.bridge.createChat();
  const summary = await first.bridge.addAttachmentBytes(chat.id, {
    filename: "pixel.png",
    bytes: PNG,
  });
  assert.equal(summary.kind, "image");
  assert.deepEqual(
    (await first.bridge.getChat(chat.id)).draftAttachments.map((a) => a.id),
    [summary.id],
  );
  const shown = await first.bridge.previewAttachment(chat.id, summary.id, "full");
  assert.deepEqual([...shown.bytes], [...PNG]);
  // The bytes are in the database, not in memory.
  assert.equal(
    first.host.engine.db.prepare("SELECT count(*) AS n FROM attachment_bytes").get().n,
    1,
  );
  await first.host.close();

  // After a restart the draft's picture is still there, and sends.
  const second = await makeHost({ secrets, dbPath, extraProviders: [provider.entry] });
  const again = await second.bridge.getChat(chat.id);
  assert.equal(again.draftAttachments.length, 1);
  assert.deepEqual(
    [...(await second.bridge.previewAttachment(chat.id, summary.id, "full")).bytes],
    [...PNG],
  );
  await second.bridge.send(chat.id, "what is this?", route.id, { attachmentIds: [summary.id] });
  const sent = JSON.stringify(provider.seen[0].messages);
  assert.match(sent, /pixel\.png|image/);
  await second.bridge.deleteChat(chat.id);
  assert.equal(
    second.host.engine.db.prepare("SELECT count(*) AS n FROM attachment_bytes").get().n,
    0,
  );
  await second.host.close();
});

test("a draft's picture can be removed, and what is not a picture or text says so", async () => {
  const { host, bridge } = await makeHost();
  const chat = await bridge.createChat();
  const summary = await bridge.addAttachmentBytes(chat.id, { filename: "pixel.png", bytes: PNG });
  await bridge.removeAttachment(chat.id, summary.id);
  assert.equal((await bridge.getChat(chat.id)).draftAttachments.length, 0);
  const pdf = Uint8Array.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF", (c) =>
    c.charCodeAt(0),
  );
  await assert.rejects(
    bridge.addAttachmentBytes(chat.id, { filename: "paper.pdf", bytes: pdf }),
    /PDF, which is not on this phone/,
  );
  await host.close();
});

test("a thumb is the small copy the converter makes, and the full picture where there is none", async () => {
  const asked = [];
  const convert = async (request) => {
    asked.push(request);
    return Uint8Array.of(1, 2, 3);
  };
  const { host, bridge } = await makeHost({ convert });
  const chat = await bridge.createChat();
  const summary = await bridge.addAttachmentBytes(chat.id, { filename: "pixel.png", bytes: PNG });
  asked.length = 0;
  const thumb = await bridge.previewAttachment(chat.id, summary.id, "thumb");
  assert.deepEqual([...thumb.bytes], [1, 2, 3]);
  assert.equal(thumb.mimeType, "image/jpeg");
  assert.deepEqual(
    { to: asked[0].to, maxEdge: asked[0].maxEdge, quality: asked[0].quality },
    { to: "image/jpeg", maxEdge: 320, quality: 70 },
  );
  const full = await bridge.previewAttachment(chat.id, summary.id, "full");
  assert.deepEqual([...full.bytes], [...PNG], "full is the stored picture");
  await host.close();
  // Nothing to convert with (the Node tests): the full bytes are what a thumb is.
  const plain = await makeHost();
  const other = await plain.bridge.createChat();
  const added = await plain.bridge.addAttachmentBytes(other.id, { filename: "p.png", bytes: PNG });
  const same = await plain.bridge.previewAttachment(other.id, added.id, "thumb");
  assert.deepEqual([...same.bytes], [...PNG]);
  await plain.host.close();
});

test("a message of pictures alone is sent: no words, one picture, and the draft is empty after", async () => {
  const provider = scripted(async () => "Seen.");
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  const a = await bridge.addAttachmentBytes(chat.id, { filename: "a.png", bytes: PNG });
  const b = await bridge.addAttachmentBytes(chat.id, { filename: "b.png", bytes: PNG });
  await bridge.send(chat.id, "", route.id, { attachmentIds: [a.id, b.id] });
  await host.engine.whenIdle();
  const after = await bridge.getChat(chat.id);
  const sent = after.messages.find((m) => m.role === "user");
  assert.equal(sent.content, "");
  assert.equal(sent.attachments.length, 2);
  assert.equal(after.draftAttachments.length, 0);
  await host.close();
});

test("a model that cannot take pictures: the message is kept with its picture and the reply ends with the engine's sentence", async () => {
  const blind = { ...route, id: "blind:m", provider: "blind", supportsImages: false };
  const entry = {
    ids: ["blind"],
    label: "Blind",
    routes: async () => [blind],
    run: async () => "ok",
  };
  const { host, bridge } = await makeHost({ extraProviders: [entry] });
  const chat = await bridge.createChat();
  const a = await bridge.addAttachmentBytes(chat.id, { filename: "p.png", bytes: PNG });
  await bridge.send(chat.id, "what is it", blind.id, { attachmentIds: [a.id] }).catch(() => {});
  await host.engine.whenIdle();
  const after = await bridge.getChat(chat.id);
  assert.equal(after.messages[0].attachments.length, 1, "the picture stays with its message");
  assert.equal(after.draftAttachments.length, 0);
  assert.match(
    after.messages.at(-1).error,
    /image attachment, which no available model supports\. Choose another model\./,
  );
  await host.close();
});
