#!/usr/bin/env node
// Summarise the daily-use log the Mac app writes: one JSON line per reply or background reflection, never message text.
// Usage: pnpm usage [path-to-usage-log.jsonl] [--days 7]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const defaultLog = join(
  homedir(),
  "Library",
  "Application Support",
  "jai-desktop",
  "usage-log.jsonl",
);

// The middle value, or the mean of the two middle values when the count is even.
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b),
    mid = sorted.length >> 1;
  return !sorted.length
    ? null
    : sorted.length % 2
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
};
const worst = (values) => (values.length ? Math.max(...values) : null);
const seconds = (ms) => (ms == null ? "n/a" : `${(ms / 1000).toFixed(1)} s`);

/** Group reply records by model and account, and total what matters for a keep-using-it decision. */
export function summarise(records, { since } = {}) {
  const all = records.filter(
    (r) => r && typeof r === "object" && (!since || Date.parse(r.at) >= since),
  );
  // A reflection on a finished turn is its own model call, not a reply: counted apart.
  const reflections = all.filter((r) => r.kind === "reflection");
  const kept = all.filter((r) => r.kind !== "reflection");
  const done = kept.filter((r) => r.status === "complete");
  const routes = new Map();
  for (const r of done) {
    const key = `${r.route?.provider ?? "?"} ${r.route?.model ?? "?"} (${r.route?.account ?? "?"})`;
    const row = routes.get(key) ?? { route: key, replies: 0, first: [], total: [] };
    row.replies++;
    if (Number.isFinite(r.firstTextMs)) row.first.push(r.firstTextMs);
    if (Number.isFinite(r.totalMs)) row.total.push(r.totalMs);
    routes.set(key, row);
  }
  const first = done.map((r) => r.firstTextMs).filter(Number.isFinite);
  return {
    replies: done.length,
    days: new Set(done.map((r) => String(r.at).slice(0, 10))).size,
    failed: kept.filter((r) => r.status === "error").length,
    interrupted: kept.filter((r) => r.status === "interrupted").length,
    quotaFailures: kept.filter((r) => r.quota).length,
    automatic: done.filter((r) => r.preferred === "automatic").length,
    retried: kept.filter((r) => r.attempts > 1).length,
    compacted: kept.filter((r) => r.compactorCalls > 0).length,
    compactorCalls: kept.reduce((n, r) => n + (r.compactorCalls || 0), 0),
    reportedSizes: done.filter((r) => Number.isFinite(r.inputTokens)).length,
    medianFirstTextMs: median(first),
    worstFirstTextMs: worst(first),
    reflections: {
      done: reflections.filter((r) => r.status === "complete").length,
      failed: reflections.filter((r) => r.status === "error").length,
      interrupted: reflections.filter((r) => r.status === "interrupted").length,
    },
    routes: [...routes.values()]
      .sort((a, b) => b.replies - a.replies)
      .map((row) => ({
        route: row.route,
        replies: row.replies,
        medianFirstTextMs: median(row.first),
        worstFirstTextMs: worst(row.first),
        medianTotalMs: median(row.total),
      })),
  };
}

export function parseLog(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function format(summary) {
  const lines = [
    `Replies: ${summary.replies} over ${summary.days} day${summary.days === 1 ? "" : "s"}`,
    `Failed: ${summary.failed} (${summary.quotaFailures} from quota), interrupted: ${summary.interrupted}`,
    `Automatic: ${summary.automatic} of ${summary.replies}, retried on another account: ${summary.retried}`,
    `Compaction: ${summary.compacted} replies, ${summary.compactorCalls} extra model calls`,
    `Provider-reported sizes: ${summary.reportedSizes} of ${summary.replies}`,
    `Reflections: ${summary.reflections.done} done, ${summary.reflections.failed} failed, ${summary.reflections.interrupted} interrupted`,
    `Time to first text: median ${seconds(summary.medianFirstTextMs)}, worst ${seconds(summary.worstFirstTextMs)}`,
    "",
    "By route:",
    ...summary.routes.map(
      (row) =>
        `  ${row.route}: ${row.replies} replies, first text median ${seconds(row.medianFirstTextMs)}, worst ${seconds(row.worstFirstTextMs)}, total median ${seconds(row.medianTotalMs)}`,
    ),
  ];
  return lines.join("\n");
}

export function parseArgs(args) {
  let days = null;
  let path = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--days" || arg.startsWith("--days=")) {
      const hasInline = arg.startsWith("--days=");
      const raw = hasInline ? arg.slice("--days=".length) : args[++i];
      if (raw === undefined || (hasInline ? raw === "" : raw.startsWith("--"))) {
        throw new Error("Missing value for --days; expected a positive integer (e.g. --days 7).");
      }
      const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(
          `Invalid --days value "${raw}"; expected a positive integer (e.g. --days 7).`,
        );
      }
      days = value;
    } else if (!arg.startsWith("--") && path == null) {
      path = arg;
    }
  }
  return { days, path };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  // pnpm runs this from apps/desktop; INIT_CWD is where the command was typed.
  const path = parsed.path
    ? resolve(process.env.INIT_CWD ?? process.cwd(), parsed.path)
    : defaultLog;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    console.error(`No usage log at ${path}`);
    process.exit(1);
  }
  console.log(
    format(
      summarise(parseLog(text), {
        since: parsed.days != null ? Date.now() - parsed.days * 86_400_000 : undefined,
      }),
    ),
  );
}
