import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createTransport } from "../src/index.ts";
import { routers } from "@jai/router-plugin/routers";
// This file tests keywords@1, the router before cards@1 (now the default): saved defaults, word classes and its fallbacks.

// A route that stalls before doing anything (Claude Code going silent, a process that leaves, an empty reply): Automatic tries
// another route once before the turn fails and the chat's queue pauses. A pinned chat, and a stall after work began, fail as before.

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
const opus = route("claude", "claude-opus-5-5", "a", { chatPickOnly: true });
const sol = route("codex", "gpt-6.2-sol", "a");
const luna = route("codex", "gpt-6-luna", "a");
const terra = route("codex", "gpt-6.1-terra", "a");
const stall = (text = "Claude Code stopped responding.") =>
  Object.assign(Error(text), { code: "STALLED" });

async function fixture(t, routes, run, routerChoice = "keywords@1") {
  const directory = await mkdtemp(join(tmpdir(), "jai-stall-"));
  const calls = [];
  const providers = [...new Set(routes.map((item) => item.provider))].map((provider) => ({
    ids: [provider],
    routes: async () => routes.filter((item) => item.provider === provider),
    run: (request) => {
      calls.push(request.route.model);
      // A turn that kept retrying would spin without yielding, past any test timeout: a cap ends it, and the asserts fail.
      if (calls.length > 6) throw Error("too many tries");
      return run(request, calls.length);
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
  const engine = new FixtureChatEngine({
    routerChoice,
    dbPath: join(directory, "chat.sqlite"),
    transport,
    routers,
  });
  engine.setSetting("automaticQuick", "codex:gpt-6.2-sol");
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { engine, calls };
}

test(
  "an Automatic turn whose route stalls before any work runs once more on another route",
  { timeout: 30_000 },
  async (t) => {
    const { engine, calls } = await fixture(t, [sol, luna], async ({ route: used }) => {
      if (used.model === sol.model) throw stall("ChatGPT ended without a complete reply.");
      return "answer";
    });
    const chat = engine.createChat();
    const last = (await engine.send(chat.id, "Hello")).messages.at(-1);
    assert.deepEqual(calls, [sol.model, luna.model]);
    assert.equal(last.content, "answer");
    assert.match(last.routeReason, /^gpt-6.2-sol stopped responding; /);
    assert.equal(engine.getChat(chat.id).queuePaused ?? null, null);
    // A model service that stopped sending after its own retries is a stall too.
    const timedOut = await fixture(t, [sol, luna], async ({ route: used }) => {
      if (used.model === sol.model)
        throw Object.assign(Error("The model service sent nothing for 120 seconds."), {
          transient: true,
        });
      return "answer";
    });
    const other = timedOut.engine.createChat();
    await timedOut.engine.send(other.id, "Hello");
    assert.deepEqual(timedOut.calls, [sol.model, luna.model]);
  },
);

test(
  "under cards@1 a stall before any work runs once more on another route",
  { timeout: 30_000 },
  async (t) => {
    const { engine, calls } = await fixture(
      t,
      [sol, luna],
      async ({ route: used }) => {
        if (used.model === luna.model) throw stall("ChatGPT ended without a complete reply.");
        return "answer";
      },
      "cards@1",
    );
    const chat = engine.createChat();
    const last = (await engine.send(chat.id, "Hello")).messages.at(-1);
    // A short greeting is light work (Luna); its stall goes to Sol, once.
    assert.deepEqual(calls, [luna.model, sol.model]);
    assert.equal(last.content, "answer");
    assert.match(last.routeReason, /^gpt-6-luna stopped responding; /);
  },
);

test(
  "a pinned Claude Code turn that stalls before any work runs once more on its model",
  { timeout: 30_000 },
  async (t) => {
    const once = await fixture(t, [opus, sol], async (request, n) => {
      if (n === 1) throw stall();
      return "answer";
    });
    let chat = once.engine.createChat();
    const last = (await once.engine.send(chat.id, "Hello", "claude:claude-opus-5-5")).messages.at(
      -1,
    );
    assert.deepEqual(once.calls, [opus.model, opus.model]);
    assert.equal(last.content, "answer");
    assert.match(
      last.routeReason,
      /^claude-opus-5-5 stopped responding; You selected this model\.$/,
    );
    // A second stall ends the turn with it.
    const twice = await fixture(t, [opus, sol], async () => {
      throw stall();
    });
    chat = twice.engine.createChat();
    await assert.rejects(
      twice.engine.send(chat.id, "Hello", "claude:claude-opus-5-5"),
      /stopped responding/,
    );
    assert.deepEqual(twice.calls, [opus.model, opus.model]);
  },
);

test(
  "a pinned stall leaves the other accounts their tries, and a dropped connection is a stall",
  { timeout: 30_000 },
  async (t) => {
    // Pinned opus on accounts a and b: a stalls, b hits its limit, and a is tried again.
    const opusB = route("claude", "claude-opus-5-5", "b", { chatPickOnly: true });
    const seen = [];
    const pinned = await fixture(t, [opus, opusB], async ({ route: used }) => {
      seen.push(used.identity);
      if (seen.length === 1) throw stall();
      if (used.identity === "b")
        throw Object.assign(Error("Claude Code reached your subscription limit."), {
          code: "QUOTA_EXHAUSTED",
        });
      return "answer";
    });
    const chat = pinned.engine.createChat();
    const last = (await pinned.engine.send(chat.id, "Hello", "claude:claude-opus-5-5")).messages.at(
      -1,
    );
    assert.equal(last.content, "answer");
    assert.equal(seen.length, 3);
    assert.notEqual(seen[1], seen[0]);
    assert.equal(seen[2], seen[0]);
    // A fetch that failed after the provider's own retries is a stall too.
    const dropped = await fixture(t, [sol, luna], async ({ route: used }) => {
      if (used.model === sol.model) throw new TypeError("fetch failed");
      return "answer";
    });
    const other = dropped.engine.createChat();
    await dropped.engine.send(other.id, "Hello");
    assert.deepEqual(dropped.calls, [sol.model, luna.model]);
  },
);

test(
  "one retry per turn: a second stall ends it, and a later limit is what the user is told",
  { timeout: 30_000 },
  async (t) => {
    const three = await fixture(t, [sol, luna, terra], async () => {
      throw stall("ChatGPT ended without a complete reply.");
    });
    let chat = three.engine.createChat();
    await assert.rejects(three.engine.send(chat.id, "Hello"), /without a complete reply/);
    assert.equal(three.calls.length, 2);
    const limited = await fixture(t, [sol, luna], async ({ route: used }) => {
      if (used.model === sol.model) throw stall("ChatGPT ended without a complete reply.");
      throw Object.assign(Error("ChatGPT usage limit reached"), {
        code: "QUOTA_EXHAUSTED",
        scope: used.model,
      });
    });
    chat = limited.engine.createChat();
    await assert.rejects(limited.engine.send(chat.id, "Hello"), /usage limit/);
    assert.deepEqual(limited.calls, [sol.model, luna.model]);
  },
);

test(
  "when a stall leaves nothing to try, a limit hit since then is what the user is told",
  { timeout: 30_000 },
  async (t) => {
    // sol on account a stalls; luna on account b hits an account-wide limit, which rules out terra on account b too.
    const lunaB = route("codex", "gpt-6-luna", "b");
    const terraB = route("codex", "gpt-6.1-terra", "b");
    const { engine, calls } = await fixture(t, [sol, lunaB, terraB], async ({ route: used }) => {
      if (used.model === sol.model) throw stall("ChatGPT ended without a complete reply.");
      throw Object.assign(Error("ChatGPT usage limit reached"), { code: "QUOTA_EXHAUSTED" });
    });
    const chat = engine.createChat();
    await assert.rejects(engine.send(chat.id, "Hello"), /usage limit/);
    assert.equal(calls.length, 2);
  },
);

test(
  "a stall after streamed text, and any other failure, end the turn at once",
  { timeout: 30_000 },
  async (t) => {
    const streamed = await fixture(t, [sol, luna], async ({ onDelta }) => {
      onDelta("partial");
      throw stall("ChatGPT ended without a complete reply.");
    });
    let chat = streamed.engine.createChat();
    await assert.rejects(streamed.engine.send(chat.id, "Hello"), /without a complete reply/);
    assert.deepEqual(streamed.calls, [sol.model]);
    const other = await fixture(t, [sol, luna], async () => {
      throw Error("fixture failure");
    });
    chat = other.engine.createChat();
    await assert.rejects(other.engine.send(chat.id, "Hello"), /fixture failure/);
    assert.deepEqual(other.calls, [sol.model]);
  },
);
