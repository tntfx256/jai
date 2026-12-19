import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AttachmentStore } from "../src/attachments.ts";
import { MEDIA_LIMITS, imageFilename } from "../../plugin-api/src/media.ts";
import { PdfExtractor } from "../src/pdf.ts";
import { migrate } from "../src/schema.ts";

function makePng(width = 64, height = 64, extra = 0) {
  const buf = Buffer.alloc(24 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function openSchemaDb(dbPath = ":memory:") {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys=ON");
  migrate(db);
  db.exec(
    "INSERT OR IGNORE INTO chats(id,title,created_at,updated_at) VALUES('c1','Chat 1','2026-01-01','2026-01-01'),('c2','Chat 2','2026-01-01','2026-01-01')",
  );
  return db;
}

test("lazy folder creation: text-only store and repair create no attachments directory on disk", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-lazy-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbFile = join(dir, "chats.sqlite");
  const db = openSchemaDb(dbFile);
  const store = new AttachmentStore(db, { dbPath: dbFile, pdfExtractor: null });
  const report = store.repair();
  assert.deepEqual(report.errors, []);
  assert.equal(existsSync(join(dir, "attachments")), false);
  db.close();
});

test("an upload's copy of a blob has the file's name, is made once, is whole, and goes with the blob and with a restart", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-upload-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "attachments");
  const db = openSchemaDb(join(dir, "chats.sqlite"));
  const store = new AttachmentStore(db, { root, pdfExtractor: null });
  const one = await store.ingest({ chatId: "c1", filename: "a.txt", bytes: Buffer.from("hello") });
  const two = await store.ingest({ chatId: "c1", filename: "b.txt", bytes: Buffer.from("other") });
  const hash = (id) => db.prepare("SELECT sha256 FROM attachments WHERE id=?").get(id).sha256;
  const file = store.uploadCopy(hash(one.id), "report/../a [1].txt");
  assert.equal(file, join(root, "uploads", hash(one.id), "a _1_.txt"));
  assert.equal(readFileSync(file, "utf8"), "hello");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // Used again as it is (a page that holds it would see it change); one that was changed is made again.
  const made = statSync(file);
  assert.equal(store.uploadCopy(hash(one.id), "a [1].txt"), file);
  assert.equal(statSync(file).ino, made.ino);
  writeFileSync(file, "changed");
  store.uploadCopy(hash(one.id), "a [1].txt");
  assert.equal(readFileSync(file, "utf8"), "hello");
  assert.equal(store.readBlob(hash(one.id)).toString(), "hello");
  // A link in its place is left alone, and nothing is written through it.
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, "mine");
  symlinkSync(outside, join(root, "uploads", hash(one.id), "link.txt"));
  assert.throws(() => store.uploadCopy(hash(one.id), "link.txt"), /leaves it alone/);
  assert.equal(readFileSync(outside, "utf8"), "mine");
  assert.throws(() => store.uploadCopy("../../etc", "x"), /Invalid attachment hash/);
  for (const name of ["漢".repeat(200) + ".pdf", "ن".repeat(251) + ".pdf"])
    assert.equal(store.uploadCopy(hash(one.id), name).split("/").at(-1).normalize("NFC"), name);
  // A name too long for the file system is cut, and keeps its extension.
  const long = store.uploadCopy(hash(one.id), "ن".repeat(300) + ".pdf");
  assert.match(long, /ن\.pdf$/);
  assert.equal(readFileSync(long, "utf8"), "hello");
  assert.deepEqual(
    readdirSync(join(root, "uploads", hash(one.id))).filter((name) => name.endsWith(".tmp")),
    [],
  );
  // With its blob.
  const other = store.uploadCopy(hash(two.id), "b.txt");
  store.cleanupDeleted(store.deleteAttachmentRows([one.id]));
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(other), true);
  assert.equal(readFileSync(outside, "utf8"), "mine");
  // A folder of copies that cannot be used stops no clean-up.
  const three = await store.ingest({
    chatId: "c1",
    filename: "c.txt",
    bytes: Buffer.from("third"),
  });
  renameSync(join(root, "uploads"), join(root, "held"));
  symlinkSync(dir, join(root, "uploads"));
  const gone = hash(three.id);
  assert.deepEqual(store.cleanupDeleted(store.deleteAttachmentRows([three.id])), [gone]);
  assert.equal(readFileSync(outside, "utf8"), "mine");
  rmSync(join(root, "uploads"));
  renameSync(join(root, "held"), join(root, "uploads"));
  // With a restart.
  assert.deepEqual(new AttachmentStore(db, { root, pdfExtractor: null }).repair().errors, []);
  assert.equal(existsSync(join(root, "uploads")), false);
  assert.equal(store.readBlob(hash(two.id)).toString(), "other");
  db.close();
});

test("an image's name says the format it was kept in", () => {
  for (const [name, mime, expected] of [
    ["a.png", "image/png", "a.png"],
    ["a.PNG", "image/png", "a.PNG"],
    ["a.jpeg", "image/jpeg", "a.jpeg"],
    ["a.png", "image/jpeg", "a.jpg"],
    ["photo", "image/webp", "photo.webp"],
    ["v1.2", "image/png", "v1.2.png"],
    ["photo.jfif", "image/jpeg", "photo.jfif"],
  ])
    assert.equal(imageFilename(name, mime), expected);
});

test("content-addressed dedupe, summary hygiene, and post-commit cleanupDeleted", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-dedupe-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const root = join(dir, "attachments");
  const db = openSchemaDb(join(dir, "chats.sqlite"));
  const store = new AttachmentStore(db, { root, pdfExtractor: null });

  const png = makePng(120, 80);
  const expectedHash = createHash("sha256").update(png).digest("hex");

  const a1 = await store.ingest({ chatId: "c1", filename: "shot1.png", bytes: png });
  const a2 = await store.ingest({ chatId: "c2", filename: "shot2.png", bytes: png });
  assert.equal(a1.kind, "image");
  assert.equal(a1.width, 120);
  assert.equal(a1.height, 80);
  assert.equal(a1.status, "ready");
  assert.deepEqual(readdirSync(join(root, "blobs")), [expectedHash]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM attachment_blobs").get().n, 1);

  // Text attachment keeps extracted_text private from AttachmentSummary.
  const txt = await store.ingest({
    chatId: "c1",
    filename: "notes.ts",
    bytes: Buffer.from("export const x = 1;\n"),
  });
  assert.equal(txt.kind, "text");
  assert.equal(txt.status, "ready");
  assert.equal("extractedText" in txt, false);
  assert.equal("sha256" in txt, false);
  assert.equal(store.loadExtractedText([txt.id]).get(txt.id), "export const x = 1;\n");
  assert.deepEqual(
    store.listDrafts("c1").map((s) => s.id),
    [a1.id, txt.id],
  );

  // Deleting one reference preserves the shared blob; deleting the second cleans it up.
  const h1 = store.deleteAttachmentRows([a1.id]);
  assert.deepEqual(store.cleanupDeleted(h1), []);
  assert.ok(existsSync(join(root, "blobs", expectedHash)));
  assert.deepEqual(store.readBlob(expectedHash), png);

  const h2 = store.deleteAttachmentRows([a2.id]);
  assert.deepEqual(store.cleanupDeleted(h2), [expectedHash]);
  assert.equal(existsSync(join(root, "blobs", expectedHash)), false);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM attachment_blobs WHERE sha256=?").get(expectedHash).n,
    0,
  );
  db.close();
});

test("a second database beside the first never reads, writes, or deletes the first DBs blobs", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-owner-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const root = join(dir, "attachments");
  const db1 = openSchemaDb(join(dir, "one.sqlite"));
  const db2 = openSchemaDb(join(dir, "two.sqlite"));
  const store1 = new AttachmentStore(db1, { root, pdfExtractor: null });
  const store2 = new AttachmentStore(db2, { root, pdfExtractor: null });

  const png = makePng(50, 50);
  const hash = createHash("sha256").update(png).digest("hex");
  await store1.ingest({ chatId: "c1", filename: "one.png", bytes: png });

  // Second DB's repair reports foreign owner error and leaves first DB's blob intact.
  const rep = store2.repair();
  assert.ok(rep.errors.some((e) => /another database/.test(e)));
  assert.ok(existsSync(join(root, "blobs", hash)));

  // Second DB cannot ingest into, read from, or sweep first DB's root.
  await assert.rejects(
    () => store2.ingest({ chatId: "c1", filename: "two.png", bytes: makePng(10, 10) }),
    /another database/,
  );
  assert.throws(() => store2.readBlob(hash), /another database/);
  assert.deepEqual(readFileSync(join(root, "blobs", hash)), png);

  db1.close();
  db2.close();
});

test("symlinks at root and every depth below root are refused without touching targets", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-symlink-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "victim.bin"), "keep-me");

  // 1. Symlink at root itself.
  const linkRoot = join(dir, "link-root");
  symlinkSync(outside, linkRoot);
  const dbLinkRoot = openSchemaDb();
  const sLinkRoot = new AttachmentStore(dbLinkRoot, { root: linkRoot, pdfExtractor: null });
  assert.ok(sLinkRoot.repair().errors.some((e) => /link/.test(e)));
  await assert.rejects(
    () => sLinkRoot.ingest({ chatId: "c1", filename: "a.png", bytes: makePng() }),
    /link/,
  );
  assert.equal(readFileSync(join(outside, "victim.bin"), "utf8"), "keep-me");
  dbLinkRoot.close();

  // 2. Symlink at blobs/, tmp/, and blobs/<sha256>.
  const root = join(dir, "attachments");
  const db = openSchemaDb(join(dir, "chats.sqlite"));
  const store = new AttachmentStore(db, { root, pdfExtractor: null });
  const png = makePng(20, 20);
  const hash = createHash("sha256").update(png).digest("hex");
  await store.ingest({ chatId: "c1", filename: "a.png", bytes: png });

  // Plant symlinked blob file.
  const evilHash = "a".repeat(64);
  symlinkSync(join(outside, "victim.bin"), join(root, "blobs", evilHash));
  assert.throws(() => store.readBlob(evilHash), /link/);

  // Plant symlink inside tmp/.
  symlinkSync(join(outside, "victim.bin"), join(root, "tmp", "evil-tmp"));
  const rep1 = store.repair();
  assert.ok(rep1.errors.length >= 2);
  assert.equal(readFileSync(join(outside, "victim.bin"), "utf8"), "keep-me");

  // Replace blobs/ directory itself with a symlink.
  rmSync(join(root, "blobs"), { recursive: true, force: true });
  symlinkSync(outside, join(root, "blobs"));
  const rep2 = store.repair();
  assert.ok(rep2.errors.some((e) => /link/.test(e)));
  assert.equal(readFileSync(join(outside, "victim.bin"), "utf8"), "keep-me");
  assert.throws(() => store.readBlob(hash), /link/);

  db.close();
});

test("PDF non-blocking extraction, hard page cap, unavailable PDFKit fallback, and startup repair recovery", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-att-pdf-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "chats.sqlite");
  const root = join(dir, "attachments");
  const swiftSrc = join(dir, "pdf-extract.swift");
  writeFileSync(swiftSrc, "// mock");

  let gateResolve;
  const gate = new Promise((r) => {
    gateResolve = r;
  });

  const makeMockExtractor = (mode) =>
    new PdfExtractor({
      platform: "darwin",
      cacheDir: join(dir, "swift-cache"),
      sourcePath: swiftSrc,
      run: async (cmd, args) => {
        if (cmd === "/usr/bin/swiftc") {
          writeFileSync(args[args.indexOf("-o") + 1], "bin");
          return { status: 0, output: "" };
        }
        if (mode === "gated") await gate;
        if (mode === "too-many-pages") {
          return {
            status: 0,
            output: JSON.stringify({ pageCount: MEDIA_LIMITS.hardMaxPdfPages + 1, text: "" }),
          };
        }
        if (mode === "unavailable") {
          return { status: 1, output: "" };
        }
        if (mode === "invalid") {
          return { status: 2, output: JSON.stringify({ invalid: true }) };
        }
        if (mode === "locked") {
          return { status: 3, output: JSON.stringify({ locked: true }) };
        }
        return {
          status: 0,
          output: JSON.stringify({ pageCount: 4, text: "Extracted PDF invoice total: $42" }),
        };
      },
    });

  const db = openSchemaDb(dbPath);
  const updates = [];
  const store = new AttachmentStore(db, {
    root,
    pdfExtractor: makeMockExtractor("gated"),
  });

  const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
  const initial = await store.ingest({
    chatId: "c1",
    filename: "invoice.pdf",
    bytes: pdfBytes,
    onUpdate: (cid) => updates.push(cid),
  });
  assert.equal(initial.kind, "pdf");
  assert.equal(initial.status, "processing");
  assert.equal(initial.estimatedTokens, 3000);

  // AbortSignal cancels awaitReady immediately while extraction is pending.
  const ac = new AbortController();
  ac.abort(new Error("cancelled-wait"));
  await assert.rejects(() => store.awaitReady([initial.id], ac.signal), /cancelled-wait/);

  gateResolve();
  const [settled] = await store.awaitReady([initial.id]);
  assert.equal(settled.status, "ready");
  assert.equal(settled.pageCount, 4);
  assert.equal(settled.estimatedTokens, 12_000);
  assert.deepEqual(updates, ["c1"]);
  assert.equal(
    store.loadExtractedText([initial.id]).get(initial.id),
    "Extracted PDF invoice total: $42",
  );

  // Hard page cap turns attachment into 'error'.
  const bigStore = new AttachmentStore(db, {
    root,
    pdfExtractor: makeMockExtractor("too-many-pages"),
  });
  const over = await bigStore.ingest({
    chatId: "c1",
    filename: "huge.pdf",
    bytes: Buffer.from("%PDF-1.7\nhuge"),
  });
  const [overSettled] = await bigStore.awaitReady([over.id]);
  assert.equal(overSettled.status, "error");
  assert.match(overSettled.error, /250/);

  // Unavailable PDFKit settles cleanly to 'ready' with undefined pageCount and keeps byte upper bound.
  const noPdfKitStore = new AttachmentStore(db, {
    root,
    pdfExtractor: makeMockExtractor("unavailable"),
  });
  const fallbackPdf = await noPdfKitStore.ingest({
    chatId: "c1",
    filename: "scanned.pdf",
    bytes: Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(100 * 1024)]),
  });
  const [fallbackSettled] = await noPdfKitStore.awaitReady([fallbackPdf.id]);
  assert.equal(fallbackSettled.status, "ready");
  assert.equal(fallbackSettled.pageCount, undefined);
  assert.ok(fallbackSettled.estimatedTokens >= 6000);

  // Corrupt (invalid) and password-protected (locked) PDFs settle to status = 'error' with clear messages.
  const invalidStore = new AttachmentStore(db, {
    root,
    pdfExtractor: makeMockExtractor("invalid"),
  });
  const invalidPdf = await invalidStore.ingest({
    chatId: "c1",
    filename: "corrupt.pdf",
    bytes: Buffer.from("%PDF-1.7\nbad"),
  });
  const [invalidSettled] = await invalidStore.awaitReady([invalidPdf.id]);
  assert.equal(invalidSettled.status, "error");
  assert.match(invalidSettled.error, /corrupt/i);

  const lockedStore = new AttachmentStore(db, { root, pdfExtractor: makeMockExtractor("locked") });
  const lockedPdf = await lockedStore.ingest({
    chatId: "c1",
    filename: "secret.pdf",
    bytes: Buffer.from("%PDF-1.7\nlocked"),
  });
  const [lockedSettled] = await lockedStore.awaitReady([lockedPdf.id]);
  assert.equal(lockedSettled.status, "error");
  assert.match(lockedSettled.error, /password-protected/i);

  // Simulate crash leaving stuck 'processing' draft and queued event-bound PDFs + orphan tmp/blob files.
  db.exec(
    "INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('ev1', 'c1', 'user', 'user', '{}', '2026-01-01')",
  );
  const draftPdfBytes = Buffer.from("%PDF-1.7\nstuck-draft");
  const queuedPdfBytes = Buffer.from("%PDF-1.7\nstuck-queued");
  const draftHash = createHash("sha256").update(draftPdfBytes).digest("hex");
  const queuedHash = createHash("sha256").update(queuedPdfBytes).digest("hex");
  writeFileSync(join(root, "blobs", draftHash), draftPdfBytes);
  writeFileSync(join(root, "blobs", queuedHash), queuedPdfBytes);
  writeFileSync(join(root, "tmp", "orphan.tmp"), "leftover");
  writeFileSync(join(root, "blobs", "b".repeat(64)), "orphan-blob");
  db.exec(`
    INSERT INTO attachment_blobs VALUES('${draftHash}', 'application/pdf', ${draftPdfBytes.byteLength}, '2026-01-01');
    INSERT INTO attachment_blobs VALUES('${queuedHash}', 'application/pdf', ${queuedPdfBytes.byteLength}, '2026-01-01');
    INSERT INTO attachment_blobs VALUES('${"c".repeat(64)}', 'image/png', 10, '2026-01-01');
    INSERT INTO attachments(id, chat_id, message_id, event_id, sha256, kind, filename, mime_type, byte_size, estimated_tokens, status, is_draft, position, created_at)
      VALUES('stuck-draft', 'c1', NULL, NULL, '${draftHash}', 'pdf', 'draft.pdf', 'application/pdf', ${draftPdfBytes.byteLength}, 3000, 'processing', 1, 9, '2026-01-01'),
            ('stuck-queued', 'c1', NULL, 'ev1', '${queuedHash}', 'pdf', 'queued.pdf', 'application/pdf', ${queuedPdfBytes.byteLength}, 3000, 'processing', 0, 0, '2026-01-01');
  `);
  db.close();

  const dbRestarted = openSchemaDb(dbPath);
  const restarted = new AttachmentStore(dbRestarted, {
    root,
    pdfExtractor: makeMockExtractor("normal"),
  });
  const repairReport = restarted.repair();
  assert.equal(repairReport.removedTmp.length, 1);
  assert.equal(repairReport.removedBlobs.length, 1);
  assert.deepEqual(repairReport.removedBlobRows, ["c".repeat(64)]);
  assert.deepEqual(repairReport.stuckProcessingIds.sort(), ["stuck-draft", "stuck-queued"]);

  const recovered = await restarted.awaitReady(["stuck-draft", "stuck-queued"]);
  assert.deepEqual(
    recovered.map((r) => r.status),
    ["ready", "ready"],
  );
  assert.deepEqual(
    recovered.map((r) => r.pageCount),
    [4, 4],
  );
  assert.equal(restarted.listByEventIds(["ev1"]).get("ev1")?.[0]?.id, "stuck-queued");

  dbRestarted.close();
});

test("cleanupDeleted respects inFlightIngests and root: null uses memory fallback", async () => {
  const db = openSchemaDb();
  const store = new AttachmentStore(db, { root: null, pdfExtractor: null });
  const png = makePng(10, 10);
  const att = await store.ingest({ chatId: "c1", filename: "mem.png", bytes: png });
  const hash = createHash("sha256").update(png).digest("hex");

  const candidateHashes = store.deleteAttachmentRows([att.id]);
  assert.deepEqual(candidateHashes, [hash]);

  // While hash is in inFlightIngests, cleanupDeleted skips it.
  store.inFlightIngests.add(hash);
  assert.deepEqual(store.cleanupDeleted(candidateHashes), []);
  assert.deepEqual(store.readBlob(hash), png);

  // Once no longer in-flight, cleanupDeleted removes it.
  store.inFlightIngests.delete(hash);
  assert.deepEqual(store.cleanupDeleted(candidateHashes), [hash]);
  assert.throws(() => store.readBlob(hash), /missing/);
  db.close();
});

test("summary SQL queries omit extracted_text and deleting an event preserves message-bound attachments via ON DELETE SET NULL", async () => {
  const db = openSchemaDb();
  const seenSql = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    seenSql.push(sql);
    return origPrepare(sql);
  };
  const store = new AttachmentStore(db, { root: null, pdfExtractor: null });
  const txt = await store.ingest({
    chatId: "c1",
    filename: "large.txt",
    bytes: Buffer.from("secret-body-text"),
  });
  db.exec(
    "INSERT INTO messages(id, chat_id, role, content, status, created_at) VALUES('m1', 'c1', 'user', 'hi', 'complete', '2026-01-01')",
  );
  db.exec(
    "INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('ev1', 'c1', 'user_reply', 'user', '{}', '2026-01-01')",
  );
  db.exec(
    `UPDATE attachments SET is_draft=0, message_id='m1', event_id='ev1' WHERE id='${txt.id}'`,
  );

  seenSql.length = 0;
  assert.equal(store.getSummary(txt.id)?.id, txt.id);
  assert.equal(store.listDrafts("c1").length, 0);
  assert.equal(store.listByMessageIds(["m1"]).get("m1")?.length, 1);
  assert.equal(store.listByEventIds(["ev1"]).get("ev1")?.length, 1);
  assert.ok(
    seenSql.every((sql) => !/SELECT\s+\*|SELECT[\s\S]*extracted_text/i.test(sql)),
    `summary query read extracted_text: ${seenSql.join("; ")}`,
  );

  // Deleting the event must SET NULL on event_id without cascade-deleting the message-bound attachment.
  db.exec("DELETE FROM events WHERE id='ev1'");
  const row = db.prepare("SELECT id, message_id, event_id FROM attachments WHERE id=?").get(txt.id);
  assert.ok(row);
  assert.equal(row.message_id, "m1");
  assert.equal(row.event_id, null);
  db.close();
});

test("with no root, the bytes live in the map the engine was given (the phone's database table), and nothing is written to a disk", async () => {
  const db = openSchemaDb();
  const blobs = new Map();
  const store = new AttachmentStore(db, { root: null, blobs, pdfExtractor: null });
  const summary = await store.ingest({ chatId: "c1", filename: "a.png", bytes: makePng() });
  assert.equal(blobs.size, 1);
  const [sha] = [...blobs.keys()];
  assert.deepEqual(store.readBlob(sha), blobs.get(sha));
  // The default is still a map of its own.
  const plain = new AttachmentStore(openSchemaDb(), { root: null, pdfExtractor: null });
  assert.notEqual(plain.memoryBlobs, blobs);
  assert.ok(summary.id);
});
