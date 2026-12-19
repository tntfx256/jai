// Records every request the engine sends, per context choice, so two builds can be compared byte for byte.
// Usage: node request-capture.mjs <packages/engine dir> <out.json>   (then: node request-compare.mjs a.json b.json)
// Besides the request text, it keeps a hash of each message's records of earlier replies (`exchange`) and of its flags
// (`instructions`, `operating`, `choice`, `userInstructions`), which the bench's text does not show.
// Take it on the commit before a change and again on the changed one: `request-compare.mjs` must say `differ 0`. The files are 1.3 MB each
// and are not kept; take the first from the commit before the change (twice, to see which cases differ between two runs of one build).
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const [engineDir, out] = process.argv.slice(2);
const at = (p) => import(pathToFileURL(join(engineDir, p)).href);
const { createWorld } = await at("bench/harness.mjs");
const { tasks } = await at("bench/tasks.mjs");

const plain = (seed, n) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n);
// Large tool results (cut on arrival) and a long chat (folds), which the bench's own tasks do not reach.
const heavy = {
  name: "large-results",
  about: "",
  world: () => ({
    model: async ({ round, compaction }) =>
      compaction
        ? {
            text: `<analysis>a</analysis><summary>${plain("decided earlier", 900)}</summary>\n## Goal & Constraints\nx\n## Files & Artifacts\nx\n## Decisions & Evidence\nx\n## Failed Attempts / Avoid\nx\n## Current State & Next Step\nx`,
          }
        : round < 3
          ? {
              calls: [
                {
                  id: `big_${++serial}`,
                  name: "lookup",
                  arguments: { key: String([20000, 60000, 130000][round]) },
                },
              ],
            }
          : { text: plain("done with that", 600) },
  }),
  async run({ engine, send }) {
    const chat = engine.createChat("chat");
    for (let i = 0; i < 9; i++)
      await send(chat.id, `Step ${i}: ${plain("run it and tell me", 2000)}`);
  },
};
let serial = 0;

const normalise = (text, dir) =>
  text
    .replace(/\b(call|big)_\d+/g, "$1_N")
    .replace(/\b(First|Second) part\b/g, "X part")
    // Which of two agents running at once finishes first.
    .replace(/(Your agents \(your latest 10\):).*?(?="\},|"\}\])/g, "$1 …")
    .replaceAll(dir, "<dir>")
    .replaceAll(tmpdir(), "<tmp>")
    .replace(/jai-bench(-home)?-\w{6}/g, "jai-bench$1-X")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?Z?/g, "<time>")
    .replace(
      /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? [A-Z][a-z]+ \d{1,2},? \d{4}(,? (at )?\d{1,2}:\d\d(:\d\d)?( ?[AP]M)?)?/g,
      "<date>",
    );

const all = {};
for (const context of ["jai@1", "claude-code@1", "codex@1"])
  for (const window of [null, 40_000, 100_000])
    for (const provider of ["bench", "claude"])
      for (const task of [...tasks, heavy])
        for (const toolTrace of [null, "kept"]) {
          const options = task.world?.() ?? {};
          const contextWindow = window ?? options.contextWindow ?? 200_000;
          serial = 0;
          const world = createWorld({
            ...options,
            contextWindow,
            engineOptions: {
              ...options.engineOptions,
              contextOverride: context,
              ...(toolTrace ? { toolTrace } : {}),
              routes: [
                { id: "bench", provider, model: "scripted", contextWindow, supportsImages: true },
              ],
            },
          });
          if (task === heavy) {
            world.engine.toolRegistry.register("lookup", {
              id: "big-lookup",
              version: "1",
              execute: async ({ key }) => ({ content: "a".repeat(+key) }),
            });
            world.engine.toolRegistry.select({ lookup: "big-lookup@1" });
          }
          const key = `${context}|${window ?? "own"}|${provider}|${task.name}|${toolTrace ?? "task"}`;
          // The bench's transport leaves out the records of earlier replies (`exchange`), so they are taken from the request itself.
          const exchanges = [];
          const flags = [];
          let withRecords = 0;
          const run = world.engine.transport.run.bind(world.engine.transport);
          world.engine.transport.run = (request) => {
            const records = request.messages.map((m) => m.exchange ?? null);
            if (records.some(Boolean)) withRecords++;
            const text = normalise(JSON.stringify(records), world.dir);
            exchanges.push(
              process.env.FULL === key ? text : createHash("sha256").update(text).digest("hex"),
            );
            const marks = JSON.stringify(
              request.messages.map((m) => [
                m.role,
                m.instructions ?? null,
                m.operating ?? null,
                m.choice ?? null,
                m.userInstructions ?? null,
              ]),
            );
            flags.push(
              process.env.FULL === key ? marks : createHash("sha256").update(marks).digest("hex"),
            );
            return run(request);
          };
          let error;
          try {
            await task.run({
              ...world,
              send: async (chatId, text, o) => {
                const r = await world.engine.send(chatId, text, undefined, o);
                await world.engine.whenIdle();
                return r;
              },
            });
          } catch (e) {
            error = String(e?.message ?? e).slice(0, 200);
          }
          await world.engine.whenIdle();
          const status = world.engine.db
            .prepare(
              "SELECT status, count(*) n FROM messages WHERE role='assistant' GROUP BY status ORDER BY status",
            )
            .all();
          all[key] = {
            error: error && normalise(error, world.dir),
            status,
            summaries: world.requests.filter((r) => r.compaction).length,
            // Marks the paths a run took; the requests themselves are kept as hashes (FULL=<case key> keeps one case's text to read).
            marks: Object.fromEntries(
              [
                ["claudeLead", "ran out of room"],
                ["codexPrefix", "Another language model"],
                ["cut", "tokens truncated"],
              ].map(([name, text]) => [
                name,
                world.requests.filter((r) => r.text.includes(text)).length,
              ]),
            ),
            exchanges,
            flags,
            withRecords,
            requests: world.requests.map((r) => {
              const text = normalise(r.text, world.dir);
              return process.env.FULL === key
                ? text
                : createHash("sha256").update(text).digest("hex");
            }),
          };
          await world.engine.shutdown();
          world.engine.close();
        }
writeFileSync(out, JSON.stringify(all));
const rows = Object.entries(all);
console.log(
  "cases",
  rows.length,
  "requests",
  rows.reduce((n, [, v]) => n + v.requests.length, 0),
  "summaries",
  rows.reduce((n, [, v]) => n + v.summaries, 0),
  "errors",
  rows.filter(([, v]) => v.error).length,
);
