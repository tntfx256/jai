import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { format, parseLog, summarise } from "../scripts/usage-report.mjs";

const scriptPath = fileURLToPath(new URL("../scripts/usage-report.mjs", import.meta.url));
const runUsage = (args) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });

test("the usage report totals replies, failures, compaction and time to first text by route", () => {
  const route = (model, account) => ({ provider: "claude", model, account });
  const log =
    [
      {
        at: "2026-11-21T10:00:00Z",
        status: "complete",
        preferred: "automatic",
        route: route("opus", "Work"),
        firstTextMs: 1000,
        totalMs: 4000,
        compactorCalls: 0,
        attempts: 1,
        inputTokens: 900,
      },
      {
        at: "2026-11-21T11:00:00Z",
        status: "complete",
        preferred: "automatic",
        route: route("opus", "Work"),
        firstTextMs: 3000,
        totalMs: 9000,
        compactorCalls: 2,
        attempts: 2,
      },
      {
        at: "2026-11-22T09:00:00Z",
        status: "complete",
        preferred: "pinned",
        route: route("sonnet", "Home"),
        firstTextMs: 500,
        totalMs: 1500,
        compactorCalls: 0,
        attempts: 1,
      },
      {
        at: "2026-11-22T09:05:00Z",
        status: "error",
        preferred: "pinned",
        route: route("sonnet", "Home"),
        quota: true,
        totalMs: 300,
        attempts: 2,
        compactorCalls: 3,
      },
      {
        at: "2026-11-22T09:06:00Z",
        status: "interrupted",
        preferred: "automatic",
        route: null,
        totalMs: 100,
      },
    ]
      .map(JSON.stringify)
      .join("\n") + "\nnot json\n";
  const summary = summarise(parseLog(log));
  assert.equal(summary.replies, 3);
  assert.equal(summary.days, 2);
  assert.deepEqual([summary.failed, summary.quotaFailures, summary.interrupted], [1, 1, 1]);
  assert.deepEqual(
    [
      summary.automatic,
      summary.retried,
      summary.compacted,
      summary.compactorCalls,
      summary.reportedSizes,
    ],
    [2, 2, 2, 5, 1],
  );
  // Three values: the middle one. Two values: the mean of both.
  assert.equal(summary.medianFirstTextMs, 1000);
  assert.equal(summary.worstFirstTextMs, 3000);
  assert.deepEqual(summary.routes[0], {
    route: "claude opus (Work)",
    replies: 2,
    medianFirstTextMs: 2000,
    worstFirstTextMs: 3000,
    medianTotalMs: 6500,
  });
  assert.equal(summarise(parseLog(log), { since: Date.parse("2026-11-22T00:00:00Z") }).replies, 1);
  assert.match(format(summary), /Replies: 3 over 2 days/);
  assert.match(format(summarise([])), /median n\/a/);
});

test("reflections are counted on their own and never as replies or failures", () => {
  const route = { provider: "claude", model: "opus", account: "Work" };
  const log = [
    {
      at: "2026-11-21T10:00:00Z",
      status: "complete",
      preferred: "automatic",
      route,
      firstTextMs: 1000,
      totalMs: 4000,
      attempts: 1,
    },
    { at: "2026-11-21T10:01:00Z", kind: "reflection", status: "complete", route, totalMs: 2000 },
    {
      at: "2026-11-21T10:02:00Z",
      kind: "reflection",
      status: "error",
      route,
      totalMs: 300,
      error: "bad json",
    },
    { at: "2026-11-21T10:03:00Z", kind: "reflection", status: "interrupted", route, totalMs: 100 },
  ];
  const summary = summarise(log);
  assert.deepEqual([summary.replies, summary.failed, summary.interrupted], [1, 0, 0]);
  assert.deepEqual(summary.reflections, { done: 1, failed: 1, interrupted: 1 });
  assert.equal(summary.routes[0].replies, 1);
  assert.match(format(summary), /Reflections: 1 done, 1 failed, 1 interrupted/);
});

test("usage report CLI filters by valid positive integer --days values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jai-usage-report-"));
  const logPath = join(dir, "usage-log.jsonl");
  const now = Date.now();
  const route = { provider: "claude", model: "opus", account: "Work" };
  const records = [
    {
      at: new Date(now - 12 * 3_600_000).toISOString(),
      status: "complete",
      preferred: "automatic",
      route,
      firstTextMs: 800,
      totalMs: 2000,
      attempts: 1,
    },
    {
      at: new Date(now - 4.5 * 86_400_000).toISOString(),
      status: "complete",
      preferred: "automatic",
      route,
      firstTextMs: 1200,
      totalMs: 3000,
      attempts: 1,
    },
    {
      at: new Date(now - 20 * 86_400_000).toISOString(),
      status: "complete",
      preferred: "automatic",
      route,
      firstTextMs: 1600,
      totalMs: 4000,
      attempts: 1,
    },
  ];
  await writeFile(logPath, records.map(JSON.stringify).join("\n") + "\n");
  try {
    for (const [args, expectedReplies] of [
      [[logPath], 3],
      [[logPath, "--days", "7"], 2],
      [["--days", "2", logPath], 1],
      [[logPath, "--days=7"], 2],
      [["--days=2", logPath], 1],
    ]) {
      const result = runUsage(args);
      assert.equal(
        result.status,
        0,
        `expected exit 0 for ${JSON.stringify(args)}, got ${result.status}: ${result.stderr}`,
      );
      assert.equal(result.stderr, "");
      assert.match(result.stdout, new RegExp(`^Replies: ${expectedReplies} over `));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("usage report CLI exits with status 1 and a clear stderr message on invalid --days values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jai-usage-report-"));
  const logPath = join(dir, "usage-log.jsonl");
  const route = { provider: "claude", model: "opus", account: "Work" };
  await writeFile(
    logPath,
    JSON.stringify({ at: new Date().toISOString(), status: "complete", route }) + "\n",
  );
  try {
    const cases = [
      [[logPath, "--days", "abc"], /Invalid --days value "abc"/],
      [[logPath, "--days", "0"], /Invalid --days value "0"/],
      [[logPath, "--days", "-2"], /Invalid --days value "-2"/],
      [[logPath, "--days"], /Missing value for --days/],
      [["--days"], /Missing value for --days/],
      [[logPath, "--days", "--other"], /Missing value for --days/],
      [[logPath, "--days", "1.5"], /Invalid --days value "1\.5"/],
      [[logPath, "--days", ""], /Invalid --days value ""/],
      [[logPath, "--days="], /Missing value for --days/],
      [[logPath, "--days=abc"], /Invalid --days value "abc"/],
      [[logPath, "--days=0"], /Invalid --days value "0"/],
      [[logPath, "--days=-2"], /Invalid --days value "-2"/],
      [[logPath, "--days=1.5"], /Invalid --days value "1\.5"/],
      [[logPath, "--days", "7", "--days", "abc"], /Invalid --days value "abc"/],
    ];
    for (const [args, pattern] of cases) {
      const result = runUsage(args);
      assert.equal(
        result.status,
        1,
        `expected exit 1 for ${JSON.stringify(args)}, got ${result.status}`,
      );
      assert.equal(
        result.stdout,
        "",
        `expected empty stdout for ${JSON.stringify(args)}, got: ${result.stdout}`,
      );
      assert.match(
        result.stderr,
        pattern,
        `unexpected stderr for ${JSON.stringify(args)}: ${result.stderr}`,
      );
      assert.match(result.stderr, /positive integer/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
