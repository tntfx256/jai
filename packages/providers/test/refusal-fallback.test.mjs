import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createTransport } from "../src/index.ts";
import { routers } from "@jai/router-plugin/routers";

// A provider that refuses an account or a model (HTTP 401 or 403): the real engine, router and transport over adapters that refuse
// what a test says. docs/oauth-routing-fallback-plan.md, "Account failover rule".

const route = (provider, model, identity, extra = {}) => ({
  id: `${provider}:fixture:${identity}:${model}`,
  provider,
  model,
  identity,
  account: identity,
  efforts: ["low", "high"],
  contextWindow: 100_000,
  ...extra,
});
const sol = "gpt-6.2-sol",
  luna = "gpt-6-luna";
const denied = () =>
  Object.assign(Error("ChatGPT request failed (403)"), { code: "ACCESS_DENIED" });
const rejected = () =>
  Object.assign(Error("ChatGPT sign-in expired. Reconnect in Settings."), { code: "KEY_REJECTED" });

async function fixture(t, routes, run, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "jai-refusal-"));
  const calls = [];
  const providers = [...new Set(routes.map((item) => item.provider))].map((provider) => ({
    ids: [provider],
    routes: async () => routes.filter((item) => item.provider === provider),
    run: (request) => {
      calls.push(`${request.route.identity}/${request.route.model}`);
      return run(request);
    },
  }));
  const transport = createTransport({
    providers,
    antigravity: {
      routes: async () => [],
      run: async () => {
        throw Error("unexpected");
      },
    },
  });
  const replies = [];
  const engine = new FixtureChatEngine({
    dbPath: join(directory, "chat.sqlite"),
    transport,
    routers,
    ...(options.tools ? { toolRegistry: createMacTools({ workspaceRoot: directory }) } : {}),
  });
  engine.on("reply", (reply) => replies.push(reply));
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { engine, transport, calls, replies };
}
const lastReply = (engine, id) =>
  engine.getChat(id).messages.findLast((m) => m.role === "assistant");

test("Automatic moves to another model when every account is refused one", async (t) => {
  let first;
  const { engine, transport, calls, replies } = await fixture(
    t,
    ["a", "b"].flatMap((who) => [route("codex", sol, who), route("codex", luna, who)]),
    async ({ route: used }) => {
      first ??= used.model;
      if (used.model === first) throw denied();
      return "done";
    },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "Hello", "automatic");
  const reply = lastReply(engine, chat.id);
  assert.equal(reply.content, "done");
  assert.notEqual(reply.route.model, first);
  assert.match(reply.routeReason, /refused access/);
  assert.deepEqual(calls.slice(0, 2).sort(), [`a/${first}`, `b/${first}`]);
  assert.equal(calls.length, 3);
  assert.deepEqual(transport.cooldowns(), []);
  assert.deepEqual(
    replies.at(-1).routeFailures.map((f) => f.reason),
    ["refused", "refused"],
  );
});

test("Automatic with everything refused ends on the refusal, never on a usage limit", async (t) => {
  const { engine, transport } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", luna, "a")],
    async () => {
      throw denied();
    },
  );
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "Hello", "automatic"), {
    message: "ChatGPT request failed (403)",
  });
  assert.deepEqual(transport.cooldowns(), []);
});

test("a rejected token drops every model of that account", async (t) => {
  const { engine, calls } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", luna, "a")],
    async () => {
      throw rejected();
    },
  );
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "Hello", "automatic"), /sign-in expired/);
  assert.equal(calls.length, 1);
});

test("a pinned model tries its other account", async (t) => {
  let refusedAccount;
  const { engine } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", sol, "b")],
    async ({ route: used }) => {
      refusedAccount ??= used.identity;
      if (used.identity === refusedAccount) throw denied();
      return `done on ${used.identity}`;
    },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "Hello", `codex:${sol}`);
  assert.equal(lastReply(engine, chat.id).content, `done on ${refusedAccount === "a" ? "b" : "a"}`);
});

test("a pinned model with one account stops and names it, without trying another model", async (t) => {
  const { engine, calls } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", luna, "a")],
    async () => {
      throw denied();
    },
  );
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "Hello", `codex:${sol}`), {
    message: "ChatGPT request failed (403). Accounts tried: a (access refused).",
  });
  assert.deepEqual(calls, [`a/${sol}`]);
});

test("a pinned keyed route stops on its refusal", async (t) => {
  const keyed = route("openrouter", "vendor/model:free", "key", {
    billing: "key",
    account: "OpenRouter",
  });
  const { engine } = await fixture(t, [keyed], async () => {
    throw Object.assign(Error("OpenRouter denied access."), { code: "ACCESS_DENIED" });
  });
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "Hello", keyed.id), {
    message: "OpenRouter denied access. Tried: OpenRouter (access refused).",
  });
});

test("a refusal after text has streamed is never replayed", async (t) => {
  const { engine, calls } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", sol, "b")],
    async ({ onDelta }) => {
      onDelta("partial");
      throw denied();
    },
  );
  const chat = engine.createChat();
  await assert.rejects(engine.send(chat.id, "Hello", "automatic"), /403/);
  assert.equal(calls.length, 1);
});

test("a refusal and then a usage limit report both, and the refusal alone never pauses as limited", async (t) => {
  const { engine } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", luna, "a")],
    async ({ route: used }) => {
      if (used.model === sol) throw denied();
      throw Object.assign(Error("ChatGPT usage limit reached"), {
        code: "QUOTA_EXHAUSTED",
        scope: used.model,
      });
    },
  );
  const paused = (id) =>
    engine.db.prepare("SELECT queue_paused AS value FROM chats WHERE id=?").get(id).value;
  const pinned = engine.createChat();
  await assert.rejects(engine.send(pinned.id, "Hello", `codex:${sol}`), /403/);
  assert.notEqual(paused(pinned.id), "limited");
  const chat = engine.createChat();
  engine.setSetting("automaticQuick", `codex:${sol}`);
  await assert.rejects(engine.send(chat.id, "Hello", "automatic"), (error) => {
    assert.match(error.message, /usage limit/);
    assert.match(error.message, /403/);
    return true;
  });
});

const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const agentOf = (engine, chatId) =>
  engine.db.prepare("SELECT id FROM chats WHERE parent_chat_id=?").get(chatId).id;
const curated = "nvidia/nemotron-3.5-super-vl:free";
const keyedRoute = {
  ...route("openrouter", curated, "key", { billing: "key", account: "OpenRouter" }),
  id: `openrouter:${curated}`,
};

for (const [name, parentPick, listed] of [
  ["an agent on a model its starter chose reports what it can restart on", "automatic", true],
  [
    "an agent on the chat's own pinned model stops without suggesting another",
    `codex:${sol}`,
    false,
  ],
])
  test(name, async (t) => {
    let report;
    const { engine } = await fixture(
      t,
      [route("codex", sol, "a"), route("codex", luna, "a"), keyedRoute],
      async ({ route: used, messages, tools }) => {
        if (isAgent(messages)) throw denied();
        const text = messages.findLast((m) => m.role === "user").content;
        if (text !== "delegate") {
          report = text;
          return "noted";
        }
        const started = await tools.call({
          name: "agent_start",
          id: "s",
          arguments: {
            brief: "work",
            acceptance: "It is done.",
            ...(listed ? { model: `codex:${sol}` } : {}),
          },
        });
        assert.equal(started.isError, false, started.content);
        return `started on ${used.model}`;
      },
      { tools: true },
    );
    const chat = engine.createChat();
    if (parentPick !== "automatic") engine.setPreferredRoute(chat.id, parentPick);
    await engine.send(chat.id, "delegate", parentPick);
    await engine.whenIdle();
    assert.match(report, /ChatGPT request failed \(403\)/);
    if (listed) {
      const list = report.match(/one of these as model: (.*)\./)[1].split(", ");
      // Every provider an agent can be started on, not only the failed model's.
      assert.deepEqual(list.sort(), [`codex:${luna}`, `openrouter:${curated}`]);
    } else assert.doesNotMatch(report, /To retry/);
    assert.equal(
      lastReply(engine, agentOf(engine, chat.id)).routeReason,
      "Set when the agent was started.",
    );
  });

test("an agent that has already worked is not offered a restart when a later turn is refused", async (t) => {
  const reports = [];
  let agentTurns = 0;
  const { engine } = await fixture(
    t,
    [route("codex", sol, "a"), route("codex", luna, "a")],
    async ({ messages, tools }) => {
      if (isAgent(messages)) {
        if (agentTurns++) throw denied();
        return "did the work\nEvidence: ok\nOutcome: completed";
      }
      const text = messages.findLast((m) => m.role === "user").content;
      if (text === "delegate") {
        await tools.call({
          name: "agent_start",
          id: "s",
          arguments: { brief: "work", acceptance: "It is done.", model: `codex:${sol}` },
        });
        return "started";
      }
      if (text === "more") {
        const to = engine.db.prepare("SELECT id FROM chats WHERE role='agent'").get().id;
        const sent = await tools.call({
          name: "agent_message",
          id: "m",
          arguments: { to, text: "again" },
        });
        assert.equal(sent.isError, false, sent.content);
        return "asked";
      }
      reports.push(text);
      return "noted";
    },
    { tools: true },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "delegate", "automatic");
  await engine.whenIdle();
  await engine.send(chat.id, "more", "automatic");
  await engine.whenIdle();
  assert.match(reports.at(-1), /ChatGPT request failed \(403\)/);
  assert.doesNotMatch(reports.at(-1), /To retry/);
});
