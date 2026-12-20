import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { PdfExtractor } from "@jai/engine/pdf";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { routers } from "@jai/router-plugin/routers";

// The routing replay: a golden record of what Automatic and pinned turns do, taken through the real ChatEngine with fake routes and a
// fake transport (no accounts, no keys, no provider calls). Every case runs under both routers (the `router` setting) unless it says
// otherwise. For each one the record lists, in order, what the slot's `route` (the pick) was given, what it chose, every request the transport
// received (route, account, model, effort, wire model, a hash of the request, the route reason, the error it threw), and the stored
// replies, with their metrics as the JSON string the engine wrote, so the order of its keys counts.
//
// The engine is built the same way in every case (the one `new ChatEngine` below), so the same file proves a change to how the engine
// plans: the golden must not move. Rewrite it only on purpose: `UPDATE_GOLDEN=1 node --test test/routing-replay.test.mjs`.
//
// Which case covers which part of the router's work (docs/harness-architecture.md, step 3):
//   plan, once per turn, Automatic only ... rows, stuck, agent, continuation-*, pinned-*, no-router, custom-pick
//   admit, on every pass ................... defaults, older-model, task-class, effort-*, failover-*, google-*, key-pass-*, default-moves
//   effortFor, on every pass ............... effort-*, media-by-effort, media-nothing, pdf
//   keepsModel, same-model failover ........ failover-same-*, failover-lacks-effort
//   turnEffort, cooldown and key pass ...... cooldown-*, key-pass-*
//   record, when the reply is written ...... every case: the stored metrics (router, routePlan, routeWhy)
//   route, once per pass (the pick itself) .. pinned-*, custom-pick*, no-router*, foreign-*, and every case that picks
//   the engine's own check of the pick ..... foreign-route
//
// Not covered here, as nothing a case can see changes: whether the first admission of a pass gives the saved default its place
// (`useDefault`); the router unit tests (router-slots.test.mjs) cover it.

process.env.TZ = "UTC";
const GOLDEN = new URL("./routing-replay.golden.json", import.meta.url);
const ROUTERS = ["cards@1", "keywords@1"];

const LEVELS = ["low", "medium", "high", "xhigh"];
const gpt = (model, account = "A", extra = {}) => ({
  id: `codex:plan:${account}:${model}`,
  provider: "codex",
  model,
  account,
  identity: account,
  efforts: LEVELS,
  defaultEffort: "medium",
  contextWindow: 200_000,
  ...extra,
});
const claude = (model, name, extra = {}) => ({
  id: `claude:plan:C:${model}`,
  provider: "claude",
  model,
  displayName: name,
  account: "C",
  identity: "C",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  contextWindow: 200_000,
  supportsImages: true,
  supportsPdf: true,
  ...extra,
});
const google = (model, name, extra = {}) => ({
  id: `antigravity:plan:G:${model}`,
  provider: "antigravity",
  model,
  displayName: name,
  account: "G",
  identity: "G",
  efforts: ["low", "high"],
  defaultEffort: "low",
  contextWindow: 200_000,
  ...extra,
});
const keyed = (provider, model, extra = {}) => ({
  id: `${provider}:default:k:${model}`,
  provider,
  identity: "k",
  account: provider,
  model,
  billing: "key",
  efforts: ["low", "medium", "high"],
  ...extra,
});
const NEMOTRON = keyed("openrouter", "nvidia/nemotron-3.5-super-vl:free", { supportsImages: true });
const GLM = keyed("orcarouter", "z-ai/glm-5.3-flash-free");

const FLEET = [
  gpt("gpt-6.2-astra", "A"),
  gpt("gpt-6.2-astra", "B"),
  gpt("gpt-6.2-sol", "A"),
  gpt("gpt-6.2-sol", "B"),
  gpt("gpt-6.1-terra", "A", { supportsImages: true }),
  gpt("gpt-6.1-terra", "B", { supportsImages: true }),
  gpt("gpt-6-luna", "A", { efforts: LEVELS.slice(0, 3), defaultEffort: "low" }),
  gpt("gpt-6-luna", "B", { efforts: LEVELS.slice(0, 3), defaultEffort: "low" }),
  gpt("gpt-6.1-sol", "A"),
  claude("claude-opus-5-5", "Opus 5.5"),
  claude("claude-sonnet-5-5", "Sonnet 5.5"),
  NEMOTRON,
  GLM,
];
const only = (...models) => FLEET.filter((r) => models.some((m) => r.model === m));
// What usage the accounts show, fixed: Automatic picks among accounts by it.
const QUOTA = {
  "codex:plan:A:gpt-6.2-sol": { usedPercent: 70, lastUsedAt: 50 },
  "codex:plan:B:gpt-6.2-sol": { usedPercent: 20, lastUsedAt: 40 },
  "codex:plan:A:gpt-6-luna": { usedPercent: 10, lastUsedAt: 30 },
  "codex:plan:B:gpt-6-luna": { usedPercent: 10, lastUsedAt: 20 },
  "codex:plan:A:gpt-6.2-astra": { usedPercent: 5, lastUsedAt: 10 },
};

const limited = () => Object.assign(new Error("Rate limited"), { code: "RATE_LIMITED" });
const exhausted = (route) =>
  Object.assign(new Error("Usage limit reached"), { code: "QUOTA_EXHAUSTED", scope: route.model });
const PNG = (() => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(64, 16);
  png.writeUInt32BE(64, 20);
  return png;
})();
const PDF = Buffer.from("%PDF-1.7\n%doc\n1 0 obj\n<<>>\nendobj\n");
const RESETS = Date.parse("2030-01-01T00:00:00Z");
/** Route ids, without the part every route of the fixtures shares. */
const short = (id) => id.replace(/^([a-z]+):(plan|default):/, "$1:");
const ids = (routes = []) => routes.map((r) => short(r.id));
const pointer = (route) =>
  route && {
    id: short(route.id),
    account: route.account ?? null,
    model: route.model ?? null,
    effort: route.effort ?? null,
    wireModel: route.wireModel ?? null,
  };

/** Text with what differs from run to run (paths, ids, times) taken out. */
const steady = (text, dir) =>
  String(text)
    .replaceAll(dir, "<dir>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z?/g, "<time>")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d\d:\d\d\s?[AP]M\b/g, "<when>");
/** The metrics the engine wrote, as its own JSON text, with the three timings set to 0 (the key order stays). */
const metricsText = (text, dir) => {
  const metrics = JSON.parse(text ?? "{}");
  for (const key of ["firstTextMs", "totalMs", "prepareMs"]) if (key in metrics) metrics[key] = 0;
  return steady(JSON.stringify(metrics), dir);
};
const hashOf = (request, dir) =>
  createHash("sha256")
    .update(
      steady(
        JSON.stringify({
          purpose: request.purpose ?? null,
          route: pointer(request.route),
          messages: request.messages,
          tools: request.tools?.definitions?.map((d) => d.name) ?? null,
          retryRateLimits: request.retryRateLimits ?? null,
          userTurn: request.userTurn ?? null,
          chatPick: request.chatPick ?? null,
          contextBudget: request.contextBudget ?? null,
        }),
        dir,
      ),
    )
    .digest("hex")
    .slice(0, 16);

/**
 * Plays one case. `spec`:
 *   routes   the routes the fake providers list: an array, or a function of the discovery count (0, 1, ...)
 *   router   the pick (`route`) every slot is given: the plugin's own (default), a function of it, or null for an engine given no slots
 *   setting  the saved `router` setting (a case runs once under each)
 *   turns    what is sent: { text, preferred, effort, taskClass, image, pdf, folder, newChat, before(ctx), after(ctx) }
 *   run      answers a reply's request: run(request, ctx) returns text or throws
 *   cooldowns  the transport's cooldown list, as a function of ctx
 *   settings the engine's saved settings (automaticQuick ...)
 *   agents   true: the engine has tools, so a reply can start an agent
 */
async function play(spec, setting) {
  const dir = mkdtempSync(join(tmpdir(), "jai-routing-replay-"));
  const ctx = { discoveries: 0, runs: 0, engine: null, chatId: null, dir };
  const trace = [];
  const tools = spec.agents
    ? createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} })
    : null;
  const routesOf = typeof spec.routes === "function" ? spec.routes : () => spec.routes ?? FLEET;
  /** The pick wrapped to trace what it was given and what it chose; `pick` is a slot's own `route` or the case's replacement. */
  const traced = (pick) => async (input) => {
    const entry = {
      routes: ids(input.routes),
      saved: ids(input.savedRoutes),
      preferred: input.preferred ?? null,
      effort: input.effort ?? null,
      taskClass: input.taskClass ?? null,
      defaults: input.defaults ?? null,
      plan: input.plan ? { ...input.plan } : null,
      keys: input.keys ?? null,
      spread: input.maxRunsPerAccount !== undefined,
      quotaFor: typeof input.quotaFor,
    };
    try {
      const chosen = await pick(input);
      trace.push({
        pick: entry,
        chose: chosen?.route ? short(chosen.route.id) : null,
        reason: chosen?.reason ?? null,
      });
      return chosen;
    } catch (error) {
      trace.push({ pick: entry, pickError: steady(error.message, dir) });
      throw error;
    }
  };
  // Each slot keeps its own plan, admission and efforts, and its own `route` is the one traced, so the built-ins' real binding runs.
  const slots =
    spec.router === null
      ? null
      : Object.fromEntries(
          Object.entries(routers).map(([tag, slot]) => [
            tag,
            { ...slot, route: traced(spec.router ?? slot.route) },
          ]),
        );
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: () => routesOf(ctx.discoveries++, ctx),
    ...(slots ? { routers: slots } : {}),
    ...(tools ? { toolRegistry: tools } : {}),
    ...(spec.pdf ? { pdfExtractor: pdfExtractor(spec.pdf) } : {}),
    transport: {
      quotaFor: (route) => QUOTA[route.id],
      isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
      ...(spec.cooldowns ? { cooldowns: () => spec.cooldowns(ctx) } : {}),
      async run(request) {
        const reply = !request.purpose;
        const entry = {
          run: request.purpose ?? "reply",
          route: pointer(request.route),
          request: hashOf(request, dir),
        };
        if (reply) {
          entry.reason = steady(
            engine.db
              .prepare(
                "SELECT route_reason AS r FROM messages WHERE role='assistant' AND status='streaming' ORDER BY rowid DESC LIMIT 1",
              )
              .get()?.r ?? "",
            dir,
          );
        }
        trace.push(entry);
        if (!reply) return '{"loop": false, "confidence": 0}';
        const n = ctx.runs++;
        try {
          return (await spec.run?.(request, { ...ctx, n })) ?? "ok";
        } catch (error) {
          entry.error = steady(error.message, dir);
          throw error;
        }
      },
    },
  });
  ctx.engine = engine;
  const settings = { router: setting, ...spec.settings };
  for (const [key, value] of Object.entries(settings)) engine.setSetting(key, value);
  try {
    for (const turn of spec.turns) {
      if (turn.newChat || !ctx.chatId) {
        ctx.chatId = engine.createChat().id;
        if (turn.effort) engine.setPreferredEffort(ctx.chatId, turn.effort);
        if (turn.taskClass)
          engine.db
            .prepare("UPDATE chats SET task_class=? WHERE id=?")
            .run(turn.taskClass, ctx.chatId);
        if (turn.folder) {
          const folder = join(dir, "folder");
          mkdirSync(folder, { recursive: true });
          engine.db
            .prepare("UPDATE chats SET workspace_path=?,workspace_root=? WHERE id=?")
            .run(folder, folder, ctx.chatId);
        }
      }
      await turn.before?.(ctx);
      const attachmentIds = [];
      for (const [kind, file] of [
        ["image", { filename: "shot.png", bytes: PNG }],
        ["pdf", { filename: "paper.pdf", bytes: PDF }],
      ])
        if (turn[kind]) attachmentIds.push((await engine.addDraftAttachment(ctx.chatId, file)).id);
      try {
        await engine.send(
          ctx.chatId,
          turn.text,
          turn.preferred ?? "automatic",
          attachmentIds.length ? { attachmentIds } : {},
        );
      } catch (error) {
        trace.push({ thrown: steady(error.message, dir) });
      }
      await engine.whenIdle();
      await turn.after?.(ctx);
    }
    const replies = engine.db
      .prepare(
        "SELECT route, route_reason AS reason, status, error, metrics FROM messages WHERE role='assistant' ORDER BY rowid",
      )
      .all()
      .map((row) => ({
        status: row.status,
        route: row.route ? JSON.parse(row.route) : null,
        reason: steady(row.reason ?? "", dir),
        error: row.error ? steady(row.error, dir) : null,
        metrics: metricsText(row.metrics, dir),
      }));
    return { trace, replies };
  } finally {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
}
/** A PDF reader that finds `pages` pages in every file. */
function pdfExtractor(pages) {
  const extractor = new PdfExtractor({ platform: "linux" });
  extractor.extract = async () => ({ pageCount: pages, text: "Quarterly summary text" });
  return extractor;
}

const turn = (text, extra = {}) => ({ text, ...extra });
const fresh = (text, extra = {}) => turn(text, { newChat: true, ...extra });
const LONG = "Tell me about " + "the history of maps ".repeat(30);
const RECORDED = "Checkpoint: read 40 files, next: edit store.js";
const checkpoint = (text = RECORDED) => ({ content: text, checkpoint: true });
const isAgentRequest = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));

/** Every case: name -> spec (or a function of the router setting that gives one). */
const CASES = {
  // Each row of cards@1's table, and what keywords@1 makes of the same words.
  rows: {
    turns: [
      fresh("what's the capital of Peru?"),
      fresh("translate this paragraph into Turkish: " + "word ".repeat(100)),
      fresh(LONG),
      fresh("fix the bug in src/store.ts"),
      fresh("hi", { folder: true }),
      fresh("what is this?", { image: true }),
      fresh("analyze why the cache misses"),
      fresh("Please do the following.\n" + "Add one more section about the dates.\n".repeat(60)),
      fresh("Bu dağıtık işlemin neden kilitlendiğini bul"),
    ],
  },
  stuck: {
    turns: [
      fresh("build it"),
      turn("that's wrong"),
      turn("still wrong"),
      turn("wrong again"),
      turn("fine, now rename the button"),
    ],
    run: (request, { n }) => {
      if (n < 3) throw new Error("boom");
      return "ok";
    },
  },
  "tier-fallback": {
    routes: only("gpt-6.2-sol", "gpt-6-luna"),
    turns: [
      fresh("what is this?", { image: true }),
      fresh("analyze why the cache misses"),
      fresh("build it"),
      turn("that's wrong"),
      turn("still wrong"),
    ],
  },
  "no-card": {
    routes: [
      gpt("custom-model", "A", { efforts: undefined, defaultEffort: undefined }),
      gpt("custom-model", "B", { efforts: undefined, defaultEffort: undefined }),
    ],
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
  },
  "model-lacks-planned-effort": {
    routes: [
      gpt("gpt-6.2-astra", "A", { efforts: ["low", "medium", "high"] }),
      gpt("gpt-6.2-sol", "A", { efforts: ["medium"] }),
      gpt("gpt-6-luna", "A", { efforts: ["low"], defaultEffort: "low" }),
    ],
    turns: [
      fresh("build it"),
      turn("that's wrong"),
      turn("still wrong"),
      turn("wrong again"),
      fresh("analyze why the cache misses"),
      fresh("what's the capital of Peru?"),
    ],
  },
  // The saved defaults of keywords@1, an older saved model, a task class.
  defaults: {
    settings: { automaticQuick: "codex:gpt-6.1-terra", automaticReasoning: "codex:gpt-6.2-sol" },
    turns: [
      fresh("what's the capital of Peru?"),
      fresh("analyze why the cache misses"),
      fresh("fix the bug in src/store.ts"),
    ],
  },
  "older-model": {
    settings: { automaticQuick: "codex:gpt-6.1-sol", automaticReasoning: "codex:gpt-6.1-sol" },
    turns: [fresh("what's the capital of Peru?"), fresh("analyze why the cache misses")],
  },
  "older-model-then-gone": {
    settings: { automaticQuick: "codex:gpt-6.1-sol" },
    routes: (pass) => (pass < 1 ? FLEET : FLEET.filter((r) => r.model !== "gpt-6.1-sol")),
    turns: [fresh("what's the capital of Peru?")],
    run: () => {
      throw limited();
    },
  },
  "task-class": {
    turns: [
      fresh("what's the capital of Peru?", { taskClass: "reasoning" }),
      fresh("analyze why the cache misses", { taskClass: "quick" }),
    ],
  },
  "effort-chat": {
    turns: [
      fresh("what's the capital of Peru?", { effort: "high" }),
      fresh("analyze why the cache misses", { effort: "low" }),
      fresh("fix the bug in src/store.ts", { effort: "xhigh" }),
      fresh("fix the bug in src/store.ts", { effort: "max" }),
    ],
  },
  "effort-differs-from-plan": {
    routes: [
      gpt("gpt-6.2-sol", "A", { efforts: ["low", "high"], defaultEffort: "low" }),
      gpt("gpt-6-luna", "A", { efforts: ["low", "high"], defaultEffort: "low" }),
    ],
    turns: [
      fresh("what's the capital of Peru?", { effort: "high" }),
      fresh("analyze why the cache misses", { effort: "low" }),
      fresh("fix the bug in src/store.ts", { effort: "medium" }),
    ],
  },
  // Pinned turns: no plan, no record, the legacy effort of an older route id.
  "pinned-model": {
    turns: [
      fresh("fix the bug in src/store.ts", { preferred: "codex:gpt-6.2-sol" }),
      fresh("hi", { preferred: "codex:gpt-6-luna", effort: "high" }),
      fresh("hi", { preferred: "claude:claude-opus-5-5", effort: "low" }),
      fresh("what is this?", { preferred: "codex:gpt-6.1-terra", image: true }),
      fresh("hi", { preferred: "codex:plan:B:gpt-6.2-sol" }),
    ],
  },
  "pinned-legacy-effort": {
    routes: [
      gpt("gpt-6.2-sol", "A", {
        legacyEfforts: { "codex:gpt-6.2-sol-high": "high", "codex:gpt-6.2-sol-low": "low" },
        effortModels: { high: "gpt-6.2-sol-high", low: "gpt-6.2-sol-low", medium: "gpt-6.2-sol" },
      }),
      gpt("gpt-6-luna", "A"),
    ],
    turns: [
      fresh("hi", { preferred: "codex:gpt-6.2-sol-high" }),
      fresh("hi", { preferred: "codex:gpt-6.2-sol-low", effort: "medium" }),
      fresh("hi", { preferred: "codex:gpt-6.2-sol" }),
    ],
  },
  "pinned-failover": {
    turns: [fresh("hi", { preferred: "codex:gpt-6.2-sol" })],
    run: (request, { n }) => {
      if (n === 0) throw limited();
      return "ok";
    },
  },
  "pinned-unavailable": {
    turns: [fresh("hi", { preferred: "codex:gpt-9" }), fresh("hi", { preferred: "claude:fable" })],
  },
  // Failover.
  "failover-same-model": {
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
    run: (request, { n }) => {
      if (n === 0 || n === 2) throw limited();
      return "ok";
    },
  },
  "failover-model-switch": {
    routes: [...only("gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra"), ...only("claude-opus-5-5")],
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
    run: (request) => {
      if (request.route.model === "gpt-6.2-sol" || request.route.model === "gpt-6-luna")
        throw exhausted(request.route);
      return "ok";
    },
  },
  "failover-every-model": {
    turns: [fresh("what's the capital of Peru?")],
    run: (request) => {
      throw exhausted(request.route);
    },
  },
  "failover-lacks-effort": {
    // Account B of the first model lacks the effort the first pass admitted: it is not "the same model" for the next try under
    // keywords@1, which asks for the exact level. The other models offer it.
    routes: [
      gpt("gpt-6-luna", "A", { efforts: LEVELS, defaultEffort: "low" }),
      gpt("gpt-6-luna", "B", { efforts: ["low", "medium"], defaultEffort: "low" }),
      gpt("gpt-6.2-sol", "A"),
      gpt("gpt-6.2-sol", "B"),
    ],
    turns: [
      fresh("what's the capital of Peru?", { effort: "xhigh" }),
      fresh("what's the capital of Peru?", { effort: "high" }),
      fresh("what's the capital of Peru?", { effort: "medium" }),
    ],
    run: (request, { n }) => {
      if (n === 0 || n === 2 || n === 4) throw limited();
      return "ok";
    },
  },
  "failover-keeps-plan-effort": {
    routes: [
      gpt("gpt-6.2-sol", "A", { efforts: ["low", "medium", "high"] }),
      gpt("gpt-6.2-sol", "B", { efforts: ["low"], defaultEffort: "low" }),
      gpt("gpt-6.2-sol", "C", { efforts: undefined, defaultEffort: undefined }),
      gpt("gpt-6-luna", "A", { efforts: ["low", "medium"] }),
    ],
    turns: [fresh("analyze why the cache misses"), fresh("what's the capital of Peru?")],
    run: (request, { n }) => {
      if (n === 0 || n === 1 || n === 3) throw limited();
      return "ok";
    },
  },
  "stalled-reply": {
    turns: [fresh("what's the capital of Peru?")],
    run: (request, { n }) => {
      if (n === 0) throw Object.assign(new Error("The model service stopped"), { code: "STALLED" });
      return "ok";
    },
  },
  "google-fallback": {
    routes: (pass) =>
      pass < 2
        ? [...only("gpt-6.2-sol", "claude-sonnet-5-5")]
        : [...only("gpt-6.2-sol", "claude-sonnet-5-5"), google("gemini-carbon", "Gemini Carbon")],
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
    run: (request) => {
      if (request.route.provider !== "antigravity") throw exhausted(request.route);
      return "ok";
    },
  },
  "google-listed": {
    routes: [
      ...only("gpt-6.2-sol", "claude-sonnet-5-5"),
      google("gemini-carbon", "Gemini Carbon"),
      google("gemini-hydrogen", "Gemini Hydrogen"),
    ],
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
    run: (request, { n }) => {
      if (request.route.provider !== "antigravity" && n < 4) throw exhausted(request.route);
      return "ok";
    },
  },
  // Every subscription limited: the cooldown checks, and the key pass.
  "cooldown-then-keys": {
    turns: [fresh("fix the bug in src/store.ts"), fresh("what's the capital of Peru?")],
    routes: [...only("gpt-6.2-sol"), NEMOTRON, GLM],
    run: (request) => {
      if (request.route.billing !== "key") throw limited();
      return "ok";
    },
    cooldowns: () => [
      { ...FLEET[2], routeId: FLEET[2].id, resetAt: RESETS, estimated: false },
      { ...FLEET[3], routeId: FLEET[3].id, resetAt: RESETS, estimated: true },
    ],
  },
  "cooldown-only": {
    routes: [NEMOTRON],
    turns: [fresh("what's the capital of Peru?", { effort: "high" })],
    cooldowns: () => [{ ...FLEET[2], routeId: FLEET[2].id, resetAt: RESETS, estimated: false }],
  },
  "cooldown-error": {
    routes: [...only("gpt-6.2-sol")],
    turns: [fresh("what's the capital of Peru?"), fresh("analyze why the cache misses")],
    run: () => {
      throw limited();
    },
    cooldowns: () => [{ ...FLEET[2], routeId: FLEET[2].id, resetAt: RESETS, estimated: false }],
  },
  "cooldown-media-by-effort": {
    // The cooled-down account takes an image at one effort only: whether the key pass starts depends on the effort the router asks.
    routes: [gpt("gpt-6.1-terra", "A", { efforts: ["low", "medium", "high"] }), NEMOTRON],
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
    ],
    run: (request) => {
      if (request.route.billing !== "key") throw limited();
      return "ok";
    },
    cooldowns: () => [
      {
        ...FLEET[4],
        routeId: FLEET[4].id,
        resetAt: RESETS,
        efforts: ["low", "medium", "high"],
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: false } },
      },
    ],
  },
  "cooldown-media-none": {
    routes: [gpt("gpt-6.1-terra", "A", { efforts: ["low", "medium", "high"] })],
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
    ],
    run: () => {
      throw limited();
    },
    cooldowns: () => [
      {
        ...FLEET[4],
        routeId: FLEET[4].id,
        resetAt: RESETS,
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: false } },
      },
    ],
  },
  "key-pass-none": {
    routes: (pass) => (pass < 1 ? [] : [NEMOTRON, GLM]),
    turns: [fresh("what's the capital of Peru?"), fresh("fix the bug in src/store.ts")],
  },
  "key-pass-then-subscription": {
    routes: (pass) => (pass < 1 ? [] : [...only("gpt-6.2-sol"), NEMOTRON]),
    turns: [fresh("what's the capital of Peru?")],
  },
  "key-pass-fails": {
    routes: [...only("gpt-6.2-sol"), NEMOTRON, GLM],
    turns: [fresh("what's the capital of Peru?")],
    run: (request) => {
      if (request.route.billing === "key") throw new Error("No credits");
      throw limited();
    },
    cooldowns: () => [{ ...FLEET[2], routeId: FLEET[2].id, resetAt: RESETS, estimated: false }],
  },
  // Media.
  image: {
    turns: [fresh("what is this?", { image: true }), fresh("fix src/a.ts", { image: true })],
  },
  "image-folder": {
    turns: [fresh("what is this?", { image: true, folder: true })],
  },
  pdf: {
    pdf: 3,
    turns: [
      fresh("summarize this", { pdf: true }),
      fresh("summarize this", { pdf: true, effort: "high" }),
    ],
  },
  "pdf-too-long": {
    pdf: 400,
    turns: [fresh("summarize this", { pdf: true })],
  },
  "media-by-effort": {
    // Support for images differs by effort: the effort the router gives decides which routes can take the turn.
    routes: [
      gpt("gpt-6.2-sol", "A", {
        supportsImages: false,
        effortCapabilities: { high: { supportsImages: true } },
      }),
      gpt("gpt-6.2-sol", "B", {
        supportsImages: true,
        effortCapabilities: { high: { supportsImages: false } },
      }),
      gpt("gpt-6.1-terra", "A", {
        supportsImages: false,
        efforts: ["low", "medium", "high"],
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: false } },
      }),
      gpt("gpt-6-luna", "A", { supportsImages: true }),
    ],
    turns: [
      fresh("what is this?", { image: true }),
      fresh("analyze why this chart is wrong", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
      fresh("what is this?", { image: true, effort: "low" }),
    ],
  },
  "media-by-effort-failover": {
    routes: [
      gpt("gpt-6.2-sol", "A", {
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: false } },
      }),
      gpt("gpt-6.2-sol", "B", {
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: true } },
      }),
    ],
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
    ],
    run: (request, { n }) => {
      if (n % 2 === 0) throw limited();
      return "ok";
    },
  },
  "media-nothing": {
    // The routes cannot take the turn: the error says what the turn needs.
    routes: only("gpt-6.2-sol", "gpt-6-luna"),
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
    ],
  },
  "media-nothing-pdf": {
    pdf: 3,
    routes: only("gpt-6.2-sol", "gpt-6.1-terra"),
    turns: [fresh("summarize this", { pdf: true })],
  },
  "media-after-failure": {
    routes: only("gpt-6.1-terra", "claude-opus-5-5"),
    turns: [fresh("what is this?", { image: true })],
    run: (request) => {
      throw exhausted(request.route);
    },
  },
  "effort-fallback-differs": {
    // keywords@1: the chat asks for a level the only route lacks. The pass admits "low" (its first level), while the route itself
    // would run at its default, "medium", the one level at which it takes the image.
    routes: [
      gpt("gpt-6-luna", "A", {
        efforts: ["low", "medium"],
        defaultEffort: "medium",
        supportsImages: false,
        effortCapabilities: { low: { supportsImages: false }, medium: { supportsImages: true } },
      }),
    ],
    turns: [fresh("what is this?", { image: true, effort: "xhigh" })],
  },
  "media-effort-after-failure": {
    // The only route that takes the image does so at one effort; after it fails, the error depends on the effort the router asks.
    routes: [
      gpt("gpt-6.1-terra", "A", {
        efforts: ["low", "medium", "high"],
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: true }, high: { supportsImages: false } },
      }),
    ],
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, effort: "high" }),
      fresh("what is this?", { image: true, effort: "medium" }),
    ],
    run: (request) => {
      throw exhausted(request.route);
    },
  },
  "older-model-failover-media": {
    // The saved default is an older model whose accounts offer a level no current model has; images are taken only at that level.
    settings: { automaticQuick: "codex:gpt-6.1-sol" },
    routes: [
      gpt("gpt-6.2-sol", "A", { efforts: ["low", "medium", "high"], supportsImages: true }),
      gpt("gpt-6-luna", "A", { efforts: ["low", "medium", "high"], supportsImages: true }),
      gpt("gpt-6.1-sol", "A", {
        efforts: LEVELS,
        supportsImages: false,
        effortCapabilities: { xhigh: { supportsImages: true }, high: { supportsImages: false } },
      }),
      gpt("gpt-6.1-sol", "B", {
        efforts: LEVELS,
        supportsImages: false,
        effortCapabilities: { xhigh: { supportsImages: true }, high: { supportsImages: false } },
      }),
    ],
    turns: [
      fresh("what is this?", { image: true, effort: "xhigh" }),
      fresh("what is this?", { image: true, effort: "high" }),
    ],
    run: (request, { n }) => {
      if (n % 2 === 0) throw limited();
      return "ok";
    },
  },
  "cooldown-media-preferred": {
    // Cooled-down account: unsupported at the plan's effort, supported at the chat's effort.
    routes: [gpt("gpt-6.1-terra", "A", { efforts: ["low", "medium", "high"] }), NEMOTRON],
    turns: [fresh("what is this?", { image: true, effort: "high" })],
    run: (request) => {
      if (request.route.billing !== "key") throw limited();
      return "ok";
    },
    cooldowns: () => [
      {
        ...FLEET[4],
        routeId: FLEET[4].id,
        resetAt: RESETS,
        supportsImages: false,
        effortCapabilities: { medium: { supportsImages: false }, high: { supportsImages: true } },
      },
    ],
  },
  // Settings read on every pass.
  "default-moves": {
    settings: { automaticQuick: "codex:gpt-6.1-terra" },
    turns: [fresh("what's the capital of Peru?")],
    run: (request, { n, engine }) => {
      if (n === 0) {
        engine.setSetting("automaticQuick", "codex:gpt-6-luna");
        throw limited();
      }
      return "ok";
    },
  },
  "setting-moves": {
    turns: [fresh("what's the capital of Peru?"), fresh("what's the capital of Peru?")],
    run: (request, { n, engine }) => {
      if (n === 0) {
        engine.setSetting(
          "router",
          engine.routerStatus().value === "cards@1" ? "keywords@1" : "cards@1",
        );
        throw limited();
      }
      return "ok";
    },
  },
  "effort-moves": {
    turns: [fresh("what's the capital of Peru?", { effort: "high" })],
    run: (request, { n, engine, chatId }) => {
      if (n === 0) {
        engine.setPreferredEffort(chatId, "low");
        throw limited();
      }
      return "ok";
    },
  },
  // Agents, checkpoints, custom picks, no router, a router that answers outside its list.
  agent: {
    agents: true,
    turns: [fresh("start an agent for the queue")],
    run: async (request, { n }) => {
      if (isAgentRequest(request.messages)) return "Done.\nEvidence: ok\nOutcome: completed";
      if (n === 0) {
        const started = await request.tools.call({
          name: "agent_start",
          id: "s1",
          arguments: {
            brief: "Debug the race condition in the queue",
            acceptance: "The profiler shows the deadlock is gone",
          },
        });
        if (started.isError) throw new Error(started.content);
      }
      return "Started.";
    },
  },
  "continuation-with-plan": {
    turns: [fresh("what is this?", { image: true })],
    run: (request, { n }) => (n === 0 ? checkpoint() : "Finished."),
  },
  "continuation-after-no-plan": {
    // The reply before the continuation ran with the other router, so it has no plan to keep.
    turns: [fresh("analyze why the cache misses")],
    run: (request, { n, engine }) => {
      if (n === 0) {
        engine.setSetting("router", "keywords@1");
        return checkpoint();
      }
      if (n === 1) engine.setSetting("router", "cards@1");
      return n === 1 ? checkpoint("Checkpoint two") : "Finished.";
    },
  },
  "continuation-no-why": {
    turns: [
      fresh("analyze why the cache misses", {
        before: ({ engine }) =>
          engine.db.exec(
            `CREATE TRIGGER no_why AFTER UPDATE OF metrics ON messages
             WHEN json_extract(NEW.metrics,'$.checkpoint') = 1 AND json_extract(NEW.metrics,'$.routeWhy') IS NOT NULL
             BEGIN UPDATE messages SET metrics = json_remove(metrics,'$.routeWhy') WHERE id = NEW.id; END`,
          ),
      }),
    ],
    run: (request, { n }) => (n === 0 ? checkpoint() : "Finished."),
  },
  "continuation-pinned": {
    turns: [fresh("fix the bug in src/store.ts", { preferred: "codex:gpt-6.2-sol" })],
    run: (request, { n }) => (n === 0 ? checkpoint() : "Finished."),
  },
  "custom-pick": {
    router: ({ routes }) => ({ route: routes.at(-1), reason: "the last one" }),
    turns: [fresh("what's the capital of Peru?"), fresh("analyze why the cache misses")],
  },
  "custom-pick-first": {
    router: ({ routes, savedRoutes }) => ({ route: [...routes, ...savedRoutes][0] }),
    turns: [fresh("fix the bug in src/store.ts"), fresh("hi", { preferred: "codex:gpt-6.2-sol" })],
    run: (request, { n }) => {
      if (n === 0) throw limited();
      return "ok";
    },
  },
  "no-router": {
    router: null,
    turns: [
      fresh("what's the capital of Peru?"),
      fresh("analyze why the cache misses"),
      fresh("hi", { preferred: "codex:gpt-6.2-sol" }),
    ],
    run: (request, { n }) => {
      if (n === 0) throw limited();
      return "ok";
    },
  },
  // A pick that throws: the pass fails with its message, and nothing is claimed.
  "custom-pick-throws": {
    router: () => {
      throw new Error("the pick failed");
    },
    turns: [fresh("what's the capital of Peru?"), fresh("hi", { preferred: "codex:gpt-6.2-sol" })],
  },
  // A pinned model whose accounts keep the session (Antigravity): the first one listed takes it, whatever the usage shows.
  "pinned-managed": {
    routes: [
      gpt("gpt-6.2-sol", "A", { managedSession: true }),
      gpt("gpt-6.2-sol", "B", { managedSession: true }),
    ],
    turns: [fresh("hi", { preferred: "codex:gpt-6.2-sol" })],
  },
  // An engine with no router takes the first eligible route (or the first match of a pin), whatever the turn is.
  "no-router-agent": {
    router: null,
    agents: true,
    turns: [fresh("start an agent for the queue")],
    run: async (request, { n }) => {
      if (isAgentRequest(request.messages)) return "Done.\nEvidence: ok\nOutcome: completed";
      if (n === 0) {
        const started = await request.tools.call({
          name: "agent_start",
          id: "s1",
          arguments: {
            brief: "Debug the race condition in the queue",
            acceptance: "The profiler shows the deadlock is gone",
          },
        });
        if (started.isError) throw new Error(started.content);
      }
      return "Started.";
    },
  },
  "no-router-legacy-pin": {
    router: null,
    routes: [
      gpt("gpt-6.2-sol", "A", {
        legacyEfforts: { "codex:gpt-6.2-sol-high": "high", "codex:gpt-6.2-sol-low": "low" },
        effortModels: { high: "gpt-6.2-sol-high", low: "gpt-6.2-sol-low", medium: "gpt-6.2-sol" },
      }),
      gpt("gpt-6-luna", "A"),
    ],
    turns: [
      fresh("hi", { preferred: "codex:gpt-6.2-sol-high" }),
      fresh("hi", { preferred: "codex:gpt-6.2-sol-low", effort: "medium" }),
      fresh("hi", { preferred: "codex:gpt-6.2-sol" }),
    ],
  },
  "no-router-image": {
    router: null,
    turns: [
      fresh("what is this?", { image: true }),
      fresh("what is this?", { image: true, preferred: "codex:gpt-6.1-terra" }),
    ],
  },
  "foreign-route": {
    router: () => ({ route: FLEET[0], reason: "from outside the list" }),
    routes: only("gpt-6.2-sol", "gpt-6-luna"),
    turns: [fresh("what's the capital of Peru?")],
  },
  "foreign-copy": {
    router: ({ routes }) => ({
      route: { ...routes[0], id: "somewhere:else" },
      reason: "not one given",
    }),
    turns: [fresh("what's the capital of Peru?")],
  },
};

/** The golden as text: one line for each step of a case, so a change shows as a change of that step. */
const written = (all) =>
  `{\n${Object.entries(all)
    .map(([key, { trace, replies }]) => {
      const lines = (list) => list.map((item) => `      ${JSON.stringify(item)}`).join(",\n");
      return `  ${JSON.stringify(key)}: {\n    "trace": [\n${lines(trace)}\n    ],\n    "replies": [\n${lines(replies)}\n    ]\n  }`;
    })
    .join(",\n")}\n}\n`;
const UPDATING = Boolean(process.env.UPDATE_GOLDEN);
const golden = UPDATING ? {} : JSON.parse(readFileSync(GOLDEN, "utf8"));
const results = {};
for (const [name, spec] of Object.entries(CASES))
  for (const setting of ROUTERS)
    test(`routing replay: ${name} under ${setting}`, async () => {
      const key = `${name}|${setting}`;
      results[key] = await play(spec, setting);
      if (!UPDATING) assert.deepEqual(JSON.parse(JSON.stringify(results[key])), golden[key]);
    });

test("routing replay: the golden holds these cases and no others", () => {
  if (UPDATING) writeFileSync(GOLDEN, written(results));
  else assert.deepEqual(Object.keys(results), Object.keys(golden));
});
