import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { lessonBlock, selectLessons, LESSON_BUDGET } from "../../plugins/memory/src/lessons.ts";
import { runAgent, scriptFor } from "./memory-fixture.mjs";

// docs/learning-memory-plan.md, section 4: reflect, curate and select.
const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  efforts: ["high", "low"],
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const json = (value) => JSON.stringify(value);

/**
 * A real engine whose transport plays two parts: an agent turn runs the script for what woke it, and a
 * reflection request (purpose 'reflection') takes the next answer from `reflections`, which may be a promise.
 */
async function fixture(
  t,
  { settings = { learnFromWork: true, useLessons: true }, limits, engineOptions = {} } = {},
) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-lessons-")));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const f = { dir, scripts: new Map(), reflections: [], reflected: [], requests: [], engines: [] };
  f.open = () => {
    const engine = new FixtureChatEngine({
      ...(limits ? { limits } : {}),
      ...engineOptions,
      dbPath: path.join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      transport: {
        run: async (input) => {
          if (input.purpose === "reflection") {
            f.reflected.push(input);
            const next = f.reflections.shift();
            if (next === undefined) throw new Error("no scripted reflection");
            return await (typeof next === "function" ? next(input) : next);
          }
          f.requests.push(input.messages);
          return (await scriptFor(f.scripts, input.messages)?.(input.tools)) ?? "ok";
        },
      },
    });
    for (const [key, value] of Object.entries(settings)) engine.setSetting(key, value);
    f.engines.push(engine);
    return engine;
  };
  t.after(async () => {
    for (const e of f.engines)
      if (!e.closed) {
        await e.shutdown();
        await e.whenIdle();
        e.close();
      }
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  f.engine = f.open();
  f.storeId = PERSONAL_STORE;
  f.starter = f.engine.createChat("Docs").id;
  /** An agent with this brief; its turn runs `script` and replies with `reply`. */
  f.agent = async (brief, reply, { script, on = f.engine } = {}) => {
    const text = `go ${randomUUID()}`;
    f.scripts.set(text, async (tools) => {
      await (script ?? ((tools) => call(tools, "bash", "b", { command: "echo step" })))(tools);
      return reply;
    });
    const ran = await runAgent(on, text, {
      brief,
      acceptance: "The site is live.",
      starter: f.starter,
    });
    return { ...ran, request: f.requests.find((m) => m.at(-1) && json(m).includes(text)) };
  };
  f.lessons = (on = f.engine) => on.learned.list(f.storeId, { kind: "lesson" });
  f.uses = (on = f.engine) =>
    on.db
      .prepare(
        "SELECT item_id, rev, turn_id, verdict, evidence, outcome_source FROM learned_uses ORDER BY rowid",
      )
      .all();
  return f;
}
const failed = "I deployed without checking links.\nEvidence: the deploy ran\nOutcome: failed";
const completed =
  "Ran the link check, then deployed.\nEvidence: link check passed, deploy ok\nOutcome: completed";

test("a failed agent adds a lasting lesson; a similar one receives it, completes, and its helpful count goes up with evidence", async (t) => {
  const f = await fixture(t);
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Run the docs link check before deploying the docs site.",
          scope: "lasting",
          evidence: "The deploy in #1 skipped it.",
        },
      ],
    }),
  );
  await f.agent("Deploy the docs site.", failed);
  await f.engine.whenIdle();
  const [lesson] = f.lessons();
  assert.equal(lesson.text, "Run the docs link check before deploying the docs site.");
  assert.equal(lesson.author, "model");
  f.reflections.push(
    json({
      verdicts: [
        {
          id: lesson.name,
          rev: 1,
          verdict: "helpful",
          evidence: "#1 ran the link check the lesson names",
        },
      ],
      ops: [],
    }),
  );
  const { request, turnId } = await f.agent("Deploy the docs site to staging.", completed);
  assert.match(json(request), new RegExp(`\\[${lesson.name} rev 1\\] Run the docs link check`));
  await f.engine.whenIdle();
  assert.deepEqual(
    f.uses().map((u) => [u.item_id, u.rev, u.turn_id, u.verdict, u.outcome_source]),
    [[lesson.id, 1, turnId, "helpful", "claimed"]],
  );
  assert.match(f.uses()[0].evidence, /#1/);
  const metrics = f.engine
    .getChat(f.engine.db.prepare("SELECT chat_id FROM messages WHERE id=?").get(turnId).chat_id)
    .messages.at(-1).metrics;
  assert.deepEqual(
    metrics.lessons.map((l) => [l.name, l.rev]),
    [[lesson.name, 1]],
  );
  // The reflection used the turn's own model at its lowest effort, and was marked as a reflection.
  assert.equal(f.reflected.at(-1).route.effort, "low");
});

test("a verdict counts against the revision its turn saw, even after another turn edited the lesson", async (t) => {
  const f = await fixture(t);
  const lesson = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  let releaseA, releaseB;
  f.reflections.push(
    () =>
      new Promise((r) => {
        releaseA = r;
      }),
    () =>
      new Promise((r) => {
        releaseB = r;
      }),
  );
  const a = await f.agent("Deploy the docs site.", completed);
  const b = await f.agent("Deploy the docs site again.", completed);
  for (let i = 0; i < 50 && !(releaseA && releaseB); i++)
    await new Promise((r) => setTimeout(r, 10));
  releaseA(
    json({
      verdicts: [],
      ops: [
        {
          op: "edit",
          id: lesson.name,
          base_rev: 1,
          text: "Run the docs link check and fix broken links before deploying the docs site.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  for (let i = 0; i < 50 && f.engine.learned.get(lesson.id).rev !== 2; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.engine.learned.get(lesson.id).rev, 2);
  releaseB(
    json({ verdicts: [{ id: lesson.name, rev: 1, verdict: "helpful", evidence: "#1" }], ops: [] }),
  );
  await f.engine.whenIdle();
  assert.deepEqual(
    f.uses().map((u) => [u.rev, u.turn_id, u.verdict]),
    [[1, b.turnId, "helpful"]],
  );
  assert.notEqual(a.turnId, b.turnId);
});

test("an edit on a lesson that moved on is kept as a proposal, and the next reflection on it sees the proposal", async (t) => {
  const f = await fixture(t);
  const lesson = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  let release;
  f.reflections.push(
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  await f.agent("Deploy the docs site.", completed);
  for (let i = 0; i < 50 && !release; i++) await new Promise((r) => setTimeout(r, 10));
  f.engine.learned.revise(lesson.id, {
    text: "Run the docs link check before deploying the docs site, from the repository root.",
    author: "model",
  });
  release(
    json({
      verdicts: [],
      ops: [
        {
          op: "edit",
          id: lesson.name,
          base_rev: 1,
          text: "Check docs links before deploying the docs site.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.engine.whenIdle();
  assert.equal(f.engine.learned.get(lesson.id).rev, 2);
  f.reflections.push(json({ verdicts: [], ops: [] }));
  await f.agent("Deploy the docs site once more.", completed);
  await f.engine.whenIdle();
  assert.match(
    f.reflected.at(-1).messages.at(-1).content,
    /pending_edits[\s\S]*Check docs links before deploying/,
  );
});

test("a reflection stopped mid-request is retried on the next start and applied exactly once", async (t) => {
  const f = await fixture(t);
  const lesson = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  f.reflections.push(
    (input) =>
      new Promise((_, reject) =>
        input.signal.addEventListener("abort", () => reject(input.signal.reason)),
      ),
  );
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  for (let i = 0; i < 50 && !f.reflected.length; i++) await new Promise((r) => setTimeout(r, 10));
  await f.engine.shutdown();
  await f.engine.whenIdle();
  f.engine.close();
  const row = () =>
    f.engines
      .at(-1)
      .db.prepare("SELECT state, attempts FROM reflections WHERE turn_id=?")
      .get(turnId);
  const answer = json({
    verdicts: [{ id: lesson.name, rev: 1, verdict: "helpful", evidence: "#1" }],
    ops: [],
  });
  f.reflections.push(answer, answer);
  const next = f.open();
  for (let i = 0; i < 100 && row().state !== "applied"; i++)
    await new Promise((r) => setTimeout(r, 10));
  await next.whenIdle();
  // The stopped attempt was given back.
  assert.deepEqual({ ...row() }, { state: "applied", attempts: 1 });
  assert.equal(f.uses(next).length, 1);
  // Asking again changes nothing.
  next.scheduleReflection(turnId);
  await next.whenIdle();
  assert.equal(f.uses(next).length, 1);
  assert.equal(f.reflections.length, 1);
});

test("a completion the verifier fails turns its helpful verdicts unknown and retires the lesson it added", async (t) => {
  const f = await fixture(t);
  const lesson = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  f.reflections.push(
    json({
      verdicts: [{ id: lesson.name, rev: 1, verdict: "helpful", evidence: "#1" }],
      ops: [
        {
          op: "add",
          text: "Purge the CDN cache after deploying the docs.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  const added = f.lessons().find((l) => l.text.startsWith("Purge"));
  assert.ok(added);
  f.engine.verifyTurn(turnId, "failed", "verified");
  assert.deepEqual(
    f.uses().map((u) => [u.verdict, u.outcome_source, u.evidence]),
    [["unknown", "verified", null]],
  );
  assert.ok(f.engine.learned.get(added.id).retiredAt);
  assert.ok(!f.engine.learned.get(lesson.id).retiredAt);
});

test("no reflection runs for a turn without an outcome line, with Learn from work off, or for a turn without tools", async (t) => {
  const f = await fixture(t);
  await f.agent("Deploy the docs site.", "Deployed it, I think.");
  await f.agent("Deploy the docs site.", completed, { script: async () => {} });
  f.engine.setSetting("learnFromWork", false);
  await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.equal(f.reflected.length, 0);
  assert.equal(f.engine.db.prepare("SELECT count(*) AS n FROM reflections").get().n, 0);
});

test("with Use lessons off, no lesson is sent", async (t) => {
  const f = await fixture(t, { settings: { learnFromWork: false, useLessons: false } });
  f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  const { request } = await f.agent("Deploy the docs site.", completed);
  assert.doesNotMatch(json(request), /link check/);
});

test("reflection output is checked: unshown lessons and wrong revisions are ignored, an evidenced retire is a harmful verdict over an unproven one", async (t) => {
  const f = await fixture(t);
  const shown = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  const other = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Rotate the signing keys every quarter.",
    author: "model",
  });
  const events = [];
  f.engine.on("reflection", (e) => events.push(e));
  f.reflections.push(
    json({
      verdicts: [
        { id: other.name, rev: 1, verdict: "harmful", evidence: "#1" },
        { id: shown.name, rev: 7, verdict: "helpful", evidence: "#1" },
        { id: shown.name, rev: 1, verdict: "helpful", evidence: "trust me" },
      ],
      ops: [
        {
          op: "retire",
          id: shown.name,
          base_rev: 1,
          scope: "lasting",
          evidence: "#1 showed it was wrong",
        },
        { op: "add", text: "x".repeat(400), scope: "lasting" },
      ],
    }),
  );
  await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.deepEqual(
    f.uses().map((u) => [u.item_id, u.verdict]),
    [[shown.id, "harmful"]],
  );
  assert.ok(!f.engine.learned.get(shown.id).retiredAt);
  assert.equal(f.lessons().length, 2);
  assert.equal(events.at(-1).kind, "reflection");
  assert.equal(events.at(-1).status, "complete");
});

test("a blocked turn adds no lesson, and a duplicate add becomes a verdict on the existing lesson", async (t) => {
  const f = await fixture(t);
  const lesson = f.engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Ask for the staging password first.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent("Deploy the docs site.", "No access.\nEvidence: none\nOutcome: blocked");
  await f.engine.whenIdle();
  assert.equal(f.lessons().length, 1);
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Run the docs link check before deploying the docs site!",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.equal(f.lessons().length, 1);
  assert.deepEqual(
    f.uses().map((u) => [u.item_id, u.turn_id, u.verdict]),
    [[lesson.id, turnId, "helpful"]],
  );
});

test("a reflection runs on the live offered route, not the stored copy of it", async (t) => {
  const f = await fixture(t);
  f.reflections.push((input) => {
    // The real transport needs the full route object it offered (keys, identity, effort models), at the lowest effort.
    assert.equal(input.route.account, "A");
    assert.equal(input.route.efforts?.join(), "high,low");
    assert.equal(input.route.effort, "low");
    return json({ verdicts: [], ops: [] });
  });
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.equal(
    f.engine.db.prepare("SELECT state FROM reflections WHERE turn_id=?").get(turnId).state,
    "applied",
  );
});

test("a failed reflection waits for the next start instead of using up its attempts at once", async (t) => {
  const f = await fixture(t);
  f.reflections.push(() => {
    throw new Error("429 rate limited");
  });
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  await new Promise((r) => setTimeout(r, 50));
  await f.engine.whenIdle();
  assert.deepEqual(
    {
      ...f.engine.db.prepare("SELECT state, attempts FROM reflections WHERE turn_id=?").get(turnId),
    },
    { state: "pending", attempts: 1 },
  );
  assert.equal(f.reflected.length, 1);
});

// Review of #913.
const held = () => {
  let release;
  const answer = new Promise((r) => {
    release = r;
  });
  return { answer: () => answer, release: (v) => release(v) };
};
const until = async (check, n = 100) => {
  for (let i = 0; i < n && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check());
};
const lesson = (f, text = "Run the docs link check before deploying the docs site.") =>
  f.engine.learned.create({ storeId: f.storeId, kind: "lesson", text, author: "model" });
const row = (f, turnId, on = f.engine) => ({
  ...on.db
    .prepare("SELECT state, attempts, outcome, outcome_source FROM reflections WHERE turn_id=?")
    .get(turnId),
});

test("a verification that lands while the reflection is running wins", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  const h = held();
  f.reflections.push(h.answer);
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await until(() => f.reflected.length === 1);
  f.engine.verifyTurn(turnId, "failed", "verified");
  h.release(
    json({
      verdicts: [{ id: l.name, rev: 1, verdict: "helpful", evidence: "#1" }],
      ops: [
        {
          op: "add",
          text: "Purge the CDN cache after deploying the docs.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.engine.whenIdle();
  assert.deepEqual(
    f.uses().map((u) => [u.verdict, u.outcome_source]),
    [["unknown", "verified"]],
  );
  assert.equal(f.lessons().length, 1);
  assert.deepEqual(row(f, turnId), {
    state: "applied",
    attempts: 1,
    outcome: "failed",
    outcome_source: "verified",
  });
});

test("a verification before a pending reflection runs is what the reflection sees", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  f.reflections.push(() => {
    throw new Error("429");
  });
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  f.engine.verifyTurn(turnId, "failed", "verified");
  f.reflections.push(
    json({ verdicts: [{ id: l.name, rev: 1, verdict: "helpful", evidence: "#1" }], ops: [] }),
  );
  f.engine.scheduleReflection(turnId);
  await f.engine.whenIdle();
  assert.match(f.reflected.at(-1).messages.at(-1).content, /"outcome": "failed"/);
  assert.deepEqual(
    f.uses().map((u) => [u.verdict, u.outcome_source]),
    [["unknown", "verified"]],
  );
});

test("an edit applies only to a lesson the turn saw, at the revision it saw", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  // Not shown: a blocked turn on an unrelated brief.
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "edit",
          id: l.name,
          base_rev: 1,
          text: "Something else entirely.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent("Rotate the signing keys.", "Rotated.\nEvidence: done\nOutcome: completed");
  await f.engine.whenIdle();
  assert.equal(f.engine.learned.get(l.id).rev, 1);
  // Shown at revision 1; another turn writes revision 2; the edit names revision 2, which this turn never saw.
  const h = held();
  f.reflections.push(h.answer);
  await f.agent("Deploy the docs site.", completed);
  await until(() => f.reflected.length === 2);
  f.engine.learned.revise(l.id, {
    text: "Run the docs link check from the repository root before deploying the docs site.",
    author: "model",
  });
  h.release(
    json({
      verdicts: [],
      ops: [
        {
          op: "edit",
          id: l.name,
          base_rev: 2,
          text: "A revision this turn never saw.",
          scope: "lasting",
          evidence: "#1",
        },
        {
          op: "edit",
          id: l.name,
          base_rev: 1,
          text: "Check docs links before deploying the docs site.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.engine.whenIdle();
  assert.equal(f.engine.learned.get(l.id).rev, 2);
  assert.deepEqual(
    f.engine.db
      .prepare("SELECT base_rev, text FROM learned_proposals")
      .all()
      .map((r) => [r.base_rev, r.text]),
    [[1, "Check docs links before deploying the docs site."]],
  );
});

test("with Learn from work off, a pending reflection stays dormant on the next start", async (t) => {
  const f = await fixture(t);
  f.reflections.push(() => {
    throw new Error("429");
  });
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  f.engine.setSetting("learnFromWork", false);
  await f.engine.shutdown();
  await f.engine.whenIdle();
  f.engine.close();
  const next = f.open();
  next.setSetting("learnFromWork", false);
  await new Promise((r) => setTimeout(r, 50));
  await next.whenIdle();
  assert.equal(f.reflected.length, 1);
  assert.deepEqual(row(f, turnId, next), {
    state: "pending",
    attempts: 1,
    outcome: "completed",
    outcome_source: "claimed",
  });
});

test("a duplicate add earns credit only for the revision the turn was shown", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  const h = held();
  f.reflections.push(h.answer);
  await f.agent("Deploy the docs site.", completed);
  await until(() => f.reflected.length === 1);
  f.engine.learned.revise(l.id, {
    text: "Run the docs link check from the repository root before deploying the docs site.",
    author: "model",
  });
  h.release(
    json({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Run the docs link check from the repository root before deploying the docs site.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.engine.whenIdle();
  assert.equal(f.lessons().length, 1);
  assert.deepEqual(f.uses(), []);
});

test("a failed verification keeps a lesson another turn has since corrected", async (t) => {
  const f = await fixture(t);
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Purge the CDN cache after deploying the docs.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  const [added] = f.lessons();
  f.engine.learned.revise(added.id, {
    text: "Purge the CDN cache after deploying the docs, then check the home page.",
    author: "model",
  });
  f.engine.verifyTurn(turnId, "failed", "verified");
  assert.ok(!f.engine.learned.get(added.id).retiredAt);
});

test("verification reapplies the retirement rule when it changes a verdict's weight", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  const turns = [];
  for (const brief of [
    "Deploy the docs site.",
    "Deploy the docs site now.",
    "Deploy the docs site today.",
  ]) {
    f.reflections.push(
      json({ verdicts: [{ id: l.name, rev: 1, verdict: "harmful", evidence: "#1" }], ops: [] }),
    );
    turns.push(
      (await f.agent(brief, "Broke it.\nEvidence: the link check took an hour\nOutcome: failed"))
        .turnId,
    );
    await f.engine.whenIdle();
  }
  assert.ok(!f.engine.learned.get(l.id).retiredAt);
  f.engine.verifyTurn(turns[0], "failed", "verified");
  assert.ok(f.engine.learned.get(l.id).retiredAt);
});

test("reflections run at most runsPerAccount at a time", async (t) => {
  const f = await fixture(t, { limits: { runsPerAccount: 2 } });
  for (let i = 0; i < 6; i++) {
    f.reflections.push(() => {
      throw new Error("429");
    });
    await f.agent(`Deploy the docs site ${i}.`, completed);
    await f.engine.whenIdle();
  }
  await f.engine.shutdown();
  await f.engine.whenIdle();
  f.engine.close();
  let running = 0,
    most = 0;
  for (let i = 0; i < 6; i++)
    f.reflections.push(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return json({ verdicts: [], ops: [] });
    });
  const next = f.open();
  await until(
    () =>
      next.db.prepare("SELECT count(*) AS n FROM reflections WHERE state='applied'").get().n === 6,
    300,
  );
  assert.equal(most, 2);
});

test("a stop does not use up an attempt, and an exhausted row is closed on the next start", async (t) => {
  const f = await fixture(t);
  f.reflections.push(
    (input) =>
      new Promise((_, reject) =>
        input.signal.addEventListener("abort", () => reject(input.signal.reason)),
      ),
  );
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await until(() => f.reflected.length === 1);
  await f.engine.shutdown();
  await f.engine.whenIdle();
  f.engine.close();
  const db = f.open();
  await db.shutdown();
  await db.whenIdle();
  assert.equal(row(f, turnId, db).attempts, 0);
  db.db.prepare("UPDATE reflections SET attempts=3 WHERE turn_id=?").run(turnId);
  db.close();
  const next = f.open();
  await new Promise((r) => setTimeout(r, 30));
  await next.whenIdle();
  assert.equal(row(f, turnId, next).state, "failed");
});

test("an evidenced retire and a verdict on the same lesson count one harmful vote", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  f.reflections.push(
    json({
      verdicts: [{ id: l.name, rev: 1, verdict: "unused" }],
      ops: [
        {
          op: "retire",
          id: l.name,
          base_rev: 1,
          scope: "lasting",
          evidence: "#1 showed it was wrong",
        },
      ],
    }),
  );
  await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.deepEqual(
    f.uses().map((u) => u.verdict),
    ["harmful"],
  );
});

test("a reflection logs the tokens the provider reported", async (t) => {
  const f = await fixture(t);
  const events = [];
  f.engine.on("reflection", (e) => events.push(e));
  f.reflections.push((input) => {
    input.onUsage?.({ inputTokens: 1200, outputTokens: 80 });
    return json({ verdicts: [], ops: [] });
  });
  await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.deepEqual([events.at(-1).inputTokens, events.at(-1).outputTokens], [1200, 80]);
});

test("the lesson block, header included, stays within its budget", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 8; i++) {
    const l = lesson(
      f,
      `Deploy docs site step ${i}: ` +
        "check the docs site deploy carefully ".repeat(7).slice(0, 250),
    );
    for (let k = 0; k < 3; k++)
      f.engine.db
        .prepare(
          "INSERT INTO learned_uses(item_id,rev,turn_id,verdict,evidence,outcome_source) VALUES(?,?,?,?,?,?)",
        )
        .run(l.id, 1, `t${i}${k}`, "helpful", "#1", "verified");
  }
  const block = lessonBlock(
    selectLessons(f.engine.learned, f.storeId, "Deploy the docs site carefully"),
  );
  assert.ok(block.length > 1500 && block.length <= LESSON_BUDGET, String(block.length));
});

test("proposals a reflection was shown are cleared once it is applied", async (t) => {
  const f = await fixture(t);
  const l = lesson(f);
  f.engine.db
    .prepare(
      "INSERT INTO learned_proposals(id,item_id,base_rev,text,turn_id,created_at) VALUES(?,?,?,?,?,?)",
    )
    .run("p1", l.id, 0, "Check docs links first.", "old", new Date().toISOString());
  f.reflections.push(
    json({
      verdicts: [],
      ops: [
        {
          op: "edit",
          id: l.name,
          base_rev: 1,
          text: "Check docs links before deploying the docs site.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.match(f.reflected.at(-1).messages.at(-1).content, /pending_edits/);
  assert.equal(f.engine.db.prepare("SELECT count(*) AS n FROM learned_proposals").get().n, 0);
});

test("a reflection queued before a tool was renamed shows its model the name offered now, and the stored row keeps its name", async (t) => {
  const f = await fixture(t);
  f.reflections.push(() => {
    throw new Error("429 rate limited");
  });
  const { turnId } = await f.agent("Deploy the docs site.", completed);
  await f.engine.whenIdle();
  assert.equal(f.reflected.length, 1);
  // The turn's call is now a row from before the rename (history_search is chat_search), and its reflection is still pending.
  f.engine.db
    .prepare("UPDATE tool_calls SET name='history_search' WHERE message_id=? AND name='bash'")
    .run(turnId);
  f.reflections.push(json({ verdicts: [], ops: [] }));
  f.engine.scheduleReflection(turnId);
  await f.engine.whenIdle();
  assert.equal(f.reflected.length, 2);
  const prompt = f.reflected[1].messages.find((m) => /tool_trace/.test(m.content))?.content;
  assert.ok(prompt);
  assert.match(prompt, /"name": "chat_search"/);
  assert.doesNotMatch(prompt, /history_search/);
  assert.deepEqual(
    f.engine.db
      .prepare("SELECT DISTINCT name FROM tool_calls WHERE message_id=?")
      .all(turnId)
      .map((row) => row.name),
    ["history_search"],
  );
});

// The logging slot (docs/logging-slot-plan.md): an agent's turn is logged in its own chat's folder, its starter's day file points to it,
// and the reflection on it, with its request, its decision and its end, goes in the agent's file under the turn's reply.
test("an agent's log is linked from its starter's, and the reflection on its turn is logged", async (t) => {
  const logs = path.join(os.tmpdir(), `jai-lessons-logs-${randomUUID()}`);
  t.after(() => fs.rm(logs, { recursive: true, force: true }));
  const f = await fixture(t, { engineOptions: { logger: "file@1", logsRoot: logs } });
  const verdicts = {
    verdicts: [],
    ops: [{ op: "add", text: "Check links before deploying.", scope: "lasting", evidence: "#1" }],
  };
  f.reflections.push(async (input) => {
    input.trace?.({ dir: "out", kind: "request", body: { messages: input.messages.length } });
    return json(verdicts);
  });
  const { turnId } = await f.agent("Deploy the docs site.", failed);
  await f.engine.whenIdle();
  const agentChat = f.engine.db
    .prepare("SELECT chat_id FROM messages WHERE id=?")
    .get(turnId).chat_id;
  const read = async (chat) => {
    const [day] = await fs.readdir(path.join(logs, chat));
    const file = path.join(logs, chat, day);
    return {
      file,
      lines: (await fs.readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    };
  };
  const agent = await read(agentChat);
  const starter = await read(f.starter);
  const link = starter.lines.find((l) => l.kind === "agent_turn" && l.agentReply === turnId);
  assert.deepEqual([link.agentChat, link.files], [agentChat, [agent.file]]);
  assert.equal(
    agent.lines.find((l) => l.kind === "start" && l.reply === turnId).parentChat,
    f.starter,
  );
  const reflection = agent.lines.filter(
    (l) =>
      (l.reply === turnId && l.kind.startsWith("reflection")) ||
      (l.kind === "wire" && l.purpose === "reflection"),
  );
  assert.deepEqual(
    reflection.map((l) => l.kind),
    ["reflection_start", "wire", "reflection_output", "reflection_end"],
  );
  assert.deepEqual(reflection[2].ops[0].text, "Check links before deploying.");
  assert.equal(reflection.at(-1).status, "complete");
});
