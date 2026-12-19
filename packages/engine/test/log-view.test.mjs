// The log viewer (docs/logging-slot-plan.md, step 5): scripts/log-view.mjs turns a day file into one page with every round's request
// and reply, the tool calls between them, and the note on what Claude Code adds unseen.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOG_DEFAULTS, loggers } from "../../plugins/logger/src/logging.ts";

const script = fileURLToPath(new URL("../../../scripts/log-view.mjs", import.meta.url));

test("a day file becomes a page with each round's request and reply", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "jai-log-view-"));
  const log = loggers["file@1"].open(
    { chatId: "c0ffee00-0000-4000-8000-000000000000", title: "Fix <the> loop", replyId: "reply-1" },
    { root, caps: LOG_DEFAULTS },
  );
  log.write("start", {
    preferred: "claude:claude-sonnet-5-5",
    persona: "agents-md@1",
    memory: "learned@3",
    text: "hi",
  });
  log.write("route", { attempt: 1, route: "claude:terminal:claude-sonnet-5-5" });
  log.write("wire", {
    attempt: 1,
    purpose: "reply",
    what: "argv",
    dir: "out",
    args: ["-p", "--model", "claude-sonnet-5-5"],
  });
  log.write("wire", {
    attempt: 1,
    purpose: "reply",
    what: "stdin",
    dir: "out",
    round: 0,
    message: { type: "user" },
  });
  log.write("wire", {
    attempt: 1,
    purpose: "reply",
    what: "block",
    dir: "in",
    round: 0,
    type: "tool_use",
    name: "StructuredOutput",
    json: '{"text":"Looking","tool_calls":[]}',
  });
  log.write("tool_call", { attempt: 1, name: "bash", arguments: { command: "ls" } });
  log.write("tool_result", { attempt: 1, name: "bash", status: "complete", content: "a.txt" });
  log.write("wire", {
    attempt: 1,
    purpose: "reply",
    what: "stdin",
    dir: "out",
    round: 1,
    message: { type: "user", n: 2 },
  });
  log.write("end", { status: "complete" });
  log.write("reflection_output", { verdicts: [], ops: [{ op: "add" }] });
  log.close();
  // An agent's turn writes its pointer into the starter's file under the agent's own reply: it is a note, not a reply of this chat.
  const pointer = loggers["file@1"].open(
    {
      chatId: "c0ffee00-0000-4000-8000-000000000000",
      title: "Fix <the> loop",
      replyId: "agent-reply",
    },
    { root, caps: LOG_DEFAULTS },
  );
  pointer.write("agent_turn", {
    agentChat: "a9",
    agentReply: "agent-reply",
    title: "Check links",
    files: ["/logs/a9/day.jsonl"],
  });
  pointer.close();
  const page = readFileSync(
    execFileSync(process.execPath, [script, log.paths[0]], { encoding: "utf8" }).trim(),
    "utf8",
  );
  assert.match(page, /<title>Fix &lt;the&gt; loop · \d{4}-\d{2}-\d{2}<\/title>/);
  for (const text of [
    "Round 0",
    "Round 1",
    "Claude Code flags",
    "message on stdin",
    "StructuredOutput",
    "Tool call bash",
    "Tool result bash · complete",
    "End · complete",
    "is not seen by JAI",
    "· 1 reply<",
    "Agent turn: Check links · its log: /logs/a9/day.jsonl",
    "Learning decided: 0 verdicts, 1 playbook changes",
  ])
    assert.ok(page.includes(text), text);
});
