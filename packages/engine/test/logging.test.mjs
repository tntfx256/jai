// The logging slot (docs/logging-slot-plan.md, step 1): the registry, the day files and their mode, the caps, retention,
// removing a chat's logs, redaction by value, and a folder that can't be written.
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APP_LOGGER,
  DEFAULT_LOGGER,
  LOG_DEFAULTS,
  chatLogFolder,
  dayOf,
  logUsage,
  logWriteError,
  loggerByTag,
  loggers,
  logsOverCaps,
  pruneLogs,
  redact,
  removeChatLogs,
} from "../../plugins/logger/src/logging.ts";

const CHAT = "5f0c2a8e-1b2c-4d5e-8f90-0a1b2c3d4e5f";
const temp = () => mkdtempSync(path.join(os.tmpdir(), "jai-logs-"));
const lines = (file) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const open = (root, caps = LOG_DEFAULTS, replyId = "r1") =>
  loggers["file@1"].open({ chatId: CHAT, title: "Weekend in Istanbul", replyId }, { root, caps });

test("the registry: three loggers, frozen, unknown tags refused", () => {
  assert.deepEqual(Object.keys(loggers), ["none@1", "console@1", "file@1"]);
  assert.ok(Object.isFrozen(loggers));
  assert.equal(DEFAULT_LOGGER, "none@1");
  assert.equal(APP_LOGGER, "file@1");
  assert.throws(
    () => loggerByTag("wire@1"),
    /Unknown logger wire@1\. Known loggers: none@1, console@1, file@1/,
  );
  assert.throws(() => loggerByTag("toString"), /Unknown logger/);
  assert.equal(
    loggers["none@1"].open(
      { chatId: CHAT, title: "", replyId: "r" },
      { root: temp(), caps: LOG_DEFAULTS },
    ),
    null,
  );
});

test("file@1 writes one file per chat per day, 0600 in a 0700 folder, title first", () => {
  const root = temp();
  const log = open(root);
  log.write("start", { route: "claude:claude-sonnet-5-5" });
  log.write("wire", {
    dir: "out",
    round: 1,
    body: { messages: [{ role: "user", content: "hi" }] },
  });
  log.close();
  const file = path.join(root, CHAT, `${dayOf(new Date())}.jsonl`);
  assert.deepEqual(log.paths, [file]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(root, CHAT)).mode & 0o777, 0o700);
  const [head, start, wire] = lines(file);
  assert.deepEqual([head.kind, head.title, head.chat], ["file", "Weekend in Istanbul", CHAT]);
  assert.deepEqual(
    [start.kind, start.reply, start.route],
    ["start", "r1", "claude:claude-sonnet-5-5"],
  );
  assert.equal(wire.body.messages[0].content, "hi");
  // A second reply the same day appends to the same file, with no second title line.
  const next = open(root, LOG_DEFAULTS, "r2");
  next.write("start", {});
  next.close();
  assert.deepEqual(
    lines(file).map((l) => l.kind),
    ["file", "start", "wire", "start"],
  );
  assert.deepEqual(readdirSync(path.join(root, CHAT)), [`${dayOf(new Date())}.jsonl`]);
});

test("two replies of one chat share the writer: lines never interleave mid-line", () => {
  const root = temp();
  const a = open(root, LOG_DEFAULTS, "a");
  const b = open(root, LOG_DEFAULTS, "b");
  for (let i = 0; i < 50; i++) {
    a.write("wire", { i, text: "x".repeat(500) });
    b.write("wire", { i, text: "y".repeat(500) });
  }
  a.close();
  b.write("end", {});
  b.close();
  const all = lines(a.paths[0]);
  assert.equal(all.length, 1 + 100 + 1);
});

test("the file cap writes one marker, then nothing more that day", () => {
  const root = temp();
  const log = open(root, { ...LOG_DEFAULTS, fileMB: 16 });
  const big = "z".repeat(4 * 1024 * 1024);
  for (let i = 0; i < 6; i++) log.write("wire", { body: big });
  log.close();
  const all = lines(log.paths[0]);
  assert.equal(all.filter((l) => l.kind === "truncated").length, 1);
  assert.equal(all.at(-1).kind, "truncated");
  assert.ok(statSync(log.paths[0]).size <= 16 * 1024 * 1024 + 1024);
});

test("redaction by value: tokens in bodies and text, secret-named fields, base64 files", () => {
  const anthropic = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const openai = "sk-proj-" + "synthetic".repeat(6);
  const google = "ya29.a0AfH6SMBexampleexampleexample";
  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const png = Buffer.alloc(3000, 7).toString("base64");
  const out = redact({
    headers: { Authorization: `Bearer ${openai}`, "x-api-key": anthropic, cookie: "a=b" },
    access_token: google,
    refresh_token: "r-123",
    usage: { input_tokens: 10, output_tokens: 5, max_output_tokens: 99 },
    text: `my key is ${anthropic} and ${jwt} and Bearer ${google}`,
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
      { type: "input_image", image_url: `data:image/png;base64,${png}` },
    ],
  });
  const text = JSON.stringify(out);
  for (const secret of [anthropic, openai, google, jwt, "r-123", "a=b", png])
    assert.ok(!text.includes(secret), `${secret.slice(0, 12)} leaked`);
  assert.deepEqual(out.usage, { input_tokens: 10, output_tokens: 5, max_output_tokens: 99 });
  assert.deepEqual(Object.keys(out.content[0].source.data).sort(), [
    "base64",
    "bytes",
    "mime",
    "sha256",
  ]);
  assert.equal(out.content[0].source.data.mime, "image/png");
  assert.equal(out.content[0].source.data.bytes, 3000);
  assert.match(
    out.content[1].image_url,
    /^\[\{"base64":true,"mime":"image\/png","bytes":3000,"sha256":"[0-9a-f]{16}"\}\]$/,
  );
});

test("the file logger redacts what it writes", () => {
  const root = temp();
  const log = open(root);
  log.write("wire", { body: { auth: "x", text: "Bearer sk-abcdefghijklmnopqrstuvwxyz123" } });
  log.close();
  assert.ok(!readFileSync(log.paths[0], "utf8").includes("sk-abcdefghijklmnopqrstuvwxyz123"));
});

function seed(root, chatId, day, bytes) {
  mkdirSync(path.join(root, chatId), { recursive: true });
  writeFileSync(path.join(root, chatId, `${day}.jsonl`), "x".repeat(bytes));
}

test("retention: older days go, then the oldest days until the total fits; open files stay", () => {
  const root = temp();
  const now = new Date(2026, 11, 20, 12);
  const other = "8a7b6c5d-0000-4000-8000-000000000001";
  seed(root, CHAT, "2026-12-01", 100); // older than 14 days
  seed(root, CHAT, "2026-12-07", 100); // the 14th day back: kept
  seed(root, other, "2026-12-06", 100); // the 15th: removed
  seed(root, other, "2026-12-19", 100);
  writeFileSync(path.join(root, "notes.txt"), "left alone");
  assert.deepEqual(logsOverCaps(root, LOG_DEFAULTS, now), { files: 2, bytes: 200, days: 2 });
  assert.deepEqual(logUsage(root), { bytes: 400, days: 4 });
  assert.deepEqual(pruneLogs(root, LOG_DEFAULTS, now), { files: 2, bytes: 200 });
  assert.deepEqual(readdirSync(path.join(root, CHAT)), ["2026-12-07.jsonl"]);
  assert.deepEqual(readdirSync(path.join(root, other)), ["2026-12-19.jsonl"]);
  assert.ok(readdirSync(root).includes("notes.txt"));
  // Lowering the days to 3 removes 12-07; the total cap removes the oldest first.
  assert.deepEqual(logsOverCaps(root, { ...LOG_DEFAULTS, keepDays: 3 }, now), {
    files: 1,
    bytes: 100,
    days: 1,
  });
  const big = temp();
  seed(big, CHAT, "2026-12-18", 200 * 1024 * 1024);
  seed(big, other, "2026-12-19", 100 * 1024 * 1024);
  seed(big, CHAT, "2026-12-20", 10);
  assert.deepEqual(logsOverCaps(big, { ...LOG_DEFAULTS, totalMB: 256 }, now), {
    files: 1,
    bytes: 200 * 1024 * 1024,
    days: 1,
  });
  // A file that a reply writes now is never removed, even when it is the oldest.
  const live = temp();
  const log = open(live);
  log.write("start", {});
  assert.equal(pruneLogs(live, { ...LOG_DEFAULTS, keepDays: 3 }, new Date(2099, 0, 1)).files, 0);
  log.close();
  assert.equal(pruneLogs(live, { ...LOG_DEFAULTS, keepDays: 3 }, new Date(2099, 0, 1)).files, 1);
  assert.deepEqual(readdirSync(live), []);
});

test("a chat's folder: found while it has day files, removed with the chat", () => {
  const root = temp();
  assert.equal(chatLogFolder(root, CHAT), null);
  const log = open(root);
  log.write("start", {});
  assert.equal(chatLogFolder(root, CHAT), path.join(root, CHAT));
  assert.equal(chatLogFolder(root, "../etc"), null);
  removeChatLogs(root, CHAT);
  log.write("after", {}); // the writer was closed with the folder: nothing is written, nothing throws
  log.close();
  assert.deepEqual(readdirSync(root), []);
});

test(
  "a folder that can't be written: writes are dropped, the status says why, nothing throws",
  { skip: process.getuid?.() === 0 },
  () => {
    const root = temp();
    chmodSync(root, 0o500);
    try {
      const log = open(root);
      log.write("start", {});
      log.close();
      assert.match(logWriteError(root), /allowed/);
    } finally {
      chmodSync(root, 0o700);
    }
    const log = open(root);
    log.write("start", {});
    log.close();
    assert.equal(logWriteError(root), null);
    // No root at all: file@1 records nothing.
    assert.equal(
      loggers["file@1"].open(
        { chatId: CHAT, title: "", replyId: "r" },
        { root: null, caps: LOG_DEFAULTS },
      ),
      null,
    );
  },
);

test("console@1 prints a short line, sizes for bodies, and redacts", (t) => {
  const printed = [];
  t.mock.method(console, "log", (line) => printed.push(line));
  const log = loggers["console@1"].open(
    { chatId: CHAT, title: "", replyId: "abcdef0123" },
    { root: null, caps: LOG_DEFAULTS },
  );
  log.write("wire", {
    dir: "out",
    round: 2,
    body: { a: 1 },
    note: "Bearer sk-abcdefghijklmnopqrstuvwxyz123",
  });
  log.close();
  log.write("late", {});
  assert.deepEqual(printed, [
    `[jai-log] 5f0c2a8e abcdef01 wire dir=out round=2 body=<7 chars> note=[redacted]`,
  ]);
});

test("a day past wire traffic's share stays so when its file is opened again: one marker, then only events", () => {
  const root = temp();
  const big = "z".repeat(6 * 1024 * 1024);
  for (let reply = 0; reply < 4; reply++) {
    const log = open(root, { ...LOG_DEFAULTS, fileMB: 16 }, `r${reply}`);
    for (let i = 0; i < 3; i++) log.write("wire", { body: big });
    log.write("small", {});
    log.close();
  }
  const all = lines(path.join(root, CHAT, `${dayOf(new Date())}.jsonl`));
  const marker = all.findIndex((l) => l.kind === "truncated");
  assert.equal(all.filter((l) => l.kind === "truncated").length, 1);
  assert.equal(all[marker].scope, "wire");
  assert.deepEqual(
    all.slice(marker + 1).map((l) => [l.kind, l.reply]),
    [0, 1, 2, 3].map((reply) => ["small", `r${reply}`]),
  );
});

test("past wire traffic's share a day keeps its events, failures among them, until the cap", () => {
  const root = temp();
  const caps = { ...LOG_DEFAULTS, fileMB: 16 };
  const log = open(root, caps);
  for (let i = 0; i < 5; i++) log.write("wire", { body: "z".repeat(3 * 1024 * 1024) });
  log.write("attempt_failed", {
    message: "Claude Code stopped responding.",
    stderr: "socket hang up",
  });
  const event = "e".repeat(256 * 1024);
  for (let i = 0; i < 16; i++) log.write("tool_result", { body: event });
  log.write("end", { status: "failed" });
  log.close();
  const all = lines(log.paths[0]);
  const kinds = all.map((l) => l.kind);
  assert.deepEqual(
    all.filter((l) => l.kind === "truncated").map((l) => l.scope),
    ["wire", "all"],
  );
  // Four wire lines fit in 14 of 16 MB; the fifth is the marker.
  assert.equal(kinds.filter((k) => k === "wire").length, 4);
  assert.equal(all[kinds.indexOf("attempt_failed")].stderr, "socket hang up");
  assert.ok(kinds.indexOf("attempt_failed") > kinds.indexOf("truncated"));
  assert.equal(kinds.at(-1), "truncated");
  assert.ok(!kinds.includes("end"));
  assert.ok(statSync(log.paths[0]).size <= 16 * 1024 * 1024 + 1024);
  // Opened again, a day past its cap stays closed.
  const again = open(root, caps, "r2");
  again.write("end", {});
  again.close();
  assert.equal(lines(log.paths[0]).at(-1).kind, "truncated");
});

test("a day capped before the markers had a scope stays capped", () => {
  const root = temp();
  const file = path.join(root, CHAT, `${dayOf(new Date())}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      { t: "2026-12-09T10:00:00.000Z", kind: "file", chat: CHAT, title: "x", format: 1 },
      { t: "2026-12-09T10:00:01.000Z", chat: CHAT, reply: "r0", kind: "wire", body: "b" },
      { t: "2026-12-09T10:00:02.000Z", kind: "truncated", chat: CHAT, note: "full" },
    ]
      .map((l) => JSON.stringify(l) + "\n")
      .join(""),
  );
  const log = open(root);
  log.write("end", {});
  log.write("wire", {});
  log.close();
  assert.equal(lines(file).length, 3);
});

test("a reopened day finds its wire marker behind events longer than the scan's chunk", () => {
  const root = temp();
  const caps = { ...LOG_DEFAULTS, fileMB: 16 };
  const first = open(root, caps, "r0");
  for (let i = 0; i < 3; i++) first.write("wire", { body: "w".repeat(5 * 1024 * 1024) });
  // Longer than the reopen scan's 1 MB chunk, so the scan reads across chunks to reach the marker.
  first.write("tool_result", { body: "t".repeat(3 * 1024 * 1024) });
  first.close();
  const second = open(root, caps, "r1");
  second.write("wire", { body: "again" });
  second.write("end", {});
  second.close();
  assert.deepEqual(
    lines(first.paths[0]).map((l) => l.kind),
    ["file", "wire", "wire", "truncated", "tool_result", "end"],
  );
});

test("a wire marker that would cross the cap ends the day instead", () => {
  const root = temp();
  const log = open(root, { ...LOG_DEFAULTS, fileMB: 16 });
  log.write("wire", { body: "w".repeat(13 * 1024 * 1024) });
  // Events fill the file to within a marker's length of the cap.
  const room = 16 * 1024 * 1024 - statSync(log.paths[0]).size;
  log.write("tool_result", { body: "t".repeat(room - 200) });
  log.write("wire", { body: "late" });
  log.write("end", {});
  log.close();
  const all = lines(log.paths[0]);
  assert.deepEqual(
    all.filter((l) => l.kind === "truncated").map((l) => l.scope),
    ["all"],
  );
  assert.ok(statSync(log.paths[0]).size <= 16 * 1024 * 1024 + 512);
});

test("secrets named in a process's error output are redacted there, and ordinary text elsewhere is left alone", () => {
  const text = [
    "CLAUDE_CODE_OAUTH_TOKEN=abc123def456 MAX_TOKENS=4096",
    "proxy http://nick:hunter2@proxy.example.test:8080",
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    '{"x-api-key":"k-123456"}',
  ].join("\n");
  const redacted = [
    "CLAUDE_CODE_OAUTH_TOKEN=[redacted] MAX_TOKENS=4096",
    "proxy http://nick:[redacted]@proxy.example.test:8080",
    "Authorization: [redacted]",
    '{"x-api-key":"[redacted]"}',
  ].join("\n");
  assert.deepEqual(redact({ stderr: text, detail: text }), { stderr: redacted, detail: redacted });
  // In a wire body or a tool result the same words are prose or code.
  const prose = "## Basic examples\nThe password: must be long.\nconst apiKey = process.env.KEY;";
  assert.deepEqual(redact({ body: prose }), { body: prose });
});

test("redacting a diagnostic field stays fast whatever its text", () => {
  for (const text of ["a.".repeat(500_000), "foo-bar-".repeat(125_000), "TOKEN".repeat(200_000)]) {
    const started = performance.now();
    redact({ stderr: text });
    assert.ok(performance.now() - started < 1000, `${text.slice(0, 8)}…`);
  }
});

test("Antigravity's resource blobs are files too, and the total cap removes whole days", () => {
  const pdf = Buffer.alloc(3000, 1).toString("base64");
  const out = redact({
    resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: pdf },
  });
  assert.deepEqual([out.resource.blob.mime, out.resource.blob.bytes], ["application/pdf", 3000]);
  const root = temp();
  const other = "8a7b6c5d-0000-4000-8000-000000000002";
  seed(root, CHAT, "2026-12-18", 150 * 1024 * 1024);
  seed(root, other, "2026-12-18", 150 * 1024 * 1024);
  seed(root, CHAT, "2026-12-19", 10);
  // 300 MB over a 256 MB cap: the whole oldest day goes, both chats' files, not just enough of it.
  assert.deepEqual(logsOverCaps(root, { ...LOG_DEFAULTS, totalMB: 256 }, new Date(2026, 11, 20)), {
    files: 2,
    bytes: 300 * 1024 * 1024,
    days: 1,
  });
});
