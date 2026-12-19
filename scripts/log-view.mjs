#!/usr/bin/env node
// Turns a day file of the File logger (<userData>/logs/<chatId>/<YYYY-MM-DD>.jsonl, packages/plugins/logger/src/logging.ts) into one HTML page:
// per reply, its start, each attempt's route, and per round what JAI sent and what came back, with the tool calls between rounds.
//
//   node scripts/log-view.mjs <day file> [--reply <id>] [--out <page.html>]
//
// The page is written beside the day file unless --out names another place, and nothing leaves the machine.
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
const file = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
if (!file) {
  console.error("Usage: node scripts/log-view.mjs <day file> [--reply <id>] [--out <page.html>]");
  process.exit(2);
}
const only = flag("reply");
const out = flag("out") ?? join(dirname(file), basename(file).replace(/\.jsonl$/, "") + ".html");

const lines = [];
for (const [n, text] of readFileSync(file, "utf8").split("\n").entries()) {
  if (!text.trim()) continue;
  try {
    lines.push(JSON.parse(text));
  } catch {
    lines.push({ kind: "unreadable", line: n + 1 });
  }
}
const head = lines.find((l) => l.kind === "file");
// Lines of no reply of this chat: an agent's turn (stamped with the agent's own reply), the cap marker, unreadable lines.
const notes = lines.filter((l) => (!l.reply || l.kind === "agent_turn") && l.kind !== "file");
const replies = new Map();
for (const line of lines) {
  if (!line.reply || line.kind === "agent_turn" || (only && line.reply !== only)) continue;
  if (!replies.has(line.reply)) replies.set(line.reply, []);
  replies.get(line.reply).push(line);
}

const esc = (value) =>
  String(value).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const json = (value) => esc(JSON.stringify(value, null, 2));
const time = (t) => (t ? new Date(t).toLocaleTimeString() : "");
const size = (value) => {
  const n = JSON.stringify(value)?.length ?? 0;
  return n > 1024 ? `${Math.round(n / 1024)} KB` : `${n} chars`;
};

/** A one-line title for a line, and the part worth opening. */
function describe(line) {
  const { kind } = line;
  if (kind === "start")
    return [
      `Start · ${line.preferred ?? ""} · persona ${line.persona} · memory ${line.memory}`,
      line.text ?? line,
    ];
  if (kind === "route")
    return [`Attempt ${line.attempt}: ${line.route}${line.why ? ` (${line.why})` : ""}`, line];
  if (kind === "attempt_failed")
    return [
      `Attempt ${line.attempt} failed: ${line.code ?? ""} ${line.message}${line.beforeAnyWork ? " · before any work" : ""}`,
      line,
    ];
  if (kind === "wire") {
    const what = line.what;
    const arrow = line.dir === "out" ? "→ sent" : "← got";
    const tag = line.purpose && line.purpose !== "reply" ? ` [${line.purpose}]` : "";
    if (what === "argv") return [`${arrow} Claude Code flags${tag}`, line.args];
    if (what === "system")
      return [`${arrow} system prompt file${tag} · ${size(line.text)}`, line.text];
    if (what === "stdin")
      return [`${arrow} message on stdin${tag} · ${size(line.message)}`, line.message];
    if (what === "request") return [`${arrow} request body${tag} · ${size(line.body)}`, line.body];
    if (what === "block")
      return [
        `${arrow} ${line.type ?? "block"}${line.name ? ` ${line.name}` : ""}${tag}`,
        line.text ?? tryParse(line.json),
      ];
    if (what === "reply") return [`${arrow} reply${tag} · ${line.finish_reason ?? ""}`, line];
    if (what === "agent_message") return [`${arrow} agent text${tag}`, line.text];
    if (what === "jsonrpc") {
      const m = line.message ?? {};
      return [
        `${arrow} ${m.method ?? (m.result !== undefined ? "result" : m.error ? "error" : "message")}${tag}`,
        m,
      ];
    }
    if (what === "event") {
      const e = line.event ?? {};
      const type = e.type === "stream_event" ? e.event?.type : e.type;
      return [`${arrow} ${type ?? "event"}${e.subtype ? `:${e.subtype}` : ""}${tag}`, e];
    }
    return [`${arrow} ${what}${tag}`, line];
  }
  if (kind === "tool_call") return [`Tool call ${line.name}`, line.arguments];
  if (kind === "tool_result") return [`Tool result ${line.name} · ${line.status}`, line.content];
  if (kind === "steer") return ["Steering taken mid-turn", line];
  if (kind === "agent_turn")
    return [
      `Agent turn: ${line.title || line.agentChat} · its log: ${(line.files ?? []).join(", ")}`,
      line,
    ];
  if (kind === "reflection_start")
    return [`Learning from this turn (attempt ${line.attempt})`, line];
  if (kind === "reflection_output")
    return [
      `Learning decided: ${line.verdicts?.length ?? 0} verdicts, ${line.ops?.length ?? 0} playbook changes`,
      line,
    ];
  if (kind === "reflection_end") return [`Learning ${line.status}`, line];
  if (kind === "compaction") return [`Compaction on ${line.route}`, line];
  if (kind === "round")
    return [
      `Round ${line.n} done · in ${line.inputTokens ?? "?"} · out ${line.outputTokens ?? "?"} tokens · ${line.ms ?? "?"} ms`,
      line,
    ];
  if (kind === "end")
    return [`End · ${line.status}${line.message ? ` · ${line.message}` : ""}`, line];
  if (kind === "truncated") return ["The day's file reached its cap here", line];
  return [kind, line];
}
function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const body = [...replies.entries()]
  .map(([reply, items]) => {
    const start = items.find((l) => l.kind === "start");
    const end = items.findLast((l) => l.kind === "end");
    const usesClaude = items.some((l) => l.kind === "wire" && l.what === "argv");
    let round;
    const rows = items
      .map((line) => {
        const [title, detail] = describe(line);
        let divider = "";
        if (line.kind === "wire" && line.round !== undefined && line.round !== round) {
          round = line.round;
          divider = `<h3>Round ${round}${line.attempt ? ` · attempt ${line.attempt}` : ""}</h3>`;
        }
        const shown = typeof detail === "string" ? esc(detail) : json(detail);
        return `${divider}<details class="${esc(line.kind)} ${esc(line.dir ?? "")}"><summary><span class="t">${time(line.t)}</span> ${esc(title)}</summary><pre>${shown}</pre></details>`;
      })
      .join("\n");
    return `<section><h2>Reply ${esc(reply.slice(0, 8))} · ${time(start?.t)} · ${esc(end?.status ?? "no end")}</h2>
${usesClaude ? `<p class="note">Claude Code builds each model request itself from what is shown here. What it adds (its own system blocks, the StructuredOutput tool, thinking settings, headers) is not seen by JAI.</p>` : ""}
${rows}</section>`;
  })
  .join("\n");

writeFileSync(
  out,
  `<!doctype html><meta charset="utf-8"><title>${esc(head?.title || "JAI log")} · ${esc(basename(file, ".jsonl"))}</title>
<style>
body{font:13px/1.45 -apple-system,system-ui,sans-serif;margin:24px auto;max-width:1100px;padding:0 16px;color:#1d1d1f;background:#fbfbfd}
@media(prefers-color-scheme:dark){body{color:#e8e8ed;background:#1c1c1e}details{background:#2c2c2e!important}.note{background:#3a3220!important}}
h1{font-size:20px}h2{font-size:16px;margin-top:32px}h3{font-size:13px;margin:18px 0 6px;color:#86868b}
details{background:#fff;border-radius:8px;margin:4px 0;padding:6px 10px}
details.out summary::before{content:"";}summary{cursor:pointer}.t{color:#86868b;font-variant-numeric:tabular-nums}
details.attempt_failed summary,details.end summary{font-weight:600}
pre{white-space:pre-wrap;word-break:break-word;max-height:480px;overflow:auto;font:12px ui-monospace,Menlo,monospace}
.note{background:#fff8e1;border-radius:8px;padding:8px 10px}
</style>
<h1>${esc(head?.title || "Untitled chat")} · ${esc(basename(file, ".jsonl"))}</h1>
<p>Chat ${esc(head?.chat ?? "")} · ${replies.size} ${replies.size === 1 ? "reply" : "replies"}</p>
${body}
${notes.length ? `<section><h2>Agent turns and notes</h2>${notes.map((line) => `<details class="${esc(line.kind)}"><summary><span class="t">${time(line.t)}</span> ${esc(describe(line)[0])}${line.line ? ` (line ${line.line})` : ""}</summary><pre>${json(line)}</pre></details>`).join("\n")}</section>` : ""}`,
);
console.log(out);
