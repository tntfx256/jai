// JAI runs ChatGPT on one account at a time, and only the user picks another (docs/chatgpt-account-plan.md). Here the real account
// store, adapter, transport and engine run together against a made-up service: no test reads the real accounts or reaches OpenAI.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createChatGPT } from "../src/chatgpt.ts";
import { createChatGPTAccounts } from "../src/chatgpt-accounts.ts";
import { createTransport } from "../src/index.ts";

const A = "a@example.test",
  B = "b@example.test",
  MODEL = "codex:gpt-test";
const saved = (id, label) => ({
  id,
  subject: `subject-${id}`,
  label,
  revision: 0,
  accessToken: `token-${id}`,
  refreshToken: `refresh-${id}`,
  expiresAt: Date.now() + 3_600_000,
  scopes: ["chatgpt.tokens.use.direct"],
});
const models = {
  models: [
    {
      slug: "gpt-test",
      display_name: "Test",
      visibility: "list",
      context_window: 10000,
      supported_reasoning_levels: [{ effort: "low" }],
      default_reasoning_level: "low",
    },
  ],
};
const reply = () =>
  new Response(
    [
      { type: "response.output_text.delta", delta: "done" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
const failures = {
  "a usage limit": () =>
    Response.json(
      { error: { code: "subscription_sharing_usage_limit_exceeded" } },
      { status: 429 },
    ),
  "a rate limit": () => Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 }),
  "a rejected sign-in": () => Response.json({ error: { code: "invalid_token" } }, { status: 401 }),
  "a refusal": () => Response.json({ error: { code: "forbidden" } }, { status: 403 }),
};

async function setup(t, { failing = {}, resumeAfterLimit = false, patch = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), "jai-one-account-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "openai-oauth.json"),
    JSON.stringify({
      revision: 1,
      active: "a",
      preferred: "a",
      accounts: [saved("a", A), saved("b", B)],
      ...patch,
    }),
  );
  const accounts = createChatGPTAccounts({ home });
  // The token each model request carried, so which account a turn used.
  const used = [];
  const chatgpt = createChatGPT({
    retry: { attempts: 0 },
    accounts,
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return Response.json(models);
      const account = new Headers(init.headers).get("Authorization").replace("Bearer token-", "");
      used.push(account);
      return failing[account] ? failing[account]() : reply();
    },
  });
  const transport = createTransport({ chatgpt });
  const engine = new FixtureChatEngine({
    dbPath: join(home, "test.sqlite"),
    transport,
    retriever: {},
    resumeAfterLimit,
  });
  t.after(() => engine.close());
  const chat = engine.createChat();
  const send = (words = "hello", model = MODEL) => engine.send(chat.id, words, model);
  const last = () => engine.getChat(chat.id).messages.at(-1);
  const pick = async (id) => {
    await accounts.useAccount(id);
    transport.invalidateRoutes();
  };
  return { home, accounts, chatgpt, transport, engine, chat, send, last, pick, used };
}

const until = async (check) => {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("the turn did not finish");
};

test("the store marks one account in use, and only a pick or its removal changes it", async (t) => {
  const x = await setup(t);
  const inUse = async () => (await x.accounts.list()).filter((a) => a.inUse).map((a) => a.id);
  assert.deepEqual(await inUse(), ["a"]);
  await x.accounts.useAccount("b");
  assert.deepEqual(await inUse(), ["b"]);
  await x.accounts.signOutAccount("b");
  assert.deepEqual(await inUse(), ["b"], "a signed-out account stays the one in use");
  await x.accounts.removeAccount("b");
  assert.deepEqual(await inUse(), ["a"]);
  await assert.rejects(x.accounts.useAccount("b"), /no longer saved/);
});

test("only the account in use is offered; signed out, ChatGPT offers nothing until another is picked", async (t) => {
  const x = await setup(t);
  const offered = async () => (await x.chatgpt.routes()).map((route) => route.account);
  assert.deepEqual(await offered(), [A]);
  await x.accounts.useAccount("b");
  assert.deepEqual(await offered(), [B]);
  await x.accounts.signOutAccount("b");
  assert.deepEqual(await offered(), [], "JAI does not move to another account by itself");
});

test("a list pinned to one account, as the evals pin it, still offers it", async (t) => {
  const x = await setup(t);
  const pinned = createChatGPT({
    retry: { attempts: 0 },
    accounts: {
      list: async () => (await x.accounts.list()).filter((a) => a.id === "b"),
      accessToken: (...args) => x.accounts.accessToken(...args),
    },
    fetch: async () => Response.json(models),
  });
  assert.deepEqual(
    (await pinned.routes()).map((route) => route.account),
    [B],
  );
});

for (const [name, failure] of Object.entries(failures))
  test(`${name} on the account in use never moves to the other one`, async (t) => {
    const x = await setup(t, { failing: { a: failure } });
    await assert.rejects(x.send());
    assert.ok(x.used.length && x.used.every((account) => account === "a"), x.used.join());
    assert.match(x.last().error, new RegExp(A));
    assert.deepEqual(x.last().metrics.accountEnd, { provider: "codex", account: A });
    // The next turn finds no route on the account, and still does not take the other one.
    await x.send("again").catch(() => {});
    assert.ok(
      x.used.every((account) => account === "a"),
      x.used.join(),
    );
  });

test("after a limit the next turn names the account and offers it again", async (t) => {
  const x = await setup(t, { failing: { a: failures["a usage limit"] } });
  await assert.rejects(x.send(), new RegExp(`${A} reached its ChatGPT usage limit`));
  await assert.rejects(x.send("again"), new RegExp(`${A} reached its ChatGPT usage limit`));
  assert.deepEqual(x.last().metrics.accountEnd, { provider: "codex", account: A });
  assert.deepEqual(x.used, ["a"]);
});

test("every turn runs on the account in use", async (t) => {
  const x = await setup(t);
  for (let turn = 0; turn < 5; turn++) await x.send(`turn ${turn}`);
  assert.deepEqual([...new Set(x.used)], ["a"]);
  await x.pick("b");
  x.used.length = 0;
  await x.send("on the other");
  assert.deepEqual([...new Set(x.used)], ["b"]);
});

test("picking another account and sending again finishes the reply there", async (t) => {
  const x = await setup(t, { failing: { a: failures["a usage limit"] } });
  await assert.rejects(x.send());
  const ended = x.last();
  await x.pick("b");
  x.engine.sendAgain(x.chat.id, ended.id);
  await until(() => x.last().id !== ended.id && x.last().status === "complete");
  assert.equal(x.used.at(-1), "b");
  // A reply that is no longer the newest is left alone.
  const calls = x.used.length;
  x.engine.sendAgain(x.chat.id, ended.id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(x.used.length, calls);
});

test("picking another account resumes what the old one's limit stopped, without waiting for its reset", async (t) => {
  const x = await setup(t, {
    failing: { a: failures["a usage limit"] },
    resumeAfterLimit: true,
  });
  await assert.rejects(x.send());
  const ended = x.last();
  assert.ok(ended.metrics.resume.at > Date.now());
  await x.pick("b");
  await x.engine.accountChanged();
  await until(() => x.last().id !== ended.id && x.last().status === "complete");
  assert.equal(x.used.at(-1), "b");
});

test("a saved pick that names the other account runs its model on the account in use", async (t) => {
  const x = await setup(t);
  await x.send("hello", `codex:plan:${"f".repeat(64)}:gpt-test`);
  assert.deepEqual(x.used, ["a"]);
});

test("sending again does nothing for a reply no account ended, or for an agent", async (t) => {
  const x = await setup(t);
  await x.send();
  const calls = x.used.length;
  x.engine.sendAgain(x.chat.id, x.last().id);
  x.engine.db.prepare("UPDATE chats SET role='agent' WHERE id=?").run(x.chat.id);
  assert.doesNotThrow(() => x.engine.sendAgain(x.chat.id, x.last().id));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(x.used.length, calls);
});
