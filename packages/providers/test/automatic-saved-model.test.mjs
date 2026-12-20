import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { routers } from "@jai/router-plugin/routers";
import { selectRoute } from "@jai/router-plugin/select";

/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));
// This file tests keywords@1, the router before cards@1 (now the default): saved defaults, word classes and its fallbacks.

// Moved from the engine's tests: it drives ChatEngine with the router plugin's real slots.
const make = () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-engine-"));
  return { dir, dbPath: join(dir, "test.sqlite") };
};

test("Automatic keeps a saved default model selectable after a newer release appears", async () => {
  const { dir, dbPath } = make();
  const older = { id: "old", provider: "codex", model: "gpt-5-luna", account: "ChatGPT" },
    newer = { id: "new", provider: "codex", model: "gpt-6-luna", account: "ChatGPT" };
  const seen = [];
  const engine = new FixtureChatEngine({
    routerChoice: "keywords@1",
    dbPath,
    transport: { routes: async () => [older, newer], run: async () => "ok" },
    routers: pickWith((input) => {
      seen.push(input);
      return selectRoute(input);
    }),
  });
  try {
    const chat = engine.createChat();
    assert.equal((await engine.send(chat.id, "hello")).messages.at(-1).route.id, "new");
    assert.deepEqual(seen.at(-1).savedRoutes, []);
    engine.setSetting("automaticQuick", "codex:gpt-5-luna");
    assert.equal((await engine.send(chat.id, "hello")).messages.at(-1).route.id, "old");
    assert.deepEqual(
      seen.at(-1).routes.map((r) => r.id),
      ["new"],
    );
    // The saved quick model never wins the built-in ranking for a reasoning request.
    assert.equal((await engine.send(chat.id, "analyze this plan")).messages.at(-1).route.id, "new");
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model selections pool accounts, preserve old subscription pins, and honor effort and quota", () => {
  const hash = "a".repeat(64);
  const routes = [
    {
      id: "claude:plan:b:fable",
      provider: "claude",
      model: "fable",
      displayName: "Fable 5.2",
      identity: "b",
      efforts: ["low"],
    },
    {
      id: "claude:plan:c:fable",
      provider: "claude",
      model: "fable",
      displayName: "Fable 5.2",
      identity: "c",
      efforts: ["low", "high"],
    },
  ];
  const selected = selectRoute({ routes, preferred: `claude:plan:${hash}:fable`, effort: "high" });
  assert.equal(selected.route.identity, "c");
  assert.equal(
    selectRoute({
      routes,
      preferred: "claude:claude-fable-5-2",
      effort: "low",
      quotaFor: (r) => ({ usedPercent: r.identity === "b" ? 90 : 10 }),
    }).route.identity,
    "c",
  );
});

test("quota retries all accounts of a model before one different model and retains account exclusions", async () => {
  const { dir, dbPath } = make();
  const routes = ["a", "b", "c"].flatMap((identity) => [
    { id: `${identity}-sonnet`, provider: "claude", model: "sonnet", identity, efforts: ["high"] },
    { id: `${identity}-opus`, provider: "claude", model: "opus", identity, efforts: ["high"] },
  ]);
  let failC = false;
  const calls = [];
  const transport = {
    routes: async () => routes,
    isQuotaError: (e) => e.code === "QUOTA_EXHAUSTED",
    run: async ({ route }) => {
      calls.push(route.id);
      if (route.id === "c-sonnet" && !failC) return "ok";
      if (route.id === "c-opus") return "ok";
      throw Object.assign(new Error("quota"), {
        code: "QUOTA_EXHAUSTED",
        scope: route.identity === "a" ? "*" : route.model,
      });
    },
  };
  const engine = new FixtureChatEngine({
    dbPath,
    transport,
    routers,
    routerChoice: "keywords@1",
  });
  try {
    const chat = engine.createChat();
    await engine.send(chat.id, "hello");
    assert.deepEqual(calls, ["a-sonnet", "b-sonnet", "c-sonnet"]);
    calls.length = 0;
    failC = true;
    await engine.send(chat.id, "hello");
    assert.deepEqual(calls, ["a-sonnet", "b-sonnet", "c-sonnet", "b-opus", "c-opus"]);
    calls.length = 0;
    failC = false;
    await engine.send(chat.id, "hello", "claude:sonnet");
    assert.deepEqual(calls, ["a-sonnet", "b-sonnet", "c-sonnet"]);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy IDs for every real provider survive identity changes and preserve effort aliases", async () => {
  const { matchesModelSelection, legacySelectionEffort } = await import("@jai/plugin-api/models");
  const old = "a".repeat(64),
    current = "b".repeat(64);
  for (const [provider, profile, model] of [
    ["codex", "plan", "gpt-6"],
    ["claude", "plan", "sonnet"],
    ["antigravity", "default", "gemini-4"],
    ["openrouter", "default", "vendor/model:free"],
    ["orcarouter", "default", "vendor/model"],
  ]) {
    const route = {
      provider,
      model,
      id: `${provider}:${profile}:${current}:${model}`,
      legacyEfforts: { [`${provider}:${profile}:${current}:${model}-high`]: "high" },
    };
    assert.equal(matchesModelSelection(route, `${provider}:${profile}:${old}:${model}`), true);
    assert.equal(matchesModelSelection(route, `${provider}:${profile}:${old}:${model}-high`), true);
    assert.equal(
      legacySelectionEffort(route, `${provider}:${profile}:${old}:${model}-high`),
      "high",
    );
    assert.equal(matchesModelSelection(route, `${provider}:${profile}:not-a-hash:${model}`), false);
    assert.equal(matchesModelSelection(route, "constructor"), false);
  }
});

test("Antigravity quota is model-scoped and allows a different model on the same account", async () => {
  const { createTransport } = await import("../src/index.ts");
  const { dir, dbPath } = make();
  const calls = [];
  const routes = ["sonnet", "opus"].map((model) => ({
    id: `antigravity:default:${"a".repeat(64)}:${model}`,
    provider: "antigravity",
    identity: "account",
    model,
  }));
  const adapter = {
    routes: async () => routes,
    run: async ({ route }) => {
      calls.push(route.model);
      if (route.model === "sonnet")
        throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
      return "ok";
    },
  };
  const transport = createTransport({ antigravity: adapter });
  const engine = new FixtureChatEngine({
    dbPath,
    transport,
    routers,
    routerChoice: "keywords@1",
  });
  try {
    const chat = engine.createChat();
    await engine.send(chat.id, "hello");
    assert.deepEqual(calls, ["sonnet", "opus"]);
    assert.deepEqual(
      (await transport.routes()).map((r) => r.model),
      ["opus"],
    );
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("manual model routing spreads agents by in-flight account before quota", () => {
  const routes = ["a", "b"].map((identity) => ({
    id: identity,
    provider: "claude",
    model: "sonnet",
    identity,
  }));
  const selection = selectRoute({
    routes,
    preferred: "claude:sonnet",
    inFlightFor: (route) => (route.identity === "a" ? 1 : 0),
  });
  assert.equal(selection.route.identity, "b");
});

test("transport forwards the instructions channel to every provider", async () => {
  const { createTransport } = await import("../src/index.ts");
  const received = [];
  const adapter = {
    routes: async () => [],
    run: async (request) => {
      received.push(request.systemChannel);
      return "ok";
    },
  };
  const transport = createTransport({
    antigravity: adapter,
    chatgpt: adapter,
    claude: adapter,
    keyedRouters: adapter,
  });
  for (const provider of ["antigravity", "codex", "claude", "openrouter", "orcarouter"]) {
    await transport.run({ route: { provider }, messages: [], systemChannel: true });
  }
  assert.deepEqual(received, [true, true, true, true, true]);
});

test("Automatic reaches Google after both native providers despite competing high-effort models", async () => {
  const { dir, dbPath } = make();
  const calls = [];
  const routes = [
    { id: "astra", provider: "codex", model: "gpt-6-astra", identity: "a", efforts: ["high"] },
    { id: "argon", provider: "codex", model: "gpt-6-argon", identity: "b", efforts: ["high"] },
    { id: "claude", provider: "claude", model: "claude-opus", identity: "a", efforts: ["high"] },
    {
      id: "google-a",
      provider: "antigravity",
      model: "gemini-flash",
      identity: "a",
      efforts: ["medium"],
    },
    {
      id: "google-b",
      provider: "antigravity",
      model: "gemini-flash",
      identity: "b",
      efforts: ["medium"],
    },
  ];
  const engine = new FixtureChatEngine({
    routerChoice: "keywords@1",
    dbPath,
    routers,
    transport: {
      routes: async () => routes,
      run: async ({ route }) => {
        calls.push([route.id, route.effort]);
        if (route.id === "google-b") return "ok";
        throw Object.assign(new Error("throttled"), { code: "RATE_LIMITED" });
      },
    },
  });
  try {
    // A chat set to High: the native models offer only High and compete with Google's Medium-only accounts.
    const chat = engine.createChat();
    engine.setPreferredEffort(chat.id, "high");
    const result = await engine.send(chat.id, "analyze this plan");
    assert.deepEqual(calls, [
      ["astra", "high"],
      ["claude", "high"],
      ["google-a", "medium"],
      ["google-b", "medium"],
    ]);
    assert.equal(result.messages.at(-1).route.id, "google-b");
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Automatic allows Google accounts discovered after the first native failure", async () => {
  const { dir, dbPath } = make();
  const calls = [];
  let discoveries = 0;
  const native = [
    { id: "astra", provider: "codex", model: "gpt-6-astra", identity: "a", efforts: ["high"] },
    { id: "claude", provider: "claude", model: "claude-opus", identity: "a", efforts: ["high"] },
  ];
  const google = {
    id: "google",
    provider: "antigravity",
    model: "gemini-flash",
    identity: "a",
    efforts: ["medium"],
  };
  const engine = new FixtureChatEngine({
    routerChoice: "keywords@1",
    dbPath,
    routers,
    transport: {
      routes: async () => (++discoveries <= 2 ? native : [...native, google]),
      run: async ({ route }) => {
        calls.push(route.id);
        if (route.id === "google") return "ok";
        throw Object.assign(new Error("throttled"), { code: "RATE_LIMITED" });
      },
    },
  });
  try {
    await engine.send(engine.createChat().id, "analyze this plan");
    assert.deepEqual(calls, ["astra", "claude", "google"]);
    assert.equal(discoveries, 3);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
