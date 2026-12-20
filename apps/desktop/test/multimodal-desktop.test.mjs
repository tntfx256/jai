import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild, stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FixtureChatEngine } from "../../../packages/engine/test/fixtures/engine.mjs";
import { canSend } from "@jai/engine/composer";
import {
  MEDIA_LIMITS as ENGINE_MEDIA_LIMITS,
  maxPdfPagesForWindow as engineMaxPdfPagesForWindow,
  routeSupports as engineRouteSupports,
} from "@jai/plugin-api/media";
import {
  ATTACHMENT_DIALOG_FILTERS,
  MAX_CLIENT_ATTACHMENT_BYTES,
  MAX_THUMB_CACHE_ENTRIES,
  createAttachmentIpcHandlers,
  preIngestCapForFile,
  validateAddBytesPayload,
  validatePreviewArgs,
  validateSendArgs,
} from "../src/attachment-ipc.ts";
import {
  CLIENT_MEDIA_LIMITS,
  attachmentsKey,
  automaticCompatibilityWarning,
  createThumbnailQueue,
  extractClipboardFiles,
  maxPdfPagesForWindow,
  mediaNeedsFromSummaries,
  pinnedCompatibilityWarning,
  prioritizeImageAttachments,
  routeSupportsMedia,
  shouldResetSendGuard,
  toComposerAttachment,
  toTranscriptAttachment,
  totalPdfPagesFromSummaries,
} from "../renderer/src/mac/attachmentHelpers.ts";
import { appendMessageText, createDeltaSync, mergeChatSnapshot } from "@jai/chat-state/delta-sync";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makePng(width = 64, height = 64, extraBytes = 0) {
  const buf = Buffer.alloc(24 + extraBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeEngineFixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-desktop-mm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "chats.sqlite");
  const makeEngine = () =>
    new FixtureChatEngine({
      dbPath,
      retriever: null,
      undoDeleteMs: 5000,
      routes: [
        {
          id: "claude:sonnet",
          provider: "claude",
          model: "claude-sonnet-5-5",
          displayName: "Claude Sonnet 5.5",
          contextWindow: 200_000,
          supportsImages: true,
          supportsPdf: true,
          efforts: ["low", "medium", "high"],
        },
      ],
      transport: {
        async run({ messages }) {
          const last = messages.at(-1);
          return `ack:${last?.content ?? ""}|parts:${last?.parts?.length ?? 0}`;
        },
      },
      ...extra,
    });
  return { dir, dbPath, makeEngine };
}

test("built renderer HTML enforces CSP with img-src blob: and no file: scheme, and main/preload enforce sandboxed IPC", () => {
  const rendererHtmlPath = join(desktopRoot, "dist", "renderer.html");
  if (!existsSync(rendererHtmlPath)) {
    execFileSync(process.execPath, [join(desktopRoot, "renderer", "build.mjs")], {
      cwd: desktopRoot,
      stdio: "pipe",
    });
  }
  const html = readFileSync(rendererHtmlPath, "utf8");
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, "renderer.html must contain a Content-Security-Policy meta tag");
  const csp = cspMatch[1];
  assert.match(csp, /\bimg-src\s+'self'\s+data:\s+blob:/);
  assert.match(csp, /\bscript-src\s+'self'/);
  assert.match(csp, /\bobject-src\s+'none'/);
  assert.doesNotMatch(csp, /\bfile:/i);

  const mainSource = readFileSync(join(desktopRoot, "src", "main.ts"), "utf8");
  assert.match(mainSource, /contextIsolation:\s*true/);
  assert.match(mainSource, /nodeIntegration:\s*false/);
  assert.match(mainSource, /sandbox:\s*true/);
  for (const channel of [
    "jai:attachment-pick",
    "jai:attachment-add-bytes",
    "jai:attachment-remove",
    "jai:attachment-preview",
    "jai:send",
  ]) {
    assert.ok(
      mainSource.includes(`"${channel}"`) || mainSource.includes(`'${channel}'`),
      `main.ts missing handler ${channel}`,
    );
  }

  const preloadSource = readFileSync(join(desktopRoot, "src", "preload.cts"), "utf8");
  for (const method of [
    "pickAttachments",
    "addAttachmentBytes",
    "removeAttachment",
    "previewAttachment",
    "send",
  ]) {
    assert.ok(preloadSource.includes(`${method}:`), `preload.cts missing ${method}`);
  }
});

test("attachment IPC validation rejects malformed inputs, handles partial multi-select failures, denies foreign previews, and validates send options", async (t) => {
  const { dir, makeEngine } = makeEngineFixture(t);
  const engine = makeEngine();
  t.after(async () => {
    await engine.shutdown();
    engine.close();
  });

  const chat1 = engine.createChat("Primary");
  const chat2 = engine.createChat("Secondary");

  // Prepare files for multi-select pick test
  const validPngPath = join(dir, "ok.png");
  const validCodePath = join(dir, "helper.ts");
  const badPngPath = join(dir, "corrupt.png");
  const oversizedTextPath = join(dir, "huge.txt");
  writeFileSync(validPngPath, makePng(300, 200));
  writeFileSync(validCodePath, "export const n = 1;\n");
  writeFileSync(badPngPath, Buffer.from("not-a-png"));
  writeFileSync(oversizedTextPath, Buffer.alloc(ENGINE_MEDIA_LIMITS.maxTextBytes + 10, 0x61));

  let selectedPaths = [];
  let thumbCalls = 0;
  const sentCalls = [];
  const ipc = createAttachmentIpcHandlers({
    engine: {
      requireAttachmentWritableChat: (id) => engine.requireAttachmentWritableChat(id),
      addDraftAttachment: (id, input) => engine.addDraftAttachment(id, input),
      removeDraftAttachment: (id, aid) => engine.removeDraftAttachment(id, aid),
      readAttachmentPreview: (id, aid) => engine.readAttachmentPreview(id, aid),
      send: async (id, text, preferred, options) => {
        sentCalls.push({ id, text, preferred, options });
        return engine.send(id, text, preferred, options);
      },
    },
    pickFiles: async () => selectedPaths,
    resizeThumbnail: (bytes, mimeType) => {
      thumbCalls++;
      return {
        bytes: Buffer.from(`thumb:${bytes.byteLength}`),
        mimeType: mimeType === "image/png" ? "image/jpeg" : mimeType,
      };
    },
  });

  // Validate preIngestCapForFile and filters
  assert.equal(preIngestCapForFile("/tmp/report.pdf"), ENGINE_MEDIA_LIMITS.maxPdfBytes);
  assert.equal(preIngestCapForFile("/tmp/notes.md"), ENGINE_MEDIA_LIMITS.maxTextBytes);
  assert.equal(preIngestCapForFile("/tmp/screenshot.png"), MAX_CLIENT_ATTACHMENT_BYTES);
  assert.ok(ATTACHMENT_DIALOG_FILTERS[0].extensions.includes("png"));
  assert.ok(ATTACHMENT_DIALOG_FILTERS[0].extensions.includes("pdf"));

  // Bad chatId rejection
  for (const badId of ["", "   ", 123, null, "a".repeat(129), "bad\nid"]) {
    await assert.rejects(() => ipc.pickAttachments(badId), /Invalid chatId/);
    await assert.rejects(
      () => ipc.addAttachmentBytes(badId, { filename: "a.txt", bytes: new Uint8Array([97]) }),
      /Invalid chatId/,
    );
    assert.throws(() => ipc.removeAttachment(badId, "att-1"), /Invalid chatId/);
    assert.throws(() => validatePreviewArgs(badId, "att-1", "thumb"), /Invalid chatId/);
  }

  // Bad addAttachmentBytes payloads
  assert.throws(() => validateAddBytesPayload(null), /Invalid attachment payload/);
  assert.throws(
    () => validateAddBytesPayload({ filename: "", bytes: new Uint8Array([1]) }),
    /Invalid attachment filename/,
  );
  assert.throws(
    () =>
      validateAddBytesPayload({ filename: `${"x".repeat(510)}.txt`, bytes: new Uint8Array([1]) }),
    /Invalid attachment filename/,
  );
  assert.throws(
    () => validateAddBytesPayload({ filename: "a.txt", bytes: "abc" }),
    /Uint8Array or ArrayBuffer/,
  );
  assert.throws(
    () => validateAddBytesPayload({ filename: "a.txt", bytes: new Uint8Array(0) }),
    /empty/,
  );
  assert.throws(
    () =>
      validateAddBytesPayload({
        filename: "big.png",
        bytes: new Uint8Array(MAX_CLIENT_ATTACHMENT_BYTES + 1),
      }),
    /25 MB/,
  );
  assert.throws(
    () =>
      validateAddBytesPayload({ filename: "a.txt", bytes: new Uint8Array([97]), mimeTypeHint: 42 }),
    /mimeTypeHint/,
  );

  // ArrayBuffer input succeeds
  const abBytes = new TextEncoder().encode("hello world").buffer;
  const addedFromAb = await ipc.addAttachmentBytes(chat1.id, {
    filename: "greeting.txt",
    bytes: abBytes,
  });
  assert.equal(addedFromAb.kind, "text");
  assert.equal(addedFromAb.status, "ready");

  // Multi-select partial failure keeps valid files and collects errors
  selectedPaths = [
    validPngPath,
    badPngPath,
    oversizedTextPath,
    join(dir, "missing.txt"),
    validCodePath,
  ];
  const pickRes = await ipc.pickAttachments(chat1.id);
  assert.equal(pickRes.added.length, 2);
  assert.deepEqual(
    pickRes.added.map((a) => a.filename),
    ["ok.png", "helper.ts"],
  );
  assert.equal(pickRes.errors.length, 3);

  // Cancelled picker returns empty arrays
  selectedPaths = [];
  assert.deepEqual(await ipc.pickAttachments(chat1.id), { added: [], errors: [] });

  // Preview validation + foreign chat denial + thumbnail resizing + no path leakage
  const imgAtt = pickRes.added[0];
  const codeAtt = pickRes.added[1];
  assert.throws(() => ipc.previewAttachment(chat1.id, imgAtt.id, "raw"), /preview mode/);
  assert.throws(() => ipc.previewAttachment(chat2.id, imgAtt.id, "thumb"), /not found/i);

  const thumbPreview = ipc.previewAttachment(chat1.id, imgAtt.id, "thumb");
  assert.equal(thumbCalls, 1);
  assert.equal(thumbPreview.mimeType, "image/jpeg");
  assert.ok(thumbPreview.bytes instanceof Uint8Array);
  assert.equal("path" in thumbPreview, false);
  assert.equal("filePath" in thumbPreview, false);
  assert.equal("sha256" in thumbPreview, false);

  // Repeated thumb requests for the same sha256 across revisits and different chats hit the LRU cache
  const thumbPreviewRevisit = ipc.previewAttachment(chat1.id, imgAtt.id, "thumb");
  assert.equal(thumbCalls, 1);
  assert.deepEqual(thumbPreviewRevisit.bytes, thumbPreview.bytes);

  const dupImgAtt = await ipc.addAttachmentBytes(chat2.id, {
    filename: "ok-copy.png",
    bytes: makePng(300, 200),
  });
  const crossChatThumb = ipc.previewAttachment(chat2.id, dupImgAtt.id, "thumb");
  assert.equal(thumbCalls, 1);
  assert.deepEqual(crossChatThumb.bytes, thumbPreview.bytes);

  const fullPreview = ipc.previewAttachment(chat1.id, imgAtt.id, "full");
  assert.equal(fullPreview.mimeType, "image/png");
  assert.equal(fullPreview.bytes.byteLength, makePng(300, 200).byteLength);

  const textPreview = ipc.previewAttachment(chat1.id, codeAtt.id, "full");
  assert.equal(textPreview.text, "export const n = 1;\n");
  assert.equal(textPreview.bytes, undefined);

  // jai:send validation: backward-compatible, strict options validation, strips unpermitted keys
  assert.deepEqual(validateSendArgs(chat1.id, "hi", "automatic"), {
    id: chat1.id,
    text: "hi",
    preferred: "automatic",
    options: undefined,
  });
  assert.throws(() => validateSendArgs(chat1.id, 123, "automatic"), /Invalid message text/);
  const fileRef = { id: "f", kind: "file", path: "a.ts" };
  assert.deepEqual(
    validateSendArgs(chat1.id, "", "automatic", { refs: [{ ...fileRef, extra: true }] }).options,
    { refs: [fileRef] },
  );
  assert.throws(
    () => validateSendArgs(chat1.id, "", "automatic", { refs: [{ id: "x", kind: "nope" }] }),
    /Invalid ref kind/,
  );
  assert.throws(() => validateSendArgs(chat1.id, "hi", "automatic", "bad"), /Invalid send options/);
  assert.throws(
    () => validateSendArgs(chat1.id, "hi", "automatic", { attachmentIds: "id" }),
    /Invalid attachmentIds/,
  );
  assert.throws(
    () =>
      validateSendArgs(chat1.id, "hi", "automatic", {
        attachmentIds: Array.from({ length: 21 }, (_, i) => `att-${i}`),
      }),
    /Too many attachment IDs/,
  );
  assert.throws(
    () => validateSendArgs(chat1.id, "hi", "automatic", { attachmentIds: [""] }),
    /Invalid attachmentId/,
  );
  assert.throws(
    () => validateSendArgs(chat1.id, "hi", "automatic", { attachmentIds: ["x".repeat(129)] }),
    /Invalid attachmentId/,
  );

  const validatedWithExtra = validateSendArgs(chat1.id, "", "automatic", {
    attachmentIds: [imgAtt.id],
    toolSelection: { allowAll: true },
  });
  assert.deepEqual(validatedWithExtra.options, { attachmentIds: [imgAtt.id] });
  assert.equal("toolSelection" in validatedWithExtra.options, false);

  // Actual attachment-only send through IPC -> real engine
  await ipc.send(chat1.id, "", "automatic", { attachmentIds: [imgAtt.id] });
  assert.equal(sentCalls.length, 1);
  assert.deepEqual(sentCalls[0].options, { attachmentIds: [imgAtt.id] });
  const afterSend = engine.getChat(chat1.id);
  const sentUserMsg = afterSend.messages.find((m) => m.role === "user");
  assert.equal(sentUserMsg?.attachments?.length, 1);
  assert.equal(sentUserMsg?.attachments?.[0].id, imgAtt.id);
});

test("deltaSync preserves attachments on user and queued messages across streaming appends and snapshot reloads", async () => {
  const userAttachment = {
    id: "att-user-1",
    kind: "image",
    filename: "trace.png",
    mimeType: "image/png",
    byteSize: 2048,
    width: 100,
    height: 100,
    estimatedTokens: 258,
    status: "ready",
  };
  const queuedAttachment = {
    id: "att-queued-1",
    kind: "text",
    filename: "notes.md",
    mimeType: "text/markdown",
    byteSize: 120,
    estimatedTokens: 30,
    status: "ready",
  };

  let chats = [
    {
      id: "c1",
      lastUsedAt: "2026-11-24T10:00:00.000Z",
      messages: [
        { id: "u1", role: "user", content: "", status: "complete", attachments: [userAttachment] },
        { id: "a1", role: "assistant", content: "Hel", status: "streaming", attachments: [] },
      ],
      queuedMessages: [{ id: "q1", content: "next", attachments: [queuedAttachment] }],
      draftAttachments: [],
    },
  ];
  const engineMessages = [
    { id: "u1", role: "user", content: "", status: "complete", attachments: [userAttachment] },
    { id: "a1", role: "assistant", content: "Hello, ", status: "streaming", attachments: [] },
  ];

  const sync = createDeltaSync({
    lengthOf: (chatId, messageId) =>
      chats.find((c) => c.id === chatId)?.messages.find((m) => m.id === messageId)?.content?.length,
    append: (chatId, messageId, at, text) => {
      chats = chats.map((c) =>
        c.id === chatId
          ? { ...c, messages: appendMessageText(c.messages, messageId, at, text) }
          : c,
      );
    },
    reload: async (chatId, messageId) => {
      const fresh = {
        id: chatId,
        lastUsedAt: "2026-11-24T10:00:01.000Z",
        messages: engineMessages.map((m) => ({ ...m })),
        queuedMessages: [{ id: "q1", content: "next", attachments: [queuedAttachment] }],
        draftAttachments: [],
      };
      chats = chats.map((c) => (c.id === fresh.id ? mergeChatSnapshot(c, fresh) : c));
      return fresh.messages.find((m) => m.id === messageId)?.content?.length;
    },
  });

  // Normal streaming append
  sync.delta("c1", "a1", 3, "lo");
  assert.equal(chats[0].messages[1].content, "Hello");
  assert.deepEqual(chats[0].messages[0].attachments, [userAttachment]);
  assert.deepEqual(chats[0].queuedMessages[0].attachments, [queuedAttachment]);

  // Gap triggers reload; queued and user attachments survive reload + subsequent delta
  sync.delta("c1", "a1", 7, "world!");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(chats[0].messages[1].content, "Hello, world!");
  assert.deepEqual(chats[0].messages[0].attachments, [userAttachment]);
  assert.deepEqual(chats[0].queuedMessages[0].attachments, [queuedAttachment]);
});

test("ChatPromptInput send-guard reset, canSend blocking, media capability helpers, and rendered component states", async () => {
  // The renderer's media rules are the engine's own, not a copy.
  assert.equal(CLIENT_MEDIA_LIMITS, ENGINE_MEDIA_LIMITS);
  assert.equal(maxPdfPagesForWindow, engineMaxPdfPagesForWindow);
  assert.equal(maxPdfPagesForWindow(undefined), 2);

  // Second consecutive attachment-only send (draft === '') resets guard when attachmentsKey or canSend changes
  assert.equal(
    shouldResetSendGuard(
      { chatId: "c1", draft: "", attachmentsKey: "att-1" },
      { chatId: "c1", draft: "", attachmentsKey: "", canSend: false },
    ),
    true,
  );
  assert.equal(
    shouldResetSendGuard(
      { chatId: "c1", draft: "", attachmentsKey: "att-1" },
      { chatId: "c1", draft: "", attachmentsKey: "att-2", canSend: true },
    ),
    true,
  );
  // Switching chat while draft is empty also resets guard
  assert.equal(
    shouldResetSendGuard(
      { chatId: "c1", draft: "", attachmentsKey: "" },
      { chatId: "c2", draft: "", attachmentsKey: "", canSend: true },
    ),
    true,
  );
  // Same render state does NOT reset guard (prevents double submit before state clears)
  assert.equal(
    shouldResetSendGuard(
      { chatId: "c1", draft: "", attachmentsKey: "att-1" },
      { chatId: "c1", draft: "", attachmentsKey: "att-1", canSend: true },
    ),
    false,
  );

  // canSend blocks on processing/error attachments or pendingIngests > 0 (multi-file drop race), allows attachment-only when ready
  const idleChat = { status: "idle", role: "chat" };
  assert.equal(canSend(idleChat, "", true, true, false), true);
  assert.equal(canSend(idleChat, "hello", true, true, true), false);
  const simulatePendingIngest = (draftAttachments, pendingCount) =>
    draftAttachments.some((a) => a.status !== "ready") || pendingCount > 0;
  // Even while file 1 is already 'ready', file 2 in the same drop batch keeps pendingIngests > 0 so canSend stays false.
  assert.equal(
    canSend(idleChat, "", true, true, simulatePendingIngest([{ status: "ready" }], 1)),
    false,
  );
  assert.equal(
    canSend(idleChat, "caption", true, true, simulatePendingIngest([{ status: "ready" }], 1)),
    false,
  );
  assert.equal(
    canSend(idleChat, "", true, true, simulatePendingIngest([{ status: "ready" }], 0)),
    true,
  );

  // Clipboard file extraction avoids duplicates when items and files both populate, and leaves text paste alone
  const fakeFile = { name: "paste.png", size: 10, type: "image/png" };
  assert.deepEqual(
    extractClipboardFiles({
      items: [{ kind: "file", getAsFile: () => fakeFile }],
      files: [fakeFile],
    }),
    [fakeFile],
  );
  assert.deepEqual(
    extractClipboardFiles({ items: [{ kind: "string", getAsFile: () => null }], files: [] }),
    [],
  );

  // Compatibility warnings for the current draft
  const textOnlyRoute = {
    id: "orca:ds",
    provider: "orcarouter",
    model: "deepseek/deepseek-v4.1-flash-free",
    supportsImages: false,
    supportsPdf: false,
    contextWindow: 64_000,
  };
  const visionRoute = {
    id: "codex:luna",
    provider: "codex",
    model: "gpt-6-luna",
    supportsImages: true,
    supportedImageFormats: ["image/png", "image/jpeg", "image/webp"],
    supportsPdf: false,
    contextWindow: 128_000,
    efforts: ["low", "high"],
  };
  const pdfAndVisionRoute = {
    id: "claude:sonnet",
    provider: "claude",
    model: "claude-sonnet-5-5",
    supportsImages: true,
    supportsPdf: true,
    contextWindow: 200_000,
    efforts: ["low", "medium", "high"],
  };

  const gifAtt = {
    id: "a-gif",
    kind: "image",
    filename: "anim.gif",
    mimeType: "image/gif",
    byteSize: 1024,
    estimatedTokens: 258,
    status: "ready",
  };
  const pdfAtt = {
    id: "a-pdf",
    kind: "pdf",
    filename: "spec.pdf",
    mimeType: "application/pdf",
    byteSize: 100_000,
    pageCount: 20,
    estimatedTokens: 60_000,
    status: "ready",
  };
  assert.equal(
    routeSupportsMedia(visionRoute, mediaNeedsFromSummaries([gifAtt]), { canConvertGif: true }),
    engineRouteSupports(visionRoute, mediaNeedsFromSummaries([gifAtt]), { canConvertGif: true }),
  );

  let switched = false;
  const warning = pinnedCompatibilityWarning({
    pinnedRoutes: [textOnlyRoute],
    modelDisplayName: "DeepSeek V4.1 Flash",
    turnNeeds: mediaNeedsFromSummaries([gifAtt, pdfAtt]),
    turnPdfPages: totalPdfPagesFromSummaries([pdfAtt]),
    onSwitchToAutomatic: () => {
      switched = true;
    },
  });
  assert.ok(warning);
  assert.equal(warning.blocksSend, true);
  assert.equal(warning.actionLabel, "Switch to Automatic");
  warning.onAction();
  assert.equal(switched, true);

  // Automatic PDF page-limit filtering, attachment_read pagination, and pinned Switch-to-Automatic guard
  const toolCapableSmallPdfRoute = {
    id: "claude:small-tools",
    provider: "claude",
    model: "small-tools",
    contextWindow: 32_000, // max 2 inline PDF pages, but supportsTools enables pagination
    supportsImages: true,
    supportsPdf: true,
    supportsTools: true,
  };
  // Paginated PDF on a tool-capable PDF route does NOT block Send (pinned or Automatic).
  assert.equal(
    pinnedCompatibilityWarning({
      pinnedRoutes: [toolCapableSmallPdfRoute],
      modelDisplayName: "Claude Small Tools",
      turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
      turnPdfPages: 20,
      onSwitchToAutomatic: () => {},
      automaticCandidates: [toolCapableSmallPdfRoute],
      cooldowns: [],
    }),
    null,
  );
  assert.equal(
    automaticCompatibilityWarning({
      routes: [toolCapableSmallPdfRoute],
      automaticCandidates: [toolCapableSmallPdfRoute],
      cooldowns: [],
      turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
      turnPdfPages: 20,
    }),
    null,
  );

  // Tool-less PDF routes (small or omitted contextWindow) still block oversized PDFs.
  const toollessSmallPdfRoute = {
    id: "claude:small",
    provider: "claude",
    model: "small",
    contextWindow: 32_000, // max 2 PDF pages
    supportsImages: true,
    supportsPdf: true,
    supportsTools: false,
  };
  const toollessDefaultWindowPdfRoute = {
    id: "claude:omitted-window",
    provider: "claude",
    model: "omitted-window",
    supportsImages: true,
    supportsPdf: true,
    supportsTools: false,
  };
  const toollessMidPdfRoute = {
    ...pdfAndVisionRoute,
    id: "claude:mid-toolless",
    supportsTools: false, // 200k => max 17 PDF pages < 20
  };
  const autoPdfWarning = automaticCompatibilityWarning({
    routes: [toollessSmallPdfRoute, toollessMidPdfRoute],
    automaticCandidates: [toollessSmallPdfRoute, toollessMidPdfRoute],
    cooldowns: [],
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
  });
  assert.ok(autoPdfWarning);
  assert.equal(autoPdfWarning.blocksSend, true);
  assert.match(autoPdfWarning.message, /20 PDF pages/i);

  const pinnedOmittedWindowWarning = pinnedCompatibilityWarning({
    pinnedRoutes: [toollessDefaultWindowPdfRoute],
    modelDisplayName: "Claude Default Window",
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
    onSwitchToAutomatic: () => {},
    automaticCandidates: [toollessDefaultWindowPdfRoute],
    cooldowns: [],
  });
  assert.ok(pinnedOmittedWindowWarning);
  assert.equal(pinnedOmittedWindowWarning.blocksSend, true);
  assert.match(pinnedOmittedWindowWarning.message, /up to 2 PDF pages/i);

  const pinnedNoAutoWarning = pinnedCompatibilityWarning({
    pinnedRoutes: [textOnlyRoute],
    modelDisplayName: "DeepSeek V4.1 Flash",
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
    onSwitchToAutomatic: () => {},
    automaticCandidates: [toollessSmallPdfRoute, textOnlyRoute],
    cooldowns: [],
  });
  assert.ok(pinnedNoAutoWarning);
  assert.equal(pinnedNoAutoWarning.blocksSend, true);
  assert.equal(pinnedNoAutoWarning.actionLabel, undefined);
  assert.equal(pinnedNoAutoWarning.onAction, undefined);
  assert.match(pinnedNoAutoWarning.message, /Remove or split/i);

  const pinnedSmallWindowNoAuto = pinnedCompatibilityWarning({
    pinnedRoutes: [toollessSmallPdfRoute],
    modelDisplayName: "Claude Small",
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
    onSwitchToAutomatic: () => {},
    automaticCandidates: [toollessSmallPdfRoute],
    cooldowns: [],
  });
  assert.ok(pinnedSmallWindowNoAuto);
  assert.equal(pinnedSmallWindowNoAuto.actionLabel, undefined);
  assert.match(pinnedSmallWindowNoAuto.message, /Remove or split/i);

  // Undersized cooled-down tool-less RouteCooldown still blocks Send and does not suggest Switch to Automatic.
  const smallCooldown = {
    routeId: toollessSmallPdfRoute.id,
    provider: toollessSmallPdfRoute.provider,
    model: toollessSmallPdfRoute.model,
    contextWindow: toollessSmallPdfRoute.contextWindow,
    supportsImages: true,
    supportsPdf: true,
    supportsTools: false,
    resetAt: Date.now() + 60_000,
    estimated: false,
  };
  const autoCoolWarning = automaticCompatibilityWarning({
    routes: [textOnlyRoute],
    automaticCandidates: [textOnlyRoute],
    cooldowns: [smallCooldown],
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
  });
  assert.ok(autoCoolWarning);
  assert.equal(autoCoolWarning.blocksSend, true);
  assert.match(autoCoolWarning.message, /20 PDF pages/i);

  const pinnedCoolNoAutoWarning = pinnedCompatibilityWarning({
    pinnedRoutes: [textOnlyRoute],
    modelDisplayName: "DeepSeek V4.1 Flash",
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
    onSwitchToAutomatic: () => {},
    automaticCandidates: [textOnlyRoute],
    cooldowns: [smallCooldown],
  });
  assert.ok(pinnedCoolNoAutoWarning);
  assert.equal(pinnedCoolNoAutoWarning.blocksSend, true);
  assert.equal(pinnedCoolNoAutoWarning.actionLabel, undefined);
  assert.equal(pinnedCoolNoAutoWarning.onAction, undefined);
  assert.match(pinnedCoolNoAutoWarning.message, /Remove or split/i);

  // Antigravity effortCapabilities: low blocks PDF while high allows PDF (pinned and Automatic)
  const antigravityFamilyRoute = {
    id: "antigravity:gemini-3.5",
    provider: "antigravity",
    model: "gemini-3.5",
    displayName: "Gemini 3.5",
    contextWindow: 1_000_000,
    efforts: ["low", "high"],
    defaultEffort: "high",
    supportsImages: true,
    supportsPdf: false,
    supportsTools: true,
    effortCapabilities: {
      low: { supportsImages: true, supportsPdf: false },
      high: { supportsImages: true, supportsPdf: true },
    },
  };
  const agLowPinnedWarning = pinnedCompatibilityWarning({
    pinnedRoutes: [antigravityFamilyRoute],
    modelDisplayName: "Gemini 3.5",
    turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
    turnPdfPages: 20,
    onSwitchToAutomatic: () => {},
    automaticCandidates: [antigravityFamilyRoute],
    cooldowns: [],
    effort: "low",
  });
  assert.ok(agLowPinnedWarning);
  assert.equal(agLowPinnedWarning.blocksSend, true);
  assert.match(agLowPinnedWarning.message, /doesn’t support PDF/i);

  assert.equal(
    pinnedCompatibilityWarning({
      pinnedRoutes: [antigravityFamilyRoute],
      modelDisplayName: "Gemini 3.5",
      turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
      turnPdfPages: 20,
      onSwitchToAutomatic: () => {},
      automaticCandidates: [antigravityFamilyRoute],
      cooldowns: [],
      effort: "high",
    }),
    null,
  );
  assert.ok(
    automaticCompatibilityWarning({
      routes: [antigravityFamilyRoute],
      automaticCandidates: [antigravityFamilyRoute],
      cooldowns: [],
      turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
      turnPdfPages: 20,
      effort: "low",
    })?.blocksSend,
  );
  assert.equal(
    automaticCompatibilityWarning({
      routes: [antigravityFamilyRoute],
      automaticCandidates: [antigravityFamilyRoute],
      cooldowns: [],
      turnNeeds: mediaNeedsFromSummaries([pdfAtt]),
      turnPdfPages: 20,
      effort: "high",
    }),
    null,
  );

  assert.ok(
    automaticCompatibilityWarning({
      routes: [textOnlyRoute],
      automaticCandidates: [],
      cooldowns: [],
      turnNeeds: mediaNeedsFromSummaries([gifAtt]),
    })?.blocksSend,
  );

  // Compile and render ChatPromptInput.tsx to verify attachment-only, processing/error, and warning UI
  const compiled = await esbuild({
    entryPoints: [join(desktopRoot, "renderer", "src", "mac", "ChatPromptInput.tsx")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
    jsx: "automatic",
    tsconfig: join(desktopRoot, "renderer", "tsconfig.json"),
  });
  await stopEsbuild();
  const req = createRequire(join(desktopRoot, "package.json"));
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(req, mod, mod.exports);
  const { ChatPromptInput } = mod.exports;

  const readyChip = toComposerAttachment({
    id: "r1",
    kind: "text",
    filename: "app.ts",
    mimeType: "text/typescript",
    byteSize: 512,
    estimatedTokens: 128,
    status: "ready",
  });
  const processingChip = toComposerAttachment({
    id: "p1",
    kind: "pdf",
    filename: "report.pdf",
    mimeType: "application/pdf",
    byteSize: 1024,
    estimatedTokens: 3000,
    status: "processing",
  });

  const sendButtonTag = (html) =>
    html.match(/<button\b[^>]*aria-label="Send message"[^>]*>/)?.[0] ?? "";

  const readyHtml = renderToStaticMarkup(
    React.createElement(ChatPromptInput, {
      chatId: "c1",
      draft: "",
      onDraftChange: () => {},
      onSend: () => {},
      canSend: true,
      routes: [pdfAndVisionRoute],
      modelValue: "automatic",
      onModelChange: () => {},
      effortLevels: ["low", "high"],
      effortValue: "high",
      onEffortChange: () => {},
      attachments: [readyChip],
      onAttachClick: () => {},
    }),
  );
  assert.match(readyHtml, /aria-label="Attach files"/);
  assert.ok(sendButtonTag(readyHtml), "Send button should render");
  assert.doesNotMatch(sendButtonTag(readyHtml), /\bdisabled=""/);

  const processingHtml = renderToStaticMarkup(
    React.createElement(ChatPromptInput, {
      chatId: "c1",
      draft: "hello",
      onDraftChange: () => {},
      onSend: () => {},
      canSend: true,
      routes: [pdfAndVisionRoute],
      modelValue: "automatic",
      onModelChange: () => {},
      effortLevels: ["low", "high"],
      effortValue: "high",
      onEffortChange: () => {},
      attachments: [processingChip],
      onAttachClick: () => {},
    }),
  );
  assert.match(sendButtonTag(processingHtml), /\bdisabled=""/);

  const errorChip = toComposerAttachment({
    id: "e1",
    kind: "pdf",
    filename: "broken.pdf",
    mimeType: "application/pdf",
    byteSize: 1024,
    estimatedTokens: 0,
    status: "error",
    error: "Too many pages — remove to send",
  });
  const errorHtml = renderToStaticMarkup(
    React.createElement(ChatPromptInput, {
      chatId: "c1",
      draft: "hello",
      onDraftChange: () => {},
      onSend: () => {},
      canSend: true,
      routes: [pdfAndVisionRoute],
      modelValue: "automatic",
      onModelChange: () => {},
      effortLevels: ["low", "high"],
      effortValue: "high",
      onEffortChange: () => {},
      attachments: [errorChip],
      onAttachClick: () => {},
    }),
  );
  assert.match(sendButtonTag(errorHtml), /\bdisabled=""/);
  assert.match(errorHtml, /Too many pages — remove to send/);

  const warningHtml = renderToStaticMarkup(
    React.createElement(ChatPromptInput, {
      chatId: "c1",
      draft: "hello",
      onDraftChange: () => {},
      onSend: () => {},
      canSend: true,
      routes: [textOnlyRoute],
      modelValue: "orcarouter:deepseek/deepseek-v4.1-flash-free",
      onModelChange: () => {},
      effortLevels: [],
      onEffortChange: () => {},
      attachments: [readyChip],
      onAttachClick: () => {},
      compatibilityWarning: warning,
    }),
  );
  assert.match(sendButtonTag(warningHtml), /\bdisabled=""/);
  assert.match(warningHtml, /Switch to Automatic/);

  const transcriptItem = toTranscriptAttachment(gifAtt, "blob:https://example/123");
  assert.equal(transcriptItem.thumbnailUrl, "blob:https://example/123");
  assert.equal(attachmentsKey([readyChip, processingChip]), "r1,p1");
});

test("thumbnail LRU cache evicts oldest past 128 entries and renderer thumbnail queue caps concurrency at 3 prioritizing draft/newest", async () => {
  let resizeCalls = 0;
  const mockEngine = {
    addDraftAttachment: async () => {
      throw new Error("unused");
    },
    removeDraftAttachment: () => {},
    readAttachmentPreview: (_chatId, attId) => ({
      summary: {
        id: attId,
        kind: "image",
        filename: `${attId}.png`,
        mimeType: "image/png",
        byteSize: 16,
        estimatedTokens: 258,
        status: "ready",
      },
      bytes: Buffer.from(attId),
      sha256: `sha-${attId}`,
    }),
    send: async () => ({}),
  };
  const ipc = createAttachmentIpcHandlers({
    engine: mockEngine,
    pickFiles: async () => [],
    resizeThumbnail: (bytes) => {
      resizeCalls++;
      return { bytes: new Uint8Array(bytes), mimeType: "image/jpeg" };
    },
  });

  for (let i = 0; i < MAX_THUMB_CACHE_ENTRIES; i++) {
    ipc.previewAttachment("c1", `img-${i}`, "thumb");
  }
  assert.equal(resizeCalls, MAX_THUMB_CACHE_ENTRIES);
  // Touch img-0 so img-1 becomes least recently used
  ipc.previewAttachment("c2", "img-0", "thumb");
  assert.equal(resizeCalls, MAX_THUMB_CACHE_ENTRIES);
  // Insert one more entry to evict img-1
  ipc.previewAttachment("c1", `img-${MAX_THUMB_CACHE_ENTRIES}`, "thumb");
  assert.equal(resizeCalls, MAX_THUMB_CACHE_ENTRIES + 1);
  // img-0 stays cached; img-1 was evicted and re-resizes
  ipc.previewAttachment("c1", "img-0", "thumb");
  assert.equal(resizeCalls, MAX_THUMB_CACHE_ENTRIES + 1);
  ipc.previewAttachment("c1", "img-1", "thumb");
  assert.equal(resizeCalls, MAX_THUMB_CACHE_ENTRIES + 2);

  // Renderer thumbnail queue caps concurrency <= 3 and prioritizes draft & bottom-most transcript images first
  const imgSummary = (id) => ({
    id,
    kind: "image",
    filename: `${id}.png`,
    mimeType: "image/png",
    byteSize: 100,
    estimatedTokens: 258,
    status: "ready",
  });
  const prioritized = prioritizeImageAttachments({
    messages: [
      { attachments: [imgSummary("m-old-1"), imgSummary("m-old-2")] },
      { attachments: [imgSummary("m-new")] },
    ],
    queuedMessages: [{ attachments: [imgSummary("q-1")] }],
    draftAttachments: [imgSummary("d-1"), imgSummary("d-2")],
  });
  assert.deepEqual(
    prioritized.map((a) => a.id),
    ["d-2", "d-1", "q-1", "m-new", "m-old-2", "m-old-1"],
  );

  let inFlight = 0;
  let maxInFlight = 0;
  const fetchOrder = [];
  const resolvers = new Map();
  const loaded = [];
  const queue = createThumbnailQueue({
    maxConcurrency: 3,
    fetchThumb: (_chatId, attachmentId) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetchOrder.push(attachmentId);
      return new Promise((resolve) => {
        resolvers.set(attachmentId, () => {
          inFlight--;
          resolve({ mimeType: "image/jpeg", bytes: new Uint8Array([1, 2, 3]) });
        });
      });
    },
    onLoaded: (task) => {
      loaded.push(task.attachmentId);
    },
  });

  const tasks = prioritized.map((att) => ({
    key: `c1:${att.id}`,
    chatId: "c1",
    attachmentId: att.id,
    mimeType: att.mimeType,
  }));
  queue.sync(tasks, () => false);
  assert.equal(inFlight, 3);
  assert.equal(maxInFlight, 3);
  assert.deepEqual(fetchOrder, ["d-2", "d-1", "q-1"]);

  // Resolve one in-flight request; next prioritized image starts while concurrency stays <= 3
  resolvers.get("d-2")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inFlight, 3);
  assert.equal(maxInFlight, 3);
  assert.deepEqual(fetchOrder, ["d-2", "d-1", "q-1", "m-new"]);

  // Resolve remaining tasks
  for (const id of ["d-1", "q-1", "m-new", "m-old-2", "m-old-1"]) {
    while (!resolvers.has(id)) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    resolvers.get(id)();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(inFlight, 0);
  assert.equal(maxInFlight, 3);
  assert.deepEqual(loaded, ["d-2", "d-1", "q-1", "m-new", "m-old-2", "m-old-1"]);
  queue.dispose();
});

test("draft attachments persist across chat switch and reopen, and deleteChat + Undo restores chat with attachments", async (t) => {
  const { makeEngine } = makeEngineFixture(t);
  let engine = makeEngine();

  const chatA = engine.createChat("Chat A");
  const chatB = engine.createChat("Chat B");

  engine.saveDraft(chatA.id, "Unsent caption");
  const png = makePng(120, 80);
  const draftImg = await engine.addDraftAttachment(chatA.id, { filename: "shot.png", bytes: png });
  const draftTs = await engine.addDraftAttachment(chatA.id, {
    filename: "check.ts",
    bytes: Buffer.from("export const ok = true;\n"),
  });

  // Switching to chat B and back to chat A preserves draft and draftAttachments
  assert.equal(engine.getChat(chatB.id).draftAttachments.length, 0);
  const reloadedA = engine.getChat(chatA.id);
  assert.equal(reloadedA.draft, "Unsent caption");
  assert.equal(reloadedA.draftAttachments.length, 2);

  // Reopen engine on the same SQLite database + attachment root
  await engine.shutdown();
  engine.close();
  engine = makeEngine();
  t.after(async () => {
    await engine.shutdown();
    engine.close();
  });

  const reopenedA = engine.getChat(chatA.id);
  assert.equal(reopenedA.draft, "Unsent caption");
  assert.deepEqual(
    reopenedA.draftAttachments.map((a) => a.id),
    [draftImg.id, draftTs.id],
  );
  assert.deepEqual(engine.readAttachmentPreview(chatA.id, draftImg.id).bytes, png);
  assert.equal(
    engine.readAttachmentPreview(chatA.id, draftTs.id).text,
    "export const ok = true;\n",
  );

  // Schedule delete + Undo restores chat A and all its draft attachments
  await engine.scheduleChatDelete(chatA.id);
  assert.equal(
    engine.listChats().some((c) => c.id === chatA.id),
    false,
  );
  const restoredA = engine.undoChatDelete(chatA.id);
  assert.equal(restoredA.id, chatA.id);
  assert.equal(restoredA.draft, "Unsent caption");
  assert.equal(restoredA.draftAttachments.length, 2);
  assert.equal(
    engine.listChats().some((c) => c.id === chatA.id),
    true,
  );
});
