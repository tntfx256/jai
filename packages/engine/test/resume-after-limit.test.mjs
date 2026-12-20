import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

// resumeAfterLimit: a plain chat's turn that a usage limit ended continues by itself once a route is free again. The stopped turn is
// not re-run: a `continue` note with `resume` asks the model to carry on, and the record of what the stopped turn did comes with it.
// At most three resumes per stopped turn. The sweep is called by hand here (resumeSweepMs is out of reach).

const route = { id: "one", provider: "test", account: "a", model: "model" };
const quota = () => Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
const sentText = (messages) =>
  messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (engine) => {
  for (let i = 0; i < 4; i++) {
    await engine.whenIdle();
    await pause(20);
  }
};

/**
 * An engine with resumeAfterLimit on (unless `resume: false`). `chat(request, n)` answers the chat's requests (n from 0); throw quota()
 * for a limit. `routes` and `cooldowns` stand in for the providers.
 */
function fixture(t, chat, { resume = true, routes = [route], cooldowns, limits = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-resume-"));
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const requests = [],
    checks = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes,
    toolRegistry: tools,
    resumeAfterLimit: resume,
    limits: {
      resumeSweepMs: 3_600_000,
      resumeBackoffMs: [0, 0, 0],
      resumeGraceMs: 0,
      ...limits,
    },
    transport: {
      isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
      ...(cooldowns ? { cooldowns } : {}),
      async run(request) {
        if (request.purpose) {
          checks.push(request);
          return '{"loop": false, "confidence": 0}';
        }
        requests.push(request.messages);
        return chat(request, requests.length - 1);
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, requests, checks };
}
/** A turn that runs a command, then hits the limit. */
const workThenLimit = async ({ tools }) => {
  await tools.call({ name: "bash", id: "b1", arguments: { command: "echo wrote-the-file" } });
  throw quota();
};
const failed = (engine, chatId) =>
  engine.getChat(chatId).messages.filter((m) => m.role === "assistant" && m.status === "error");
const resumes = (engine, chatId) =>
  engine
    .getChat(chatId)
    .messages.filter((m) => m.role === "user" && (m.eventLabel ?? "").startsWith("Resuming"));
/** A message that waited from before the limit: one typed after it goes at once (Nick, 11 December 2026), so the test puts it in. */
const waitsFromBefore = (engine, chatId, content) =>
  engine.insertEvent(chatId, { kind: "user_reply", sender: "user", payload: { content } });
const start = async (engine, text = "write the file and commit") => {
  const chat = engine.createChat();
  await engine.send(chat.id, text, route.id).catch(() => {});
  await settle(engine);
  return chat;
};

test("a turn a limit stopped resumes once a route is free, with a note and the record of what it did", async (t) => {
  const { engine, requests } = fixture(t, (request, n) =>
    n === 0 ? workThenLimit(request) : "Committed. Done.",
  );
  const chat = await start(engine);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  const [stopped] = failed(engine, chat.id);
  assert.equal(stopped.metrics.resume.n, 1);
  assert.equal(stopped.metrics.resume.origin, stopped.id);
  assert.match(stopped.error, /JAI continues when the limit resets \(about .+\)\.$/);
  assert.equal(requests.length, 1, "nothing before the sweep");

  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
  const sent = sentText(requests[1]);
  assert.match(sent, /Your previous turn stopped at a usage limit, which has reset/);
  assert.match(sent, /check the current state before you repeat anything/);
  assert.match(sent, /cut off before it finished[^]*wrote-the-file/, "the stopped turn's calls");
  assert.equal(resumes(engine, chat.id).length, 1);
  assert.equal(engine.getChat(chat.id).queuePaused, null);
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "Committed. Done.");
  // Nothing more to resume.
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
});

test("a known reset time is waited out; an estimated one waits at least the backoff", async (t) => {
  const now = Date.now();
  let cooling = [
    {
      routeId: "one",
      provider: "test",
      model: "model",
      resetAt: now + 3_600_000,
      estimated: false,
    },
  ];
  const { engine, requests } = fixture(t, () => Promise.reject(quota()), {
    cooldowns: () => cooling,
    limits: { resumeGraceMs: 30_000, resumeBackoffMs: [1_200_000, 1_200_000, 1_200_000] },
  });
  const chat = await start(engine);
  const known = failed(engine, chat.id)[0].metrics.resume.at;
  assert.equal(known, now + 3_600_000 + 30_000);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1, "not due yet");

  cooling = [{ ...cooling[0], resetAt: Date.now() + 300_000, estimated: true }];
  const other = await start(engine);
  const estimated = failed(engine, other.id)[0].metrics.resume.at;
  assert.ok(estimated >= Date.now() + 1_100_000, "the backoff, not the 5-minute estimate");
});

test("with no route free when it is due, the resume waits again and nothing is added", async (t) => {
  let free = false;
  const { engine, requests } = fixture(
    t,
    (request, n) => (n === 0 ? Promise.reject(quota()) : "ok"),
    {
      routes: () => (free ? [route] : [{ ...route, exhausted: true }]),
      limits: { resumeRetryMs: 600_000 },
    },
  );
  const chat = await start(engine);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
  assert.equal(resumes(engine, chat.id).length, 0);
  const [stopped] = failed(engine, chat.id);
  assert.equal(stopped.metrics.resume.n, 1);
  assert.ok(stopped.metrics.resume.at >= Date.now() + 500_000);
  // Due again and free: it resumes.
  engine.db
    .prepare("UPDATE messages SET metrics=json_set(metrics,'$.resume.at',0) WHERE id=?")
    .run(stopped.id);
  free = true;
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
});

test("three resumes at most; the record still covers the first stopped turn", async (t) => {
  const { engine, requests } = fixture(t, (request, n) =>
    n === 0 ? workThenLimit(request) : Promise.reject(quota()),
  );
  const chat = await start(engine);
  for (let i = 0; i < 5; i++) {
    await engine.resumeSweep();
    await settle(engine);
  }
  assert.equal(requests.length, 4, "the turn and three resumes");
  assert.equal(resumes(engine, chat.id).length, 3);
  const replies = failed(engine, chat.id);
  assert.deepEqual(
    replies.map((m) => m.metrics.resume?.n ?? null),
    [1, 2, 3, null],
  );
  assert.ok(replies.slice(0, 3).every((m) => m.metrics.resume.origin === replies[0].id));
  assert.equal(
    engine.getChat(chat.id).queuePaused,
    "limited",
    "after the cap, a typed turn ends it",
  );
  assert.match(sentText(requests[3]), /wrote-the-file/, "the first turn's calls are still shown");
});

test("a message that waited from before the limit goes with the resume; the cap holds when its batch is taken again", async (t) => {
  const { engine, requests } = fixture(t, () => Promise.reject(quota()));
  const chat = await start(engine, "Start");
  waitsFromBefore(engine, chat.id, "Also update the README");
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
  assert.match(sentText(requests[1]), /Also update the README[^]*Your previous turn stopped/);
  for (let i = 0; i < 4; i++) {
    await engine.resumeSweep();
    await settle(engine);
  }
  assert.equal(requests.length, 4, "the turn and three resumes");
  const typed = engine
    .getChat(chat.id)
    .messages.filter((m) => m.role === "user" && m.content === "Also update the README");
  assert.equal(typed.length, 1, "the waiting message is not added again");
});

test("a turn sent now, Resume, or a turn that ends normally first: nothing resumes", async (t) => {
  let limited = true;
  const { engine, requests } = fixture(t, () => (limited ? Promise.reject(quota()) : "ok"));
  const a = await start(engine);
  limited = false;
  await engine.send(a.id, "now", route.id, { now: true });
  await settle(engine);
  const before = requests.length;
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, before);
  assert.equal(resumes(engine, a.id).length, 0);

  limited = true;
  const b = await start(engine);
  engine.resumeQueue(b.id);
  await settle(engine);
  const after = requests.length;
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, after);
  assert.equal(resumes(engine, b.id).length, 0);
});

test("the loop check never holds a resume", async (t) => {
  const { engine, requests, checks } = fixture(
    t,
    (request, n) => (n === 0 ? Promise.reject(quota()) : "ok"),
    { limits: { loopCheckAfter: 0 } },
  );
  const chat = await start(engine);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
  assert.equal(checks.filter((r) => r.purpose === "loop_check").length, 0);
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "ok");
});

test("a restart keeps the resume: a new engine's sweep finds it in the database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-resume-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const make = (fail) =>
    new FixtureChatEngine({
      dbPath: join(dir, "db.sqlite"),
      routes: [route],
      resumeAfterLimit: true,
      limits: { resumeSweepMs: 3_600_000, resumeBackoffMs: [0, 0, 0], resumeGraceMs: 0 },
      transport: {
        isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
        async run(request) {
          if (request.purpose) return "{}";
          seen.push(request.messages);
          if (fail) throw quota();
          return "Resumed.";
        },
      },
    });
  const first = make(true);
  const chat = first.createChat();
  await first.send(chat.id, "go", route.id).catch(() => {});
  await settle(first);
  first.close();
  const second = make(false);
  t.after(() => !second.closed && second.close());
  await settle(second);
  await second.resumeSweep();
  await settle(second);
  assert.equal(seen.length, 2);
  assert.equal(second.getChat(chat.id).messages.at(-1).content, "Resumed.");
});

test("off: a limit pauses as before and nothing resumes", async (t) => {
  const { engine, requests } = fixture(t, () => Promise.reject(quota()), { resume: false });
  const chat = await start(engine);
  const [stopped] = failed(engine, chat.id);
  assert.equal(stopped.metrics?.resume, undefined);
  assert.doesNotMatch(stopped.error, /JAI continues/);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
});

test("a failure that is not a limit is not resumed", async (t) => {
  const { engine, requests } = fixture(t, () => Promise.reject(new Error("broken")));
  const chat = await start(engine);
  assert.equal(failed(engine, chat.id)[0].metrics?.resume, undefined);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
});

test("a later turn that takes the same batch starts its own count: after the cap, the user's Resume is resumed again", async (t) => {
  const { engine, requests } = fixture(t, () => Promise.reject(quota()));
  const chat = await start(engine);
  waitsFromBefore(engine, chat.id, "Also X");
  for (let i = 0; i < 5; i++) {
    await engine.resumeSweep();
    await settle(engine);
  }
  assert.equal(requests.length, 4);
  engine.resumeQueue(chat.id);
  await settle(engine);
  assert.equal(requests.length, 5);
  const last = failed(engine, chat.id).at(-1);
  assert.equal(last.metrics.resume?.n, 1);
  assert.equal(last.metrics.resume.origin, last.id);
});

test("a message sent now after a failed resume that hits the limit starts at one", async (t) => {
  const { engine } = fixture(t, () => Promise.reject(quota()));
  const chat = await start(engine);
  waitsFromBefore(engine, chat.id, "Also X");
  await engine.resumeSweep();
  await settle(engine);
  await engine.send(chat.id, "new request", route.id, { now: true }).catch(() => {});
  await settle(engine);
  assert.equal(failed(engine, chat.id).at(-1).metrics.resume?.n, 1);
});

test("off: the 'temporarily limited' error still fails the turn and says JAI will retry", async (t) => {
  const cooling = [
    {
      routeId: "one",
      provider: "test",
      model: "model",
      account: "a",
      resetAt: Date.now() + 3_600_000,
      estimated: true,
    },
  ];
  const { engine } = fixture(t, () => "ok", {
    resume: false,
    routes: [{ ...route, exhausted: true }],
    cooldowns: () => cooling,
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "automatic").catch(() => {});
  await settle(engine);
  const c = engine.getChat(chat.id);
  assert.match(c.messages.at(-1).error, /temporarily limited\. JAI will retry after/);
  assert.notEqual(c.queuePaused, "limited");
});

test("on: the 'temporarily limited' error pauses as a limit and is resumed", async (t) => {
  const cooling = [
    {
      routeId: "one",
      provider: "test",
      model: "model",
      account: "a",
      resetAt: Date.now() + 3_600_000,
      estimated: true,
    },
  ];
  const { engine } = fixture(t, () => "ok", {
    routes: [{ ...route, exhausted: true }],
    cooldowns: () => cooling,
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "automatic").catch(() => {});
  await settle(engine);
  const c = engine.getChat(chat.id);
  assert.equal(c.queuePaused, "limited");
  assert.match(c.messages.at(-1).error, /Try again after[^]*JAI continues when the limit resets/);
  assert.equal(c.messages.at(-1).metrics.resume.n, 1);
});
