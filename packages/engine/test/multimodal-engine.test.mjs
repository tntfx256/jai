import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { reflectionPrompt } from "../../plugins/memory/src/lessons.ts";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { MEDIA_LIMITS, estimateMediaTokens } from "../../plugin-api/src/media.ts";
import { PdfExtractor } from "../src/pdf.ts";
import { runRounds } from "../src/rounds.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

function makePng(width = 64, height = 64, extraBytes = 0) {
  const buf = Buffer.alloc(24 + extraBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGif(width = 32, height = 32) {
  const buf = Buffer.alloc(16);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makePdf(tag = "doc", extraBytes = 0) {
  const header = Buffer.from(`%PDF-1.7\n%${tag}\n1 0 obj\n<<>>\nendobj\n`);
  return extraBytes > 0 ? Buffer.concat([header, Buffer.alloc(extraBytes)]) : header;
}

function makeMockPdfExtractor(fn) {
  const ext = new PdfExtractor({ platform: "linux" });
  ext.extract = fn;
  return ext;
}

function makeTextEmbedder() {
  return {
    embed(text) {
      const vec = [0, 0, 0, 0];
      if (/quantum|zebra|secretkeyword/i.test(text)) vec[0] = 1;
      else vec[1] = 1;
      return { backend: "mock", vector: vec };
    },
    embedMany(texts) {
      return texts.map((t) => this.embed(t));
    },
  };
}

test("draft survival across reopen, remove/preview guards, and error PDF leaves draft & open decision intact", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-draft-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "chats.sqlite");
  let extractMode = "ok";
  const makeEngine = () =>
    new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        if (extractMode === "too-big") {
          return { pageCount: MEDIA_LIMITS.hardMaxPdfPages + 5, text: "overflow" };
        }
        return { pageCount: 3, text: "Quarterly summary text" };
      }),
      routes: [
        {
          id: "claude:sonnet",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsImages: true,
          supportsPdf: true,
        },
      ],
      transport: {
        async run({ messages }) {
          const last = messages.at(-1);
          return `saw:${last.content}|parts:${last.parts?.length ?? 0}`;
        },
      },
    });

  let engine = makeEngine();
  const chat = engine.createChat("Draft test");
  const png = makePng(100, 100);
  const pngHash = createHash("sha256").update(png).digest("hex");

  const draftImg = await engine.addDraftAttachment(chat.id, { filename: "shot.png", bytes: png });
  const draftTxt = await engine.addDraftAttachment(chat.id, {
    filename: "notes.ts",
    bytes: Buffer.from("export const answer = 42;\n"),
  });

  // Preview checks ownership and returns bytes/text without leaking into getChat().
  const imgPreview = engine.readAttachmentPreview(chat.id, draftImg.id);
  assert.deepEqual(imgPreview.bytes, png);
  assert.equal(imgPreview.summary.id, draftImg.id);
  const txtPreview = engine.readAttachmentPreview(chat.id, draftTxt.id);
  assert.equal(txtPreview.text, "export const answer = 42;\n");

  const chat2 = engine.createChat("Other");
  assert.throws(() => engine.readAttachmentPreview(chat2.id, draftImg.id), /not found/);

  // Reopen engine: drafts survive intact.
  await engine.shutdown();
  engine.close();
  engine = makeEngine();
  const reopened = engine.getChat(chat.id);
  assert.equal(reopened.draftAttachments.length, 2);
  assert.equal("extractedText" in reopened.draftAttachments[1], false);

  // Remove one draft attachment cleans its unreferenced blob.
  engine.removeDraftAttachment(chat.id, draftImg.id);
  assert.equal(engine.getChat(chat.id).draftAttachments.length, 1);
  assert.equal(existsSync(join(dir, "attachments", "blobs", pngHash)), false);

  // Simulate open decision + PDF settling to 'error'.
  const decId = "dec-1";
  engine.db
    .prepare(
      "INSERT INTO decisions(id, chat_id, question, options, recommended, state, created_at) VALUES(?, ?, 'Proceed?', '[\"Yes\",\"No\"]', 0, 'open', ?)",
    )
    .run(decId, chat.id, new Date().toISOString());

  extractMode = "too-big";
  const badPdf = await engine.addDraftAttachment(chat.id, {
    filename: "huge.pdf",
    bytes: makePdf("huge"),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Use this", undefined, { attachmentIds: [badPdf.id] }),
    /250-page maximum/,
  );

  // Both the draft attachments and the open decision remain intact, and an ordinary send succeeds immediately!
  const afterErr = engine.getChat(chat.id);
  assert.equal(afterErr.decision?.id, decId);
  assert.equal(afterErr.draftAttachments.length, 2);
  assert.equal(afterErr.draftAttachments[1].status, "error");

  const ok = await engine.send(chat.id, "Yes");
  assert.equal(ok.decision, null);
  assert.match(ok.messages.at(-1).content, /^saw:/);

  await engine.shutdown();
  engine.close();
});

test("attachment-bearing decision answer preserves question and options and is delivered across a restart", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-decision-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "chats.sqlite");
  let capturedParts = [];
  const makeTransport = () => ({
    async run({ messages }) {
      capturedParts = messages.flatMap((m) => m.parts ?? []);
      return "Resumed with attachment.\nEvidence: checked attachment.\nOutcome: completed";
    },
  });

  let engine = new FixtureChatEngine({
    dbPath,
    retriever: null,
    routes: [
      { id: "c1", provider: "claude", model: "sonnet", supportsImages: true, supportsPdf: true },
    ],
    transport: makeTransport(),
  });

  const { id: chatId } = engine.createChat("Asking");
  const now = new Date().toISOString();
  engine.db
    .prepare(
      "INSERT INTO decisions(id, chat_id, question, options, recommended, state, created_at) VALUES('d-res', ?, 'Which mock?', '[\"A\",\"B\"]', 0, 'open', ?)",
    )
    .run(chatId, now);

  const img = await engine.addDraftAttachment(chatId, {
    filename: "mock.png",
    bytes: makePng(40, 40),
  });

  // Simulate recording the decision answer with attachment before a restart (e.g., queued when shutdown/restarted).
  let eventId;
  engine.transaction(() => {
    eventId = engine.recordDecisionAnswer(chatId, "See attached mock", "d-res", [img.id]);
  });
  const evRow = engine.db.prepare("SELECT payload FROM events WHERE id=?").get(eventId);
  const payload = JSON.parse(evRow.payload);
  assert.equal(payload.question, "Which mock?");
  assert.deepEqual(payload.options, ["A", "B"]);
  assert.deepEqual(payload.attachmentIds, [img.id]);

  // Verify getChat shows the queued attachment before delivery.
  const beforeRestart = engine.getChat(chatId);
  assert.equal(beforeRestart.queuedMessages.length, 1);
  assert.equal(beforeRestart.queuedMessages[0].attachments.length, 1);
  assert.equal(beforeRestart.queuedMessages[0].decisionAnswer.question, "Which mock?");

  // Reopen engine and run recover(): the answer is delivered with its attachment.
  await engine.shutdown();
  engine.close();

  engine = new FixtureChatEngine({
    dbPath,
    retriever: null,
    routes: [
      { id: "c1", provider: "claude", model: "sonnet", supportsImages: true, supportsPdf: true },
    ],
    transport: makeTransport(),
  });
  engine.recover();
  await engine.whenIdle();

  const after = engine.getChat(chatId);
  const userMsg = after.messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  assert.deepEqual(userMsg.decisionAnswer, { question: "Which mock?", options: ["A", "B"] });
  assert.equal(userMsg.attachments.length, 1);
  assert.equal(userMsg.attachments[0].id, img.id);
  assert.equal(capturedParts.length, 1);
  assert.equal(capturedParts[0].type, "image");
  assert.ok(capturedParts[0].data.length > 0);

  await engine.shutdown();
  engine.close();
});

test("two queued 12 MB PDFs split into two FIFO wake batches delivered once each in order", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-fifo-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const deliveries = [];
  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({ pageCount: 2, text: "pdf body" })),
    routes: [
      { id: "c1", provider: "claude", model: "sonnet", contextWindow: 200_000, supportsPdf: true },
    ],
    transport: {
      async run({ messages }) {
        const userMsgs = messages.filter((m) => m.role === "user");
        const lastUser = userMsgs.at(-1);
        if (lastUser?.content === "start") {
          await firstGate;
          return "started-done";
        }
        deliveries.push({
          content: lastUser.content,
          filenames: (lastUser.parts ?? []).map((p) => p.filename),
        });
        return `done:${lastUser.content}`;
      },
    },
  });

  const chat = engine.createChat("Queued");

  const pdf1 = await engine.addDraftAttachment(chat.id, {
    filename: "first-12mb.pdf",
    bytes: makePdf("first", 12 * 1024 * 1024),
  });
  const pdf2 = await engine.addDraftAttachment(chat.id, {
    filename: "second-12mb.pdf",
    bytes: makePdf("second", 12 * 1024 * 1024),
  });

  const running = engine.send(chat.id, "start");
  await new Promise((r) => setTimeout(r, 20));

  const q1 = await engine.send(chat.id, "batch one", undefined, { attachmentIds: [pdf1.id] });
  const q2 = await engine.send(chat.id, "batch two", undefined, { attachmentIds: [pdf2.id] });
  assert.equal(q1.queued, true);
  assert.equal(q2.queued, true);
  assert.equal(engine.getChat(chat.id).queuedMessages.length, 2);

  releaseFirst();
  await running;
  await engine.whenIdle();

  assert.deepEqual(deliveries, [
    { content: "batch one", filenames: ["first-12mb.pdf"] },
    { content: "batch two", filenames: ["second-12mb.pdf"] },
  ]);

  const finalChat = engine.getChat(chat.id);
  const userMessages = finalChat.messages.filter((m) => m.role === "user");
  assert.equal(userMessages.length, 3);
  assert.deepEqual(
    userMessages[1].attachments.map((a) => a.filename),
    ["first-12mb.pdf"],
  );
  assert.deepEqual(
    userMessages[2].attachments.map((a) => a.filename),
    ["second-12mb.pdf"],
  );

  await engine.shutdown();
  engine.close();
});

test("delete and Undo keep shared blobs, and a delete removes what was queued", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-cleanup-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    undoDeleteMs: 5000,
    routes: [{ id: "c1", provider: "claude", model: "sonnet", supportsImages: true }],
    transport: {
      async run() {
        return "ok";
      },
    },
  });

  const sharedPng = makePng(30, 30, 10);
  const uniquePng = makePng(40, 40, 20);
  const sharedHash = createHash("sha256").update(sharedPng).digest("hex");
  const uniqueHash = createHash("sha256").update(uniquePng).digest("hex");

  const c1 = engine.createChat("Chat 1");
  const c2 = engine.createChat("Chat 2");
  const a1 = await engine.addDraftAttachment(c1.id, { filename: "shared.png", bytes: sharedPng });
  const a2 = await engine.addDraftAttachment(c1.id, { filename: "unique.png", bytes: uniquePng });
  const b1 = await engine.addDraftAttachment(c2.id, {
    filename: "shared-copy.png",
    bytes: sharedPng,
  });
  await engine.send(c1.id, "with both", undefined, { attachmentIds: [a1.id, a2.id] });
  await engine.send(c2.id, "with shared", undefined, { attachmentIds: [b1.id] });

  // scheduleChatDelete + undoChatDelete preserves both blobs and chat attachments.
  await engine.scheduleChatDelete(c1.id);
  assert.ok(existsSync(join(dir, "attachments", "blobs", uniqueHash)));
  engine.undoChatDelete(c1.id);
  assert.equal(engine.getChat(c1.id).messages[0].attachments.length, 2);

  // Deleting an input message (ON DELETE SET NULL) does not cascade-delete event-bound attachments.
  const now = new Date().toISOString();
  engine.db
    .prepare(
      "INSERT INTO messages(id, chat_id, role, content, status, created_at) VALUES('msg-1', ?, 'user', 'held', 'complete', ?)",
    )
    .run(c2.id, now);
  const evId = engine.insertEvent(c2.id, { kind: "agent_reply", sender: "agent" });
  const evAtt = await engine.addDraftAttachment(c2.id, {
    filename: "ev-att.png",
    bytes: makePng(12, 12),
  });
  engine.db
    .prepare("UPDATE attachments SET is_draft=0, event_id=?, message_id='msg-1' WHERE id=?")
    .run(evId, evAtt.id);
  engine.db.prepare("DELETE FROM messages WHERE id='msg-1'").run();
  const surviving = engine.db
    .prepare("SELECT id, message_id, event_id FROM attachments WHERE id=?")
    .get(evAtt.id);
  assert.ok(surviving);
  assert.equal(surviving.message_id, null);
  assert.equal(surviving.event_id, evId);

  // deleteChat on c1 removes uniqueHash blob but preserves sharedHash blob still used by c2.
  await engine.deleteChat(c1.id);
  assert.equal(existsSync(join(dir, "attachments", "blobs", uniqueHash)), false);
  assert.ok(existsSync(join(dir, "attachments", "blobs", sharedHash)));

  // Deleting a chat removes its undelivered queued attachments (message_id IS NULL).
  const queued = engine.createChat("Queued");
  const queuedOnly = makePng(55, 55, 30);
  const queuedHash = createHash("sha256").update(queuedOnly).digest("hex");
  const qAtt = await engine.addDraftAttachment(queued.id, {
    filename: "queued.png",
    bytes: queuedOnly,
  });
  engine.transaction(() => {
    const qEvId = engine.insertEvent(queued.id, {
      kind: "user_reply",
      sender: "user",
      payload: { content: "queued", attachmentIds: [qAtt.id] },
    });
    engine.validateAndBindDraftAttachments(queued.id, [qAtt.id], { eventId: qEvId });
  });
  await engine.deleteChat(queued.id);
  assert.equal(existsSync(join(dir, "attachments", "blobs", queuedHash)), false);
  assert.ok(existsSync(join(dir, "attachments", "blobs", sharedHash)));

  await engine.shutdown();
  engine.close();
});

test("two-tier routing locks tier across failover, handles cooldown fallback, GIF conversion, and pinned pre-prepare failure", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-routing-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let mode = "normal";
  let cooldownList = [];
  let compactorCalls = 0;
  const attemptsLog = [];

  const claudePdf = {
    id: "claude:sonnet",
    provider: "claude",
    model: "sonnet",
    account: "a1",
    contextWindow: 1_000_000,
    supportsImages: true,
    supportedImageFormats: ["image/png", "image/jpeg", "image/gif", "image/webp"],
    supportsPdf: true,
  };
  const codexTextOnly = {
    id: "codex:gpt",
    provider: "codex",
    model: "gpt-5",
    account: "a2",
    contextWindow: 200_000,
    supportsImages: false,
    supportsPdf: false,
  };
  const antigravityGemini = {
    id: "antigravity:gemini",
    provider: "antigravity",
    model: "gemini-pro",
    account: "g1",
    contextWindow: 1_000_000,
    supportsImages: true,
    supportedImageFormats: ["image/png", "image/jpeg", "image/webp"], // omits GIF, relies on canConvertGif: true
    supportsPdf: true,
  };

  let offeredRoutes = [claudePdf, codexTextOnly];

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({ pageCount: 20, text: "many pages" })),
    imageNormalizer: {
      platform: "darwin",
      exec: async (_cmd, args) => {
        const outIdx = args.indexOf("--out");
        writeFileSync(args[outIdx + 1], makePng(32, 32));
        return { status: 0 };
      },
    },
    compactor: {
      async compact() {
        compactorCalls++;
        return "summary";
      },
    },
    routes: () => offeredRoutes,
    transport: {
      isQuotaError: (e) => e?.code === "QUOTA_EXHAUSTED",
      cooldowns: () => cooldownList,
      async run({ route, messages }) {
        attemptsLog.push({
          routeId: route.id,
          parts: messages.flatMap((m) => m.parts ?? []).map((p) => p.type),
        });
        if (mode === "fail-claude" && route.provider === "claude") {
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED", scope: route.model });
        }
        return `ok:${route.id}`;
      },
    },
  });

  // 1. Pinned incompatibility fails BEFORE ContextManager.prepare (compactorCalls === 0).
  const chat = engine.createChat("Routing");
  const bigPdf1 = await engine.addDraftAttachment(chat.id, {
    filename: "20p.pdf",
    bytes: makePdf("20p"),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Read PDF", "codex:gpt", { attachmentIds: [bigPdf1.id] }),
    /native PDF support/,
  );
  assert.equal(compactorCalls, 0);

  // Pinned route whose contextWindow cannot fit 20 pages (maxPdfPagesForWindow(32000) === 2) fails before prepare.
  offeredRoutes = [
    { ...claudePdf, id: "claude:small", contextWindow: 32_000 },
    claudePdf,
    codexTextOnly,
  ];
  const bigPdf2 = await engine.addDraftAttachment(chat.id, {
    filename: "20p.pdf",
    bytes: makePdf("20p"),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Read PDF", "claude:small", { attachmentIds: [bigPdf2.id] }),
    /page limit/,
  );
  assert.equal(compactorCalls, 0);

  // 2. Turn 1 succeeds on Claude (Tier 1) with the PDF.
  offeredRoutes = [claudePdf, codexTextOnly];
  const bigPdf3 = await engine.addDraftAttachment(chat.id, {
    filename: "20p.pdf",
    bytes: makePdf("20p"),
  });
  await engine.send(chat.id, "Turn 1 PDF", "automatic", { attachmentIds: [bigPdf3.id] });
  assert.equal(attemptsLog.at(-1).routeId, "claude:sonnet");

  // 3. Turn 2 (text-only) locks Tier 1 when Claude is eligible; if Claude hits quota mid-turn, it does NOT switch to Tier 2 codex!
  mode = "fail-claude";
  await assert.rejects(() => engine.send(chat.id, "Turn 2 follow-up"), /usage limit/i);
  assert.equal(attemptsLog.at(-1).routeId, "claude:sonnet");
  // The limit pauses the chat's queue (docs/design/message-queue.md): what is typed would wait. Resume ends it for the next steps.
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  engine.resumeQueue(chat.id);

  // 4. When Claude is on cooldown at Turn 2 start, Tier 2 locks immediately, selects codex, and dehydrates Turn 1's PDF!
  mode = "normal";
  offeredRoutes = [codexTextOnly];
  cooldownList = [
    { ...claudePdf, routeId: claudePdf.id, resetAt: Date.now() + 60_000, estimated: false },
  ];
  const t2 = await engine.send(chat.id, "Turn 2 after cooldown");
  assert.equal(attemptsLog.at(-1).routeId, "codex:gpt");
  assert.deepEqual(attemptsLog.at(-1).parts, []);
  assert.ok(t2.messages.at(-1).metrics.dropped?.includes("media dehydrated"));

  // 5. No route or cooldown route supports currentTurnNeeds -> dedicated media-capability error.
  cooldownList = [];
  offeredRoutes = [codexTextOnly];
  const img2 = await engine.addDraftAttachment(chat.id, {
    filename: "shot.png",
    bytes: makePng(32, 32),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Look at image", "automatic", { attachmentIds: [img2.id] }),
    /image attachment/,
  );

  // 6. GIF routes cleanly to Antigravity Gemini via canConvertGif: true.
  offeredRoutes = [codexTextOnly, antigravityGemini];
  const gif = await engine.addDraftAttachment(chat.id, {
    filename: "anim.gif",
    bytes: makeGif(32, 32),
  });
  await engine.send(chat.id, "Check GIF", "automatic", { attachmentIds: [gif.id] });
  assert.equal(attemptsLog.at(-1).routeId, "antigravity:gemini");

  // 7. Automatic failover across same-model account, alternate native provider, and late Antigravity discovery with media filtering.
  const codexImg1 = {
    id: "codex:gpt:a1",
    provider: "codex",
    model: "gpt-5",
    account: "a1",
    contextWindow: 200_000,
    supportsImages: true,
    supportsPdf: false,
  };
  const codexImg2 = {
    id: "codex:gpt:a2",
    provider: "codex",
    model: "gpt-5",
    account: "a2",
    contextWindow: 200_000,
    supportsImages: true,
    supportsPdf: false,
  };
  const claudeImg = {
    id: "claude:sonnet:a1",
    provider: "claude",
    model: "sonnet",
    account: "c1",
    contextWindow: 200_000,
    supportsImages: true,
    supportsPdf: true,
  };
  let failoverCalls = [];
  const engineFailover = new FixtureChatEngine({
    dbPath: join(dir, "failover.sqlite"),
    attachmentRoot: null,
    retriever: null,
    routes: () => failoverRoutes,
    transport: {
      isQuotaError: (e) => e?.code === "QUOTA_EXHAUSTED",
      async run({ route, messages }) {
        failoverCalls.push(route.id);
        assert.ok(
          messages.some((m) => m.parts?.some((p) => p.type === "image" && p.data.length > 0)),
        );
        if (route.id !== "antigravity:gemini") {
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED", scope: route.model });
        }
        return "ok-via-discovery";
      },
    },
  });
  let failoverRoutes = [codexImg1, codexImg2, claudeImg, codexTextOnly];
  const chatFailover = engineFailover.createChat("Failover");
  const foImg = await engineFailover.addDraftAttachment(chatFailover.id, {
    filename: "fo.png",
    bytes: makePng(24, 24),
  });
  // Simulate late Google discovery during finalDiscovery after both codex and claude fail quota.
  const origRun = engineFailover.transport.run;
  engineFailover.transport.run = async (req) => {
    try {
      return await origRun(req);
    } finally {
      if (req.route.provider === "claude") {
        failoverRoutes = [...failoverRoutes, antigravityGemini];
      }
    }
  };
  await engineFailover.send(chatFailover.id, "Failover image", "automatic", {
    attachmentIds: [foImg.id],
  });
  assert.deepEqual(failoverCalls, [
    "codex:gpt:a1",
    "codex:gpt:a2",
    "claude:sonnet:a1",
    "antigravity:gemini",
  ]);

  await engineFailover.shutdown();
  engineFailover.close();
  await engine.shutdown();
  engine.close();
});

test("attachment-only turns populate userText for recall/lessons, avoid [object Object], and do not skew measured", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-memory-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const home = join(dir, "home");
  mkdirSync(join(home, ".agents", "memories"), { recursive: true });
  writeFileSync(
    join(home, ".agents", "memories", "zebra-notes.md"),
    "---\nname: zebra-notes\ndescription: Checklist for zebra_deployment configuration.\n---\n\nAlways verify zebra_deployment before release.\n",
  );
  const workspaceKnowledge = createWorkspaceKnowledge({ home });
  const registry = new ToolRegistry(toolContracts);
  const memoryWriteContract = toolContracts.find((d) => d.name === "memory_write");
  assert.match(memoryWriteContract.description, /untrusted/i);
  const refPrompt = reflectionPrompt({
    outcome: "completed",
    evidence: "done",
    reply: "done",
    trace: [],
    lessons: [],
  });
  assert.match(refPrompt[0].content, /untrusted/i);

  let offered = [
    { id: "c1", provider: "claude", model: "sonnet", contextWindow: 5000, supportsImages: true },
  ];
  const seenRequests = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    workspaceKnowledge,
    toolRegistry: registry,
    routes: () => offered,
    transport: {
      async run({ messages, onRound, onUsage }) {
        seenRequests.push(messages);
        const hasImg = messages.some((m) => m.parts?.some((p) => p.type === "image"));
        // On multimodal turn, simulate provider billing 9000 inputTokens (much larger than estimated ~2800).
        const inputTokens = hasImg ? 9000 : 120;
        const usage = { inputTokens, outputTokens: 10 };
        onUsage?.(usage);
        onRound?.({
          n: 0,
          requestChars: 500,
          requestBytes: 612,
          toolCalls: 0,
          retries: 0,
          ms: 5,
          usage,
        });
        return { content: "checked" };
      },
    },
  });

  engine.setSetting("useLessons", true);
  const chat = engine.createChat(); // unnamed 'New chat'
  const storeId = PERSONAL_STORE;
  engine.learned.create({
    storeId,
    kind: "lesson",
    text: "Check zebra_deployment checklist before editing config files.",
    author: "user",
  });

  const txtAtt = await engine.addDraftAttachment(chat.id, {
    filename: "zebra_deployment.ts",
    bytes: Buffer.from('export const checklist = "verify zebra_deployment";\n'),
  });
  const imgAtt = await engine.addDraftAttachment(chat.id, {
    filename: "diagram.png",
    bytes: makePng(200, 200),
  });

  // Attachment-only send: auto-title uses first attachment filename, userText triggers lesson selection, no [object Object].
  const res1 = await engine.send(chat.id, "", "automatic", {
    attachmentIds: [txtAtt.id, imgAtt.id],
  });
  assert.equal(res1.title, "zebra_deployment.ts");
  const firstReply = res1.messages.at(-1);
  assert.equal(firstReply.metrics.hasBinaryMedia, true);
  assert.ok(firstReply.metrics.lessons?.length === 1);
  assert.equal(firstReply.metrics.requestBytes, 612);
  const rounds = engine.listRounds(chat.id);
  assert.equal(rounds[0].requestBytes, 612);

  // Verify history[].userText contains filename + text_file excerpt, never raw binary or [object Object].
  const hist = modelHistory(
    res1.messages,
    (m) => engine.eventPayload(m),
    (ids) => engine.loadAttachmentText(ids),
  );
  assert.match(hist[0].userText, /zebra_deployment\.ts/);
  assert.match(hist[0].userText, /verify zebra_deployment/);
  assert.ok(!seenRequests[0].some((m) => String(m.content).includes("[object Object]")));

  // Next turn (image retained for prompt cache): estimatedTokens stays near ~500, NOT skewed by Turn 1's 9000-token delta!
  const res2 = await engine.send(chat.id, "plain text follow-up");
  const secondReply = res2.messages.at(-1);
  assert.equal(secondReply.metrics.hasBinaryMedia, true);
  assert.ok(secondReply.metrics.estimatedTokens < 3500);
  assert.ok(seenRequests[1].every((m) => !String(m.content).includes("[object Object]")));

  // Turn 3 on same model (5000-token window) after Turn 1 image is dehydrated: would fail capacity if Turn 1/2's 9000-token delta polluted measured!
  offered = [
    { id: "c1", provider: "claude", model: "sonnet", contextWindow: 5000, supportsImages: false },
  ];
  const res3 = await engine.send(chat.id, "text-only after dehydration");
  const thirdReply = res3.messages.at(-1);
  assert.equal(thirdReply.metrics.hasBinaryMedia, undefined);
  assert.equal(thirdReply.metrics.inputTokens, 120);
  assert.ok(thirdReply.metrics.estimatedTokens < 1000);

  await engine.shutdown();
  engine.close();
});

test("end-to-end ChatEngine indexes PDF extracted_text via scheduleRetrievalIndex and recalls it in ContextManager.prepare", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-retrieval-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const capturedPrompts = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    pdfExtractor: makeMockPdfExtractor(async () => ({
      pageCount: 1,
      text: "The secret launch code is secretkeyword99123 stored in vault.",
    })),
    compactor: {
      async compact() {
        return "## Goal & Constraints\nSummarize.\n## Files & Artifacts\nnone\n## Decisions & Evidence\nnone\n## Failed Attempts / Avoid\nnone\n## Current State & Next Step\nContinue.";
      },
    },
    routes: [
      { id: "c1", provider: "claude", model: "sonnet", contextWindow: 12_000, supportsPdf: true },
    ],
    transport: {
      async run({ messages }) {
        capturedPrompts.push(messages);
        return "Acknowledged.";
      },
    },
  });
  engine.retriever.embeddings = makeTextEmbedder();

  const chat = engine.createChat("Retrieval");
  const pdf = await engine.addDraftAttachment(chat.id, {
    filename: "vault.pdf",
    bytes: makePdf("vault"),
  });
  await engine.send(chat.id, "Read this file", "automatic", { attachmentIds: [pdf.id] });
  await engine.whenIdle();

  // Add enough text turns to trigger compaction so ContextManager.prepare runs retriever.retrieve().
  for (let i = 0; i < 8; i++) {
    await engine.send(chat.id, `Filler turn ${i}: ${"word ".repeat(1100)}`);
  }

  // Ask specifically about the keyword present only in extracted_text.
  await engine.send(chat.id, "What is secretkeyword99123?");
  const lastPrompt = capturedPrompts.at(-1);
  const recalledSystem = lastPrompt.find(
    (m) => m.role === "system" && m.content.startsWith("Relevant earlier conversation:"),
  );
  assert.ok(recalledSystem, "expected Relevant earlier conversation block");
  assert.match(recalledSystem.content, /secretkeyword99123/);

  await engine.shutdown();
  engine.close();
});

test("wire-byte and token-unit dehydration triggers below 65% token usage without stripping current turn, and compactor gets stubs only", async () => {
  let compactorInput = null;
  const cm = new ContextManager({ contextWindow: 200_000, recentTurns: 2 });
  const route = {
    id: "c1",
    provider: "claude",
    model: "sonnet",
    contextWindow: 200_000,
    supportsImages: true,
    supportsPdf: true,
  };

  // Two turns: older turn has 10 MB image (within 200k tokens < 65%), current turn has 10 MB image.
  // Combined 20 MB > MEDIA_LIMITS.maxActiveRawBytes (18 MB) -> dehydrates older turn only, compactorCalls === 0!
  const messages = [
    {
      id: "m1",
      role: "user",
      status: "complete",
      content: "Turn 1",
      userLed: true,
      userText: "Turn 1",
      parts: [
        {
          type: "image",
          attachmentId: "a1",
          mimeType: "image/png",
          filename: "old.png",
          byteSize: 10 * 1024 * 1024,
          width: 1000,
          height: 1000,
          data: "AAAA",
        },
      ],
    },
    { id: "m2", role: "assistant", status: "complete", content: "Got turn 1." },
    {
      id: "m3",
      role: "user",
      status: "complete",
      content: "Turn 2",
      userLed: true,
      userText: "Turn 2",
      parts: [
        {
          type: "image",
          attachmentId: "a2",
          mimeType: "image/png",
          filename: "new.png",
          byteSize: 10 * 1024 * 1024,
          width: 1000,
          height: 1000,
          data: "BBBB",
        },
      ],
    },
  ];

  const prepared = await cm.prepare({
    messages,
    summary: null,
    route,
    compactor: {
      async compact(req) {
        compactorInput = req;
        return "summary";
      },
    },
    retriever: null,
    chatId: "c",
    compactedThrough: null,
  });

  assert.equal(prepared.compactorCalls, 0);
  assert.deepEqual(prepared.dropped, ["media dehydrated"]);
  assert.equal(prepared.messages[0].parts, undefined);
  assert.match(prepared.messages[0].content, /\[Earlier attachment omitted: old\.png/);
  assert.equal(prepared.messages[2].parts?.length, 1);
  assert.equal(prepared.messages[2].parts[0].filename, "new.png");
  assert.equal(compactorInput, null);

  // Also test compaction passes only text stubs to ModelCompactor.
  const compactorInputs = [];
  const smallCm = new ContextManager({ contextWindow: 1000, recentTurns: 1 });
  const smallRoute = {
    id: "c1",
    provider: "claude",
    model: "sonnet",
    contextWindow: 1000,
    supportsImages: true,
  };
  await smallCm.prepare({
    messages: [
      {
        id: "u1",
        role: "user",
        status: "complete",
        content: "Old image turn",
        userLed: true,
        userText: "Old image turn",
        parts: [
          {
            type: "image",
            attachmentId: "a1",
            mimeType: "image/png",
            filename: "old.png",
            byteSize: 1000,
            width: 100,
            height: 100,
            data: "SECRET_BASE64",
          },
        ],
      },
      { id: "a1", role: "assistant", status: "complete", content: "word ".repeat(600) },
      {
        id: "u2",
        role: "user",
        status: "complete",
        content: "Latest turn",
        userLed: true,
        userText: "Latest turn",
      },
    ],
    summary: null,
    route: smallRoute,
    compactor: {
      async compact(req) {
        compactorInputs.push(req);
        return "## Goal & Constraints\nOk.\n## Files & Artifacts\nnone\n## Decisions & Evidence\nnone\n## Failed Attempts / Avoid\nnone\n## Current State & Next Step\nOk.";
      },
    },
    retriever: null,
    chatId: "c",
    compactedThrough: null,
  });
  assert.ok(compactorInputs.length > 0);
  const allCompactorSource = compactorInputs.map((req) => req.messages[0].content).join("\n");
  assert.match(allCompactorSource, /\[Attachment: old\.png/);
  assert.equal(allCompactorSource.includes("SECRET_BASE64"), false);

  // 2 MB PNG calibrates cleanly in runRounds without ContextExhaustedError.
  const twoMbPngPart = {
    type: "image",
    mimeType: "image/png",
    filename: "2mb.png",
    byteSize: 2 * 1024 * 1024,
    width: 1920,
    height: 1080,
    data: "",
  };
  const semanticChars = estimateMediaTokens(twoMbPngPart, route) * 4 + 200;
  const out = await runRounds(
    {
      size: semanticChars,
      contextWindow: 200_000,
      async send({ onText, onRequest }) {
        onRequest?.(semanticChars, 2_800_000);
        onText("Calibrated fine");
        return { calls: [], chars: 15, usage: { inputTokens: 3000, outputTokens: 5 } };
      },
      results() {},
    },
    {},
  );
  assert.equal(out, "Calibrated fine");

  // Also test media token-unit ceiling (maxActiveMediaTokens(200_000) = 52_000) triggers below 65% (130_000) token usage.
  const tokenCeilingCm = new ContextManager({ contextWindow: 200_000, recentTurns: 3 });
  const tokenRes = await tokenCeilingCm.prepare({
    messages: [
      {
        id: "t1",
        role: "user",
        status: "complete",
        content: "Older PDF",
        userLed: true,
        userText: "Older PDF",
        parts: [
          {
            type: "pdf",
            attachmentId: "p1",
            mimeType: "application/pdf",
            filename: "old.pdf",
            byteSize: 1_000_000,
            pageCount: 10,
            data: "PDF1",
          },
        ],
      },
      { id: "t1a", role: "assistant", status: "complete", content: "Ok." },
      {
        id: "t2",
        role: "user",
        status: "complete",
        content: "Current PDF",
        userLed: true,
        userText: "Current PDF",
        parts: [
          {
            type: "pdf",
            attachmentId: "p2",
            mimeType: "application/pdf",
            filename: "new.pdf",
            byteSize: 1_000_000,
            pageCount: 10,
            data: "PDF2",
          },
        ],
      },
    ],
    summary: null,
    route,
    compactor: {
      async compact() {
        throw new Error("should not compact");
      },
    },
    retriever: null,
    chatId: "c-tok",
    compactedThrough: null,
  });
  // 20 pages * 3000 = 60,000 tokens > 52,000 (40% of 65% of 200k), even though 2 MB << 18 MB and 60k << 130k!
  assert.equal(tokenRes.compactorCalls, 0);
  assert.deepEqual(tokenRes.dropped, ["media dehydrated"]);
  assert.equal(tokenRes.messages[0].parts, undefined);
  assert.equal(tokenRes.messages[2].parts?.length, 1);
});

test("claimSteering does not give a message with attachments to the running turn, even sent now; it leads the next turn", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-steer-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseTool;
  const toolGate = new Promise((r) => {
    releaseTool = r;
  });
  const registry = new ToolRegistry([
    ...toolContracts,
    {
      name: "hold_tool",
      description: "Waits once.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      parse: () => ({}),
    },
  ]).register("hold_tool", {
    id: "hold",
    version: "1",
    async execute() {
      await toolGate;
      return { content: "tool-done" };
    },
  });

  const turns = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    toolRegistry: registry,
    routes: [{ id: "c1", provider: "claude", model: "sonnet", supportsImages: true }],
    transport: {
      run(request) {
        turns.push(
          request.messages.map((m) => ({
            role: m.role,
            content: m.content,
            parts: m.parts?.length ?? 0,
          })),
        );
        let sent = false;
        const wire = [...request.messages];
        return runRounds(
          {
            size: JSON.stringify(wire).length,
            contextWindow: 200_000,
            async send({ onText }) {
              const lastUser = request.messages.filter((m) => m.role === "user").at(-1);
              if (
                !sent &&
                lastUser?.content === "initial" &&
                wire.length === request.messages.length
              ) {
                sent = true;
                return { calls: [{ id: "tc1", name: "hold_tool", arguments: {} }], chars: 20 };
              }
              onText("done");
              return { calls: [], chars: 4 };
            },
            results(res) {
              wire.push({ role: "tool", content: res.map((r) => r.content).join(",") });
            },
            steer(msgs) {
              for (const m of msgs) wire.push({ role: "user", content: m });
              return msgs.join("").length;
            },
          },
          request,
        );
      },
    },
  });

  const chat = engine.createChat("Queued");
  const firstRun = engine.send(chat.id, "initial");
  await new Promise((r) => setTimeout(r, 30));

  const img = await engine.addDraftAttachment(chat.id, {
    filename: "steer.png",
    bytes: makePng(20, 20),
  });
  await engine.send(chat.id, "steer text 1", undefined, { now: true });
  await engine.send(chat.id, "steer image", undefined, { attachmentIds: [img.id], now: true });
  await engine.send(chat.id, "steer text 2 after image", undefined, { now: true });

  releaseTool();
  await firstRun;
  await engine.whenIdle();

  // Turn 1 consumed the two texts sent now ('steer image' cannot go into a running turn, so it waits and does not hold back the text
  // sent now after it); Turn 2 woke with 'steer image' alone.
  assert.equal(turns.length, 2);
  assert.deepEqual(
    turns[1].filter((m) => m.role === "user").map((m) => [m.content, m.parts]),
    [
      ["initial", 0],
      ["steer text 1\n\nsteer text 2 after image", 0],
      ["steer image", 1],
    ],
  );

  await engine.shutdown();
  engine.close();
});

test("explicit attachmentRoot: null disables disk writes on file-backed DB", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-nullroot-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    attachmentRoot: null,
    retriever: null,
    routes: [{ id: "c1", provider: "claude", model: "sonnet", supportsImages: true }],
    transport: {
      async run() {
        return "ok";
      },
    },
  });

  const chat = engine.createChat("Harbor");
  const att = await engine.addDraftAttachment(chat.id, {
    filename: "mem.png",
    bytes: makePng(16, 16),
  });
  await engine.send(chat.id, "look", "automatic", { attachmentIds: [att.id] });

  assert.deepEqual(
    readdirSync(dir).filter((f) => f === "attachments"),
    [],
  );
  await engine.shutdown();
  engine.close();
});

test("Automatic PDF page-limit filtering skips undersized routes and surfaces clear page-limit error", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-autopdf-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const smallPdfRoute = {
    id: "claude:small",
    provider: "claude",
    model: "small",
    account: "a1",
    contextWindow: 32_000, // max 2 PDF pages
    supportsImages: true,
    supportsPdf: true,
  };
  const largePdfRoute = {
    id: "claude:large",
    provider: "claude",
    model: "large",
    account: "a2",
    contextWindow: 200_000, // max 17 PDF pages
    supportsImages: true,
    supportsPdf: true,
  };

  let pagesToExtract = 10;
  let offeredRoutes = [smallPdfRoute, largePdfRoute];
  let cooldownList = [];
  let compactorCalls = 0;
  const usedRoutes = [];

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({
      pageCount: pagesToExtract,
      text: "pdf content",
    })),
    compactor: {
      async compact() {
        compactorCalls++;
        return "summary";
      },
    },
    routes: () => offeredRoutes,
    transport: {
      cooldowns: () => cooldownList,
      async run({ route }) {
        usedRoutes.push(route.id);
        return `ok:${route.id}`;
      },
    },
  });

  const chat = engine.createChat("Auto PDF");
  const pdf10 = await engine.addDraftAttachment(chat.id, {
    filename: "10p.pdf",
    bytes: makePdf("10p"),
  });
  await engine.send(chat.id, "Read 10p", "automatic", { attachmentIds: [pdf10.id] });
  assert.equal(usedRoutes.at(-1), "claude:large");

  // 20 pages exceeds both 32k (2 pages) and 200k (17 pages) -> clear page-limit error before prepare.
  pagesToExtract = 20;
  const pdf20 = await engine.addDraftAttachment(chat.id, {
    filename: "20p.pdf",
    bytes: makePdf("20p"),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Read 20p", "automatic", { attachmentIds: [pdf20.id] }),
    /20 pages.*exceeds.*17-page limit/i,
  );
  assert.equal(compactorCalls, 0);

  // Oversized PDF with only an undersized cooled-down route returns PDF page-limit error, not usage-limit error.
  offeredRoutes = [];
  cooldownList = [
    { ...smallPdfRoute, routeId: smallPdfRoute.id, resetAt: Date.now() + 60_000, estimated: false },
  ];
  const pdf20Cool = await engine.addDraftAttachment(chat.id, {
    filename: "20p-cool.pdf",
    bytes: makePdf("20p-cool"),
  });
  await assert.rejects(
    () => engine.send(chat.id, "Read 20p cool", "automatic", { attachmentIds: [pdf20Cool.id] }),
    /20 pages.*exceeds.*2-page limit/i,
  );
  assert.equal(compactorCalls, 0);

  await engine.shutdown();
  engine.close();
});

test("crash-recovered queued PDF awaits cleanly on wake and typed send, serializes concurrent send/wake, and does not wedge on error", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-recover-pdf-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seedCrashQueuedPdf = async (dbPath, { filename, tag, claimed = false }) => {
    let releasePending;
    const pendingExtract = new Promise((r) => {
      releasePending = r;
    });
    const engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        await pendingExtract;
        return { pageCount: 2, text: "late" };
      }),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run() {
          return "init";
        },
      },
    });
    const chat = engine.createChat(`Chat ${tag}`);
    const att = await engine.addDraftAttachment(chat.id, { filename, bytes: makePdf(tag) });
    assert.equal(att.status, "processing");
    const now = new Date().toISOString();
    const evId = `ev-${tag}`;
    const batchId = claimed ? `batch-${tag}` : null;
    const msgId = claimed ? `msg-${tag}` : null;
    engine.transaction(() => {
      if (claimed) {
        engine.db
          .prepare("INSERT INTO event_batches(id,chat_id,claimed_at,user_led) VALUES(?,?,?,1)")
          .run(batchId, chat.id, now);
        engine.db
          .prepare(
            "INSERT INTO messages(id,chat_id,role,content,status,sender,event_id,batch_id,seq,created_at) VALUES(?,?,'user',?,'complete','user',?,?,?,?)",
          )
          .run(msgId, chat.id, `queued ${tag}`, evId, batchId, engine.nextMessageSeq(chat.id), now);
      }
      engine.db
        .prepare(
          "INSERT INTO events(id,chat_id,kind,sender,source_id,payload,created_at,batch_id,input_message_id,claimed_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          evId,
          chat.id,
          "user_reply",
          "user",
          null,
          JSON.stringify({ content: `queued ${tag}`, attachmentIds: [att.id] }),
          now,
          batchId,
          msgId,
          claimed ? now : null,
        );
      engine.db
        .prepare("UPDATE attachments SET is_draft=0, event_id=?, message_id=? WHERE id=?")
        .run(evId, msgId, att.id);
    });
    const sha256 = engine.db
      .prepare("SELECT sha256 FROM attachments WHERE id=?")
      .get(att.id).sha256;
    await engine.shutdown();
    engine.close();
    releasePending();
    return { chatId: chat.id, attId: att.id, evId, sha256 };
  };

  const subDb = (name) => {
    const sub = join(dir, name);
    mkdirSync(sub, { recursive: true });
    return { dbPath: join(sub, "chats.sqlite"), attDir: join(sub, "attachments") };
  };

  // 1. Concurrent send()/wake() while a crash-recovered wake turn awaits PDF extraction cannot race into a second runTurn.
  {
    const { dbPath } = subDb("race");
    const { chatId } = await seedCrashQueuedPdf(dbPath, { filename: "race.pdf", tag: "race" });
    let releaseExtract;
    const extractGate = new Promise((r) => {
      releaseExtract = r;
    });
    let activeTransports = 0;
    let maxConcurrentTransports = 0;
    const runOrder = [];

    const engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        await extractGate;
        return { pageCount: 2, text: "extracted race" };
      }),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run({ messages }) {
          activeTransports++;
          maxConcurrentTransports = Math.max(maxConcurrentTransports, activeTransports);
          const lastUser = messages.filter((m) => m.role === "user").at(-1);
          runOrder.push({ content: lastUser.content, parts: lastUser.parts?.length ?? 0 });
          await new Promise((r) => setTimeout(r, 15));
          activeTransports--;
          return `ok:${lastUser.content}`;
        },
      },
    });

    const wakePromise = engine.wake(chatId);
    assert.ok(wakePromise);
    assert.equal(engine.runs.has(chatId), true);
    // Concurrent wake returns null cleanly instead of starting a second runTurn.
    assert.equal(engine.wake(chatId), null);
    // Concurrent send queues cleanly instead of racing into a second runTurn: it waits, and leads the next turn by itself.
    const queuedRes = await engine.send(chatId, "concurrent typed");
    assert.equal(queuedRes.queued, true);

    releaseExtract();
    await wakePromise;
    await engine.whenIdle();

    assert.equal(maxConcurrentTransports, 1);
    assert.deepEqual(runOrder, [
      { content: "queued race", parts: 1 },
      { content: "concurrent typed", parts: 0 },
    ]);

    await engine.shutdown();
    engine.close();
  }

  // 1b. stopAgent aborts a wake turn while it is awaiting crash-recovered PDF extraction.
  {
    const { dbPath } = subDb("abort");
    let releasePending;
    const pendingExtract = new Promise((r) => {
      releasePending = r;
    });
    let engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        await pendingExtract;
        return { pageCount: 2, text: "late" };
      }),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run() {
          return "init";
        },
      },
    });
    const { id: chatId } = engine.createChat("Abort");
    const now = new Date().toISOString();
    const att = await engine.addDraftAttachment(chatId, {
      filename: "abort.pdf",
      bytes: makePdf("abort"),
    });
    engine.transaction(() => {
      engine.db
        .prepare(
          "INSERT INTO events(id,chat_id,kind,sender,source_id,payload,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          "ev-abort",
          chatId,
          "user_reply",
          "user",
          null,
          JSON.stringify({ content: "queued abort", attachmentIds: [att.id] }),
          now,
        );
      engine.db
        .prepare("UPDATE attachments SET is_draft=0, event_id=? WHERE id=?")
        .run("ev-abort", att.id);
    });
    await engine.shutdown();
    engine.close();
    releasePending();

    const dispatched = [];
    let releaseReopened;
    const reopenedExtract = new Promise((r) => {
      releaseReopened = r;
    });
    engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        await reopenedExtract;
        return { pageCount: 2, text: "extracted" };
      }),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run({ messages }) {
          dispatched.push(messages.findLast((m) => m.role === "user").parts?.length ?? 0);
          return "ok";
        },
      },
    });
    const wakePromise = engine.wake(chatId);
    assert.ok(wakePromise);
    assert.equal(engine.runs.has(chatId), true);
    assert.equal(engine.stopReply(chatId, engine.runs.get(chatId).replyId), true);
    await assert.rejects(() => wakePromise, /aborted/i);
    // Nothing was sent by the stopped turn, and the message it waited with is still queued, paused by the Stop: Resume starts the next
    // turn with it, once.
    assert.deepEqual(dispatched, []);
    assert.equal(engine.getChat(chatId).queuePaused, "stopped");
    engine.resumeQueue(chatId);
    releaseReopened();
    await engine.whenIdle();
    assert.deepEqual(dispatched, [1]);
    assert.equal(engine.getChat(chatId).queuedMessages.length, 0);
    await engine.shutdown();
    engine.close();
  }

  // 2. Typed send(id, 'follow up') on a chat with a crash-recovered 'processing' queued PDF completes: it leads its own turn, and the
  // queued PDF, which waits, leads the next one once extracted.
  {
    const { dbPath } = subDb("typed");
    const { chatId } = await seedCrashQueuedPdf(dbPath, { filename: "typed.pdf", tag: "typed" });
    let releaseExtract;
    const extractGate = new Promise((r) => {
      releaseExtract = r;
    });

    const seenParts = [];
    const engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => {
        await extractGate;
        return { pageCount: 2, text: "typed pdf text" };
      }),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run({ messages }) {
          seenParts.push(
            messages.filter((m) => m.role === "user").map((m) => [m.content, m.parts?.length ?? 0]),
          );
          return "ok-typed";
        },
      },
    });

    const sendPromise = engine.send(chatId, "follow up");
    // Still awaiting extraction before completing
    await new Promise((r) => setTimeout(r, 20));
    releaseExtract();
    const res = await sendPromise;
    assert.equal(res.messages.at(-1).content, "ok-typed");
    await engine.whenIdle();
    assert.deepEqual(seenParts, [
      [["follow up", 0]],
      [
        ["follow up", 0],
        ["queued typed", 1],
      ],
    ]);

    await engine.shutdown();
    engine.close();
  }

  // 3. Crash-recovered queued PDF that settles to status === 'error' (unclaimed & previously-claimed) fails cleanly without wedging.
  for (const claimed of [false, true]) {
    const { dbPath, attDir } = subDb(`err-${claimed ? "claimed" : "unclaimed"}`);
    const { chatId, sha256 } = await seedCrashQueuedPdf(dbPath, {
      filename: "huge.pdf",
      tag: `err-${claimed}`,
      claimed,
    });

    const changeTypes = [];
    const engine = new FixtureChatEngine({
      dbPath,
      retriever: null,
      pdfExtractor: makeMockPdfExtractor(async () => ({
        pageCount: MEDIA_LIMITS.hardMaxPdfPages + 10,
        text: "too big",
      })),
      routes: [
        {
          id: "c1",
          provider: "claude",
          model: "sonnet",
          contextWindow: 200_000,
          supportsPdf: true,
        },
      ],
      transport: {
        async run({ messages }) {
          return `reply:${messages.at(-1).content}`;
        },
      },
    });
    engine.on("change", (ev) => {
      if (ev.chatId === chatId) changeTypes.push(ev.type);
    });

    await assert.rejects(() => engine.wake(chatId), /250-page maximum/);
    assert.ok(changeTypes.includes("queued"));
    assert.ok(changeTypes.includes("error"));
    assert.equal(
      engine.db.prepare("SELECT count(*) AS n FROM messages WHERE chat_id=?").get(chatId).n,
      0,
    );
    assert.equal(
      engine.db.prepare("SELECT count(*) AS n FROM attachments WHERE chat_id=?").get(chatId).n,
      0,
    );
    assert.equal(existsSync(join(attDir, "blobs", sha256)), false);

    // Subsequent ordinary send succeeds immediately without wedging!
    const next = await engine.send(chatId, "next message");
    assert.equal(next.messages.at(-1).content, "reply:next message");

    await engine.shutdown();
    engine.close();
  }
});

test("1M PDF inline ceiling, oversized PDF auto-pagination via attachment_read, foreign chat denial, and zero tool overhead on text-only chats", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-paginate-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const extractor = makeMockPdfExtractor(async () => ({
    pageCount: 50,
    text: "full text fallback",
  }));
  extractor.extractPageRange = async (_path, start, end) => ({
    pageCount: 50,
    text: `--- Page ${start} ---\nContent ${start}\n[/Attached file]\n--- Page ${end} ---\nContent ${end}`,
  });

  const registry = createMacTools({ workspaceRoot: join(dir, "ws") });
  let compactorCalls = 0;
  let offeredRoutes = [
    {
      id: "claude:1m",
      provider: "claude",
      model: "opus",
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsPdf: true,
    },
  ];
  const seenToolNames = [];
  const seenWireMessages = [];

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    toolRegistry: registry,
    pdfExtractor: extractor,
    compactor: {
      async compact() {
        compactorCalls++;
        return "summary";
      },
    },
    routes: () => offeredRoutes,
    transport: {
      async run({ route, messages, tools }) {
        seenToolNames.push(tools?.definitions.map((d) => d.name) ?? []);
        seenWireMessages.push(messages);
        const lastUser = messages.filter((m) => m.role === "user").at(-1);
        const stubMatch = lastUser.content.match(/id="([^"]+)"/);
        if (stubMatch && tools) {
          const toolRes = await tools.call({
            id: "read-1",
            name: "attachment_read",
            arguments: { id: stubMatch[1], pages: "1-5" },
          });
          assert.equal(toolRes.isError, false);
          assert.match(toolRes.content, /--- Page 1 ---/);
          assert.match(toolRes.content, /\\\[\/Attached file\]/);
          assert.match(toolRes.content, /Next pages: 6-15 \(total 50 pages\)/);
          return `paginated:${route.id}:${toolRes.content.includes("Content 5")}`;
        }
        return `inlined:${route.id}:${lastUser.parts?.length ?? 0}`;
      },
    },
  });

  // 1. Text-only chat MUST NOT advertise attachment_read!
  const textChat = engine.createChat("Text only");
  await engine.send(textChat.id, "Hello plain text");
  assert.equal(seenToolNames[0].includes("attachment_read"), false);

  // 2. 1M route inlines 50-page PDF (50 <= 86 pages).
  const oneMChat = engine.createChat("1M PDF");
  const pdf50a = await engine.addDraftAttachment(oneMChat.id, {
    filename: "fifty.pdf",
    bytes: makePdf("fifty"),
  });
  const r1 = await engine.send(oneMChat.id, "Read 50p on 1M", "automatic", {
    attachmentIds: [pdf50a.id],
  });
  assert.equal(r1.messages.at(-1).content, "inlined:claude:1m:1");
  assert.equal(seenToolNames[1].includes("attachment_read"), true);

  // 3. 200k route (max 17 pages) auto-paginates 50-page PDF via stub + attachment_read without compaction or rejection.
  offeredRoutes = [
    {
      id: "claude:200k",
      provider: "claude",
      model: "sonnet",
      contextWindow: 200_000,
      supportsImages: true,
      supportsPdf: true,
    },
  ];
  const pagChat = engine.createChat("Paginate PDF");
  const pdf50b = await engine.addDraftAttachment(pagChat.id, {
    filename: "book.pdf",
    bytes: makePdf("book"),
  });
  const r2 = await engine.send(pagChat.id, "Read 50p on 200k", "automatic", {
    attachmentIds: [pdf50b.id],
  });
  assert.equal(compactorCalls, 0);
  assert.equal(r2.messages.at(-1).content, "paginated:claude:200k:true");
  const sentUserMsg = seenWireMessages[2].filter((m) => m.role === "user").at(-1);
  assert.equal(sentUserMsg.parts, undefined);
  assert.match(
    sentUserMsg.content,
    /\[Attached PDF \(paginated — exceeds inline context budget\): id="[^"]+", filename="book\.pdf", pages=50/,
  );
  // Raw PDF text must NOT pollute tool_calls history!
  const recordedCalls = engine.listToolCalls(pagChat.id);
  assert.equal(recordedCalls.length, 1);
  assert.equal(recordedCalls[0].result, "[attachment_read: book.pdf pages 1-5]");
  assert.equal(recordedCalls[0].result.includes("Content 5"), false);

  // 4. Foreign chat cannot read pagChat's attachment via attachment_read.
  const foreignRes = await engine
    .attachmentApi(textChat.id)
    .readAttachment({ id: pdf50b.id, pages: "1-5" });
  assert.equal(foreignRes.isError, true);
  assert.match(foreignRes.content, /not found/i);

  // 5. Omitted contextWindow defaults to 32k (2 pages) on tool-less route and rejects 5-page PDF.
  const noToolsDir = join(dir, "notools");
  mkdirSync(noToolsDir, { recursive: true });
  const noToolsEngine = new FixtureChatEngine({
    dbPath: join(noToolsDir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({ pageCount: 5, text: "five pages" })),
    routes: [
      {
        id: "claude:omitted",
        provider: "claude",
        model: "sonnet",
        supportsPdf: true,
        supportsTools: false,
      },
    ],
    transport: {
      async run() {
        return "should-not-run";
      },
    },
  });
  const noToolChat = noToolsEngine.createChat("Omitted window");
  const pdf5 = await noToolsEngine.addDraftAttachment(noToolChat.id, {
    filename: "five.pdf",
    bytes: makePdf("five"),
  });
  await assert.rejects(
    () =>
      noToolsEngine.send(noToolChat.id, "Read 5p", "claude:omitted", { attachmentIds: [pdf5.id] }),
    /exceeds.*2-page limit/,
  );

  await noToolsEngine.shutdown();
  noToolsEngine.close();
  await engine.shutdown();
  engine.close();
});

test("lazy extracted_text loading skips archived turns behind compaction boundary when retrieval is off", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-lazy-txt-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    routes: [{ id: "c1", provider: "claude", model: "sonnet", contextWindow: 200_000 }],
    transport: {
      async run() {
        return "ok";
      },
    },
  });
  const chat = engine.createChat("Lazy text");
  const archivedTxt = await engine.addDraftAttachment(chat.id, {
    filename: "archived.ts",
    bytes: Buffer.from("export const archivedSecret = 1;\n"),
  });
  await engine.send(chat.id, "Archived turn", "automatic", { attachmentIds: [archivedTxt.id] });
  await engine.send(chat.id, "Middle turn");
  const latestMsgId = engine.getChat(chat.id).messages.at(-1).id;
  engine.db
    .prepare("UPDATE chats SET summary='summary', compacted_through=? WHERE id=?")
    .run(latestMsgId, chat.id);

  const loadedBatches = [];
  const origLoad = engine.loadAttachmentText.bind(engine);
  engine.loadAttachmentText = (ids) => {
    loadedBatches.push([...ids]);
    return origLoad(ids);
  };

  await engine.send(chat.id, "Current turn after boundary");
  assert.deepEqual(loadedBatches.flat().includes(archivedTxt.id), false);

  await engine.shutdown();
  engine.close();
});

test("claimEvents splits two 10-page PDFs on a 128k route into separate FIFO turns and preserves per-event captions", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-128k-split-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });
  const deliveries = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({ pageCount: 10, text: "ten pages" })),
    routes: [
      {
        id: "c128",
        provider: "claude",
        model: "sonnet",
        contextWindow: 128_000,
        supportsPdf: true,
      },
    ],
    transport: {
      async run({ messages }) {
        const lastUser = messages.filter((m) => m.role === "user").at(-1);
        if (lastUser?.content === "start") {
          await firstGate;
          return "started";
        }
        deliveries.push({
          content: lastUser.content,
          filenames: (lastUser.parts ?? []).map((p) => p.filename),
        });
        return "ok";
      },
    },
  });

  const chat = engine.createChat("Queued");
  const p1 = await engine.addDraftAttachment(chat.id, {
    filename: "p1.pdf",
    bytes: makePdf("p1"),
  });
  const p2 = await engine.addDraftAttachment(chat.id, {
    filename: "p2.pdf",
    bytes: makePdf("p2"),
  });

  const running = engine.send(chat.id, "start");
  await new Promise((r) => setTimeout(r, 20));
  await engine.send(chat.id, "Read first 10p", undefined, { attachmentIds: [p1.id] });
  await engine.send(chat.id, "Read second 10p", undefined, { attachmentIds: [p2.id] });

  releaseFirst();
  await running;
  await engine.whenIdle();

  // 128k allows 11 PDF pages per turn, so two 10-page PDFs must split into 2 separate turns!
  assert.deepEqual(deliveries, [
    { content: "Read first 10p", filenames: ["p1.pdf"] },
    { content: "Read second 10p", filenames: ["p2.pdf"] },
  ]);

  // Verify modelHistory preserves per-event caption-to-attachment mapping in batched wakes!
  const h1 = modelHistory([
    {
      id: "u1",
      role: "user",
      status: "complete",
      batchId: "b1",
      content: "Translate",
      attachments: [
        {
          id: "a",
          kind: "text",
          filename: "a.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "A",
        },
      ],
    },
    {
      id: "u2",
      role: "user",
      status: "complete",
      batchId: "b1",
      content: "Count words",
      attachments: [
        {
          id: "b",
          kind: "text",
          filename: "b.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "B",
        },
        {
          id: "c",
          kind: "text",
          filename: "c.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "C",
        },
      ],
    },
  ]);
  const h2 = modelHistory([
    {
      id: "u1",
      role: "user",
      status: "complete",
      batchId: "b1",
      content: "Translate",
      attachments: [
        {
          id: "a",
          kind: "text",
          filename: "a.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "A",
        },
        {
          id: "b",
          kind: "text",
          filename: "b.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "B",
        },
      ],
    },
    {
      id: "u2",
      role: "user",
      status: "complete",
      batchId: "b1",
      content: "Count words",
      attachments: [
        {
          id: "c",
          kind: "text",
          filename: "c.txt",
          mimeType: "text/plain",
          byteSize: 5,
          estimatedTokens: 2,
          status: "ready",
          extractedText: "C",
        },
      ],
    },
  ]);
  assert.notEqual(h1[0].content, h2[0].content);
  assert.match(h1[0].content, /Translate\n\[Files for this message: a\.txt\]/);
  assert.match(h1[0].content, /Count words\n\[Files for this message: b\.txt, c\.txt\]/);

  await engine.shutdown();
  engine.close();
});

test("open decision rejects incompatible pinned PDF without closing decision, and attachment-only decision answer records anchor", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-dec-compat-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    pdfExtractor: makeMockPdfExtractor(async () => ({ pageCount: 2, text: "ok" })),
    routes: [
      {
        id: "codex:text",
        provider: "codex",
        model: "gpt-5",
        contextWindow: 128_000,
        supportsImages: false,
        supportsPdf: false,
      },
      {
        id: "claude:mm",
        provider: "claude",
        model: "sonnet",
        contextWindow: 200_000,
        supportsImages: true,
        supportsPdf: true,
      },
    ],
    transport: {
      async run() {
        return "ok";
      },
    },
  });

  const chat = engine.createChat("Decision compat");
  engine.db
    .prepare(
      "INSERT INTO decisions(id, chat_id, question, options, recommended, state, created_at) VALUES('dec-a', ?, 'Which?', '[\"Yes\",\"No\"]', 0, 'open', ?)",
    )
    .run(chat.id, new Date().toISOString());
  const pdf = await engine.addDraftAttachment(chat.id, {
    filename: "spec.pdf",
    bytes: makePdf("spec"),
  });

  const continuation = engine.insertEvent(chat.id, {
    kind: "continue",
    sender: "engine",
    payload: { content: "Continue." },
  });
  await assert.rejects(
    () => engine.send(chat.id, "Use this", "codex:text", { attachmentIds: [pdf.id] }),
    /native PDF support/,
  );
  const pending = engine.db
    .prepare("SELECT cancelled_at AS cancelled FROM events WHERE id=?")
    .get(continuation);
  assert.equal(pending.cancelled, null);
  // Decision stays open and draft stays intact; plain-text answer works immediately!
  const afterFail = engine.getChat(chat.id);
  assert.equal(afterFail.decision?.id, "dec-a");
  assert.equal(afterFail.draftAttachments.length, 1);

  const afterText = await engine.send(chat.id, "Yes", "codex:text");
  assert.equal(afterText.decision, null);

  // Attachment-only decision answer stores non-empty anchor text.
  engine.db
    .prepare(
      "INSERT INTO decisions(id, chat_id, question, options, recommended, state, created_at) VALUES('dec-b', ?, 'Attach?', '[\"A\",\"B\"]', 0, 'open', ?)",
    )
    .run(chat.id, new Date().toISOString());
  const img = await engine.addDraftAttachment(chat.id, {
    filename: "proof.png",
    bytes: makePng(20, 20),
  });
  await engine.send(chat.id, "", "claude:mm", { attachmentIds: [img.id] });
  const storedDec = engine.db.prepare("SELECT answer FROM decisions WHERE id=?").get("dec-b");
  assert.equal(storedDec.answer, "[User attached: proof.png]");

  await engine.shutdown();
  engine.close();
});

test("missing historical blob degrades gracefully while missing current-turn blob fails cleanly", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-missing-blob-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const seenTurns = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    routes: [
      {
        id: "c1",
        provider: "claude",
        model: "sonnet",
        contextWindow: 200_000,
        supportsImages: true,
      },
    ],
    transport: {
      async run({ messages }) {
        seenTurns.push(
          messages
            .filter((m) => m.role === "user")
            .map((m) => ({ content: m.content, parts: m.parts?.length ?? 0 })),
        );
        return "ok";
      },
    },
  });

  const chat = engine.createChat("Missing blob");
  const oldPng = makePng(30, 30, 7);
  const oldHash = createHash("sha256").update(oldPng).digest("hex");
  const att1 = await engine.addDraftAttachment(chat.id, { filename: "gone.png", bytes: oldPng });
  await engine.send(chat.id, "Turn 1", "automatic", { attachmentIds: [att1.id] });

  // Delete the historical blob from disk.
  rmSync(join(dir, "attachments", "blobs", oldHash), { force: true });

  // Plain-text follow-up succeeds with unavailable stub!
  const res2 = await engine.send(chat.id, "Follow up");
  assert.equal(res2.messages.at(-1).content, "ok");
  assert.match(seenTurns[1][0].content, /\[Earlier attachment unavailable: gone\.png\]/);
  assert.equal(seenTurns[1][0].parts, 0);

  // Missing current-turn blob fails cleanly before dispatch.
  const curPng = makePng(31, 31, 9);
  const curHash = createHash("sha256").update(curPng).digest("hex");
  const att2 = await engine.addDraftAttachment(chat.id, {
    filename: "cur-gone.png",
    bytes: curPng,
  });
  // Wait for attach, then delete blob before send? Wait: bind/send checks DB row, then materialize reads blob!
  rmSync(join(dir, "attachments", "blobs", curHash), { force: true });
  await assert.rejects(
    () => engine.send(chat.id, "Current missing", "automatic", { attachmentIds: [att2.id] }),
    /missing or unreadable/i,
  );

  await engine.shutdown();
  engine.close();
});

test("converted GIF->PNG byte budget triggers older-turn dehydration or rejects oversized converted GIF before 32 MiB guard", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-mm-gif-budget-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let sipsCalls = 0;
  let convertedPngSize = 4_800_000;
  const seen = [];

  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    retriever: null,
    imageNormalizer: {
      platform: "darwin",
      exec: async (_cmd, args) => {
        sipsCalls++;
        const outIdx = args.indexOf("--out");
        writeFileSync(args[outIdx + 1], makePng(64, 64, convertedPngSize - 24));
        return { status: 0 };
      },
    },
    routes: [
      {
        id: "ag:gemini",
        provider: "antigravity",
        model: "gemini-3.8-flash",
        contextWindow: 1_000_000,
        supportsImages: true,
        supportedImageFormats: ["image/png", "image/jpeg", "image/webp"],
        supportsPdf: false,
      },
    ],
    transport: {
      async run({ messages }) {
        seen.push(
          messages
            .filter((m) => m.role === "user")
            .map((m) => ({
              content: m.content,
              parts: m.parts?.map((p) => ({
                type: p.type,
                mimeType: p.mimeType,
                byteSize: p.byteSize,
              })),
            })),
        );
        return "ok";
      },
    },
  });

  const chat = engine.createChat("GIF budget");
  // Turn 1: three 4.8 MB PNGs (14.4 MB <= 18 MB raw limit, each < 5 MB so sips is not invoked).
  const oldPngIds = [];
  for (let i = 0; i < 3; i++) {
    const p = await engine.addDraftAttachment(chat.id, {
      filename: `old-${i}.png`,
      bytes: makePng(64, 64 + i, 4_800_000 - 24),
    });
    oldPngIds.push(p.id);
  }
  await engine.send(chat.id, "Turn 1 PNGs", "automatic", { attachmentIds: oldPngIds });

  // Turn 2: small 16-byte GIF that expands to 4.8 MB PNG -> combined 19.2 MB > 18 MB dehydrates Turn 1!
  const gif1 = await engine.addDraftAttachment(chat.id, {
    filename: "expand.gif",
    bytes: makeGif(64, 64),
  });
  await engine.send(chat.id, "Turn 2 GIF", "automatic", { attachmentIds: [gif1.id] });
  assert.equal(sipsCalls, 1);
  assert.match(seen[1][0].content, /\[Earlier attachment omitted: old-0\.png/);
  assert.equal(seen[1][1].parts[0].mimeType, "image/png");
  assert.equal(seen[1][1].parts[0].byteSize, 4_800_000);

  // Turn 3: four small GIFs that each convert to 4.8 MB PNGs (19.2 MB > 18 MiB maxActiveRawBytes) -> fails cleanly before transport!
  const hugeGifIds = [];
  for (let i = 0; i < 4; i++) {
    const g = await engine.addDraftAttachment(chat.id, {
      filename: `expand-${i}.gif`,
      bytes: makeGif(70 + i, 70),
    });
    hugeGifIds.push(g.id);
  }
  const beforeLen = seen.length;
  await assert.rejects(
    () => engine.send(chat.id, "Turn 3 huge GIFs", "automatic", { attachmentIds: hugeGifIds }),
    /exceed the 18874368-byte limit/,
  );
  assert.equal(seen.length, beforeLen);

  await engine.shutdown();
  engine.close();
});

test("auto-pagination triggers against safeFirstRequestCeiling, preserves earlier turn images, and attachmentApi validates page ranges directly", async (t) => {
  const seen = [];
  const wsDir = mkdtempSync(join(tmpdir(), "jai-mm-pag-ws-"));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));
  const pdfRoute = {
    id: "claude:sonnet",
    provider: "claude",
    model: "claude-sonnet-5-5",
    contextWindow: 200_000,
    supportsTools: true,
    supportsImages: true,
    supportsPdf: true,
  };
  const pdfExtractor = {
    extract: async (filePath) => {
      const text = readFileSync(filePath, "utf8");
      if (text.includes("50PAGES")) return { pageCount: 50, text: "Page 1\nPage 50" };
      return { pageCount: 16, text: "Page 1\nPage 16" };
    },
    extractPageRange: async (_filePath, start, end) => ({
      pageCount: 50,
      text: `--- Page ${start} ---\nSlice ${start}-${end}`,
    }),
  };
  const toolRegistry = createMacTools({ workspaceRoot: wsDir });
  const engine = new FixtureChatEngine({
    dbPath: ":memory:",
    routes: [pdfRoute],
    toolRegistry,
    pdfExtractor,
    transport: {
      run: async ({ messages }) => {
        seen.push(messages);
        return "ok";
      },
    },
  });

  // Finding #1: 500 KB text (~125k tokens) + 16-page PDF (~48k <= 52k ceiling) totals ~173k > safeFirstRequestCeiling (169.5k) on 200k route
  const c1 = engine.createChat("Headroom pagination");
  const bigTxt = await engine.addDraftAttachment(c1.id, {
    filename: "huge.txt",
    bytes: Buffer.from("a".repeat(500_000)),
  });
  const pdf16 = await engine.addDraftAttachment(c1.id, {
    filename: "spec16.pdf",
    bytes: Buffer.from("%PDF-1.4\n16PAGES\n"),
  });
  await engine.attachments.awaitReady([pdf16.id]);
  await engine.send(c1.id, "Inspect both", "automatic", { attachmentIds: [bigTxt.id, pdf16.id] });
  const lastUser1 = seen
    .at(-1)
    .filter((m) => m.role === "user")
    .at(-1);
  assert.match(lastUser1.content, /Attached PDF \(paginated/);
  assert.equal(
    (lastUser1.parts ?? []).some((p) => p.type === "pdf"),
    false,
  );

  // Finding #4: Turn 1 PNG is preserved when Turn 2 attaches a standalone oversized 50-page PDF
  const c2 = engine.createChat("Preserve prior image");
  const png = await engine.addDraftAttachment(c2.id, {
    filename: "ui.png",
    bytes: makePng(200, 200),
  });
  await engine.send(c2.id, "Look at this UI", "automatic", { attachmentIds: [png.id] });
  const pdf50 = await engine.addDraftAttachment(c2.id, {
    filename: "manual50.pdf",
    bytes: Buffer.from("%PDF-1.4\n50PAGES\n"),
  });
  await engine.attachments.awaitReady([pdf50.id]);
  await engine.send(c2.id, "Check against manual", "automatic", { attachmentIds: [pdf50.id] });
  const turn2Users = seen.at(-1).filter((m) => m.role === "user");
  assert.equal(
    turn2Users[0].parts?.some((p) => p.type === "image"),
    true,
    "Turn 1 PNG must stay intact",
  );
  assert.match(turn2Users[1].content, /Attached PDF \(paginated/);
  assert.equal(
    (turn2Users[1].parts ?? []).some((p) => p.type === "pdf"),
    false,
  );

  // Finding #6: attachmentApi.readAttachment validates page ranges directly without falling back to line slicing
  const api = engine.attachmentApi(c2.id);
  const badZero = await api.readAttachment({ id: pdf50.id, pages: "0-5" });
  assert.equal(badZero.isError, true);
  const badOrder = await api.readAttachment({ id: pdf50.id, pages: "5-2" });
  assert.equal(badOrder.isError, true);
  const badSpan = await api.readAttachment({ id: pdf50.id, pages: "1-100" });
  assert.equal(badSpan.isError, true);

  await engine.shutdown();
  engine.close();
});

test("an open decision answered with an attachment rolls back cleanly on a pre-output runTurn failure without wedging", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-mm-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "chats.sqlite");
  const pdfRoute = {
    id: "claude:sonnet",
    provider: "claude",
    model: "claude-sonnet-5-5",
    contextWindow: 200_000,
    supportsTools: true,
    supportsImages: true,
    supportsPdf: true,
  };
  let calls = 0;
  const engine = new FixtureChatEngine({
    dbPath,
    routes: [pdfRoute],
    transport: {
      run: async () => {
        calls++;
        return "Done\nEvidence: verified\nOutcome: completed";
      },
    },
  });

  const chat = engine.createChat("Asking");
  const decisionId = "dec-1";
  engine.db
    .prepare(
      "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES(?,?,?,?,0,'open',?)",
    )
    .run(
      decisionId,
      chat.id,
      "Approve screenshot?",
      JSON.stringify(["Yes", "No"]),
      new Date().toISOString(),
    );

  const img = await engine.addDraftAttachment(chat.id, {
    filename: "proof.png",
    bytes: makePng(64, 64),
  });
  // Delete the blob on disk so runTurn fails at materializeMessages (after claimEvents, before transport output).
  const row = engine.db.prepare("SELECT sha256 FROM attachments WHERE id=?").get(img.id);
  rmSync(join(dir, "attachments", "blobs", row.sha256), { force: true });

  await assert.rejects(() =>
    engine.send(chat.id, "Yes see attached", "automatic", { attachmentIds: [img.id] }),
  );

  // Decision must be reopened, draft attachment restored, and nothing of it delivered.
  const dec = engine.db.prepare("SELECT state FROM decisions WHERE id=?").get(decisionId);
  assert.equal(dec.state, "open");
  const drafts = engine.getChat(chat.id).draftAttachments;
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, img.id);
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NOT NULL")
      .get(chat.id).n,
    0,
  );

  // Removing the broken draft and answering with plain text succeeds immediately!
  engine.removeDraftAttachment(chat.id, img.id);
  await engine.send(chat.id, "Yes without file", "automatic");
  assert.equal(calls, 1);
  assert.equal(
    engine.db.prepare("SELECT state FROM decisions WHERE id=?").get(decisionId).state,
    "answered",
  );

  await engine.shutdown();
  await Promise.allSettled(engine.active);
  engine.close();
});

/** A chat that was answered with an attachment (to an open question) and whose reply is running; `stop` stops it. */
async function answeredWithPicture(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-mm-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entered = Promise.withResolvers();
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [
      {
        id: "claude:sonnet",
        provider: "claude",
        model: "claude-sonnet-5-5",
        contextWindow: 200_000,
        supportsTools: true,
        supportsImages: true,
        supportsPdf: true,
      },
    ],
    transport: {
      run: ({ signal }) =>
        new Promise((_, reject) => {
          entered.resolve();
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await Promise.allSettled(engine.active);
    engine.close();
  });
  const chat = engine.createChat("Asking");
  engine.db
    .prepare(
      "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('dec',?,?,?,0,'open',?)",
    )
    .run(chat.id, "Approve screenshot?", JSON.stringify(["Yes", "No"]), new Date().toISOString());
  const img = await engine.addDraftAttachment(chat.id, {
    filename: "proof.png",
    bytes: makePng(64, 64),
  });
  const sending = engine
    .send(chat.id, "Yes see attached", "automatic", { attachmentIds: [img.id] })
    .then(
      () => ({}),
      (error) => ({ error: error.message }),
    );
  await entered.promise;
  return {
    engine,
    chat,
    img,
    sending,
    stop: () => engine.stopReply(chat.id, engine.runs.get(chat.id).replyId),
  };
}

test("a chat's answer with an attachment to an open question, stopped mid-turn, is rolled back and its send keeps the original failure, not the Stopped. of an answered message", async (t) => {
  const { engine, chat, img, sending, stop } = await answeredWithPicture(t);
  assert.equal(stop(), true);
  const outcome = await sending;
  // The answer is taken back (the question is open again and the picture is a draft again), so the window must say that it failed.
  assert.ok(outcome.error, "the send failed");
  assert.notEqual(outcome.error, "Stopped.");
  assert.equal(engine.db.prepare("SELECT state FROM decisions WHERE id='dec'").get().state, "open");
  assert.deepEqual(
    engine.getChat(chat.id).draftAttachments.map((a) => a.id),
    [img.id],
  );
});

test("an answer that was already delivered when the chat's reply was stopped is not taken back, and its send says Stopped.", async (t) => {
  const { engine, chat, sending, stop } = await answeredWithPicture(t);
  engine.db
    .prepare("UPDATE events SET delivered_at=? WHERE chat_id=?")
    .run(new Date().toISOString(), chat.id);
  assert.equal(stop(), true);
  assert.equal((await sending).error, "Stopped.");
  assert.equal(
    engine.db.prepare("SELECT state FROM decisions WHERE id='dec'").get().state,
    "answered",
  );
});
