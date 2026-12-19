import test from "node:test";
import assert from "node:assert/strict";
import { createTransport } from "../src/index.ts";

// What a failed route discovery says (Nick, 15 December 2026: a turn failed with "Selected model is unavailable." and nothing said that ChatGPT
// could not list its models). A provider that is asked and does not answer offers no routes, as it always did; the transport now also keeps
// why, as a fixed sentence, beside the routes it caches.
const route = (provider) => ({ id: `${provider}:a`, provider, model: "m", identity: "a" });
const adapter = (routes, extra = {}) => ({ routes, run: async () => "ok", ...extra });

test("a provider that rejects offers nothing, the others answer, and the reason is one fixed sentence", async () => {
  const secret = "token sk-live-123 in the provider's own text";
  const transport = createTransport({
    chatgpt: adapter(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }),
    claude: adapter(async () => [route("claude")]),
    keyedRouters: adapter(async () => {
      throw Object.assign(new Error(secret), { status: 503 });
    }),
  });
  const found = await transport.routesDetailed({ includeKeys: true });
  assert.deepEqual(
    found.routes.map((r) => r.provider),
    ["claude"],
  );
  const by = Object.fromEntries(found.problems.map((p) => [p.providers[0], p]));
  assert.equal(by.codex.kind, "unreachable");
  assert.equal(by.codex.message, "ChatGPT could not be reached.");
  assert.equal(by.codex.keyed, false);
  assert.equal(by.openrouter.kind, "http");
  assert.equal(by.openrouter.status, 503);
  assert.equal(by.openrouter.message, "The API-key routers answered with an error (HTTP 503).");
  assert.equal(by.openrouter.keyed, true);
  assert.ok(!JSON.stringify(found).includes(secret), "the provider's own text is never passed on");
  // `routes` is what it was.
  assert.deepEqual(
    (await transport.routes({ includeKeys: true })).map((r) => r.provider),
    ["claude"],
  );
});

test("the kinds: a sign-in the service refused, a deadline, and anything else", async () => {
  const kinds = async (error) => {
    const transport = createTransport({
      chatgpt: adapter(async () => {
        throw error;
      }),
    });
    const { problems } = await transport.routesDetailed({ preferred: "codex:m" });
    return [problems[0]?.kind, problems[0]?.message];
  };
  assert.deepEqual(await kinds(Object.assign(new Error("x"), { status: 401 })), [
    "signin",
    "ChatGPT did not accept the sign-in.",
  ]);
  assert.deepEqual(await kinds(Object.assign(new Error("x"), { name: "TimeoutError" })), [
    "timeout",
    "ChatGPT took too long to answer.",
  ]);
  assert.deepEqual(await kinds(new Error("Selected ChatGPT account changed.")), [
    "failed",
    "ChatGPT could not list its models.",
  ]);
});

test("a provider that answers with no routes (nothing signed in) is no problem", async () => {
  const transport = createTransport({ chatgpt: adapter(async () => []) });
  assert.deepEqual(await transport.routesDetailed(), { routes: [], problems: [] });
});

test("a provider past its deadline is not waited for, and says so; its late answer changes nothing", async () => {
  let answer;
  const slow = {
    ids: ["slow"],
    label: "Slowpoke",
    discoveryTimeoutMs: 20,
    routes: () => new Promise((resolve) => (answer = resolve)),
    run: async () => "ok",
  };
  const transport = createTransport({ providers: [slow] });
  const found = await transport.routesDetailed();
  assert.deepEqual(found.routes, []);
  assert.equal(found.problems.length, 1);
  assert.equal(found.problems[0].kind, "timeout");
  assert.equal(found.problems[0].message, "Slowpoke took too long to answer.");
  assert.ok(found.problems[0].ms >= 0);
  answer([route("slow")]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(found.routes, []);
});

test("a cached discovery returns the reasons it had, and a new one after invalidation asks again", async () => {
  let calls = 0;
  let down = true;
  const transport = createTransport({
    chatgpt: adapter(async () => {
      calls++;
      if (down) throw new TypeError("fetch failed");
      return [route("codex")];
    }),
  });
  const first = await transport.routesDetailed();
  const second = await transport.routesDetailed();
  assert.equal(calls, 1, "the second read is the cached one");
  assert.deepEqual(second.problems, first.problems);
  assert.equal(second.problems.length, 1);
  down = false;
  transport.invalidateRoutes();
  const third = await transport.routesDetailed();
  assert.equal(calls, 2);
  assert.deepEqual(third, { routes: [route("codex")], problems: [] });
});

test("a pin asks only its provider, and keeps that provider's reason", async () => {
  const transport = createTransport({
    chatgpt: adapter(async () => {
      throw new TypeError("fetch failed");
    }),
    claude: adapter(async () => {
      throw new TypeError("fetch failed");
    }),
  });
  const { problems } = await transport.routesDetailed({ preferred: "codex:gpt-6.2-sol" });
  assert.deepEqual(
    problems.map((p) => p.providers),
    [["codex"]],
  );
});

test("a provider that rejects after its deadline is counted once, and the answer already given does not change", async () => {
  let fail;
  const slow = {
    ids: ["slow"],
    label: "Slowpoke",
    discoveryTimeoutMs: 20,
    routes: () => new Promise((_resolve, reject) => (fail = reject)),
    run: async () => "ok",
  };
  const transport = createTransport({ providers: [slow] });
  const found = await transport.routesDetailed();
  assert.deepEqual(
    found.problems.map((p) => p.kind),
    ["timeout"],
  );
  fail(new TypeError("fetch failed"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    found.problems.map((p) => p.kind),
    ["timeout"],
  );
  const cached = await transport.routesDetailed();
  assert.deepEqual(
    cached.problems.map((p) => p.kind),
    ["timeout"],
  );
});
