// P4c-a's host calls on the phone's aliases: Cancel of a ChatGPT sign-in (before the redirect it ends the sign-in; once the token exchange
// has begun it cannot abort it) and Erase (every secret and the database go, a running reply refuses it, a sign-in is ended first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setNative } from "../../src/node/native.ts";
import { makeHost, memorySecrets, scripted, route, seedGoogle, until } from "./helpers.mjs";

const ISSUER = "https://auth.openai.com";
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
};

/** A native side that listens (port 4242) and can hand a request to the loopback server, as the phone's plugin does. The alias wires its
 * listener once per process, so one native serves every test. */
const handlers = new Map();
const nativeLoopback = () => {
  setNative({
    on: (name, handler) => handlers.set(name, handler),
    call: async (method) => (method === "listen" ? { server: "s1", port: 4242 } : {}),
  });
  return {
    redirect: (query) =>
      handlers.get("loopback")({
        server: "s1",
        request: "r1",
        method: "GET",
        url: `/auth/callback?${query}`,
      }),
  };
};

/** A fetch that answers OpenAI's discovery and holds the token request, so a test can act while the exchange is in flight. */
function signInWorld() {
  const token = { signals: [], release: undefined };
  const held = new Promise((resolve) => (token.release = resolve));
  const fetch = async (url, init = {}) => {
    const address = String(url);
    if (address.endsWith("/.well-known/openid-configuration")) return json(discovery);
    if (address === discovery.token_endpoint) {
      token.signals.push(init.signal);
      await held;
      return json({ error: "invalid_grant" }, 400);
    }
    return new Response("{}", { status: 404 });
  };
  return { fetch, token };
}

test("Cancel before the redirect ends the sign-in, and a second sign-in can start", async () => {
  const native = nativeLoopback();
  const world = signInWorld();
  const opened = [];
  const { host, bridge } = await makeHost({
    fetch: world.fetch,
    openExternal: (url) => void opened.push(url),
  });
  const first = bridge.signInProvider("codex");
  const ended = assert.rejects(first, /cancelled/);
  await until(() => opened.length === 1);
  await bridge.cancelSignIn("codex");
  await ended;
  const second = bridge.signInProvider("codex");
  const again = assert.rejects(second, /cancelled/);
  await until(() => opened.length === 2);
  await bridge.cancelSignIn("codex");
  await again;
  assert.ok(native);
  await host.close();
});

test("Cancel once the token exchange has begun does not abort it", async () => {
  const native = nativeLoopback();
  const world = signInWorld();
  const opened = [];
  const { host, bridge } = await makeHost({
    fetch: world.fetch,
    openExternal: (url) => void opened.push(url),
  });
  const signIn = bridge.signInProvider("codex");
  const settled = signIn.then(
    () => "done",
    (error) => error.message,
  );
  await until(() => opened.length === 1);
  const state = new URL(opened[0]).searchParams.get("state");
  native.redirect(`state=${state}&code=abc&client_id=agent-client-1`);
  await until(() => world.token.signals.length === 1);
  await bridge.cancelSignIn("codex");
  assert.equal(world.token.signals[0].aborted, false, "the exchange's signal was aborted");
  world.token.release();
  assert.doesNotMatch(await settled, /cancelled/);
  await host.close();
});

test("Cancel with no sign-in running is nothing, and only ChatGPT's is a provider", async () => {
  const { host, bridge } = await makeHost();
  await bridge.cancelSignIn("codex");
  await assert.rejects(bridge.cancelSignIn("claude"), /Unknown subscription provider/);
  await host.close();
});

test("Erase empties the keychain, deletes the database by file, and leaves the host closed", async () => {
  const secrets = memorySecrets();
  const erased = [];
  const { host, bridge } = await makeHost({
    secrets,
    fetch: async (url) =>
      String(url).endsWith("/key") ? json({ data: { label: "k" } }) : json({ data: [] }),
    eraseDatabase: (path) => void erased.push(path),
  });
  seedGoogle(secrets);
  await bridge.saveProviderKey("openrouter", "sk-or-v1-erase-me-0123456789");
  await bridge.saveToolSecret("tavily", "tvly-erase-me");
  secrets.map.set("file:/accounts/openai-oauth.json", "{}");
  secrets.map.set("file:/accounts/openai-host.json", "{}");
  assert.ok(secrets.map.size >= 4);
  await bridge.createChat();
  await bridge.eraseAll();
  assert.deepEqual([...secrets.map.keys()], [], "a secret survived the erase");
  assert.equal(erased.length, 1);
  assert.match(erased[0], /^\/host-.*\.sqlite$/);
});

test("Erase is refused, with its sentence, while a reply runs, and nothing is erased", async () => {
  const secrets = memorySecrets();
  const erased = [];
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  const provider = scripted(async () => (await held, "done"));
  const { host, bridge } = await makeHost({
    secrets,
    extraProviders: [provider.entry],
    eraseDatabase: (path) => void erased.push(path),
  });
  await bridge.saveToolSecret("tavily", "tvly-keep-me");
  const chat = await bridge.createChat();
  const sending = bridge.send(chat.id, "hello", route.id);
  await until(() => provider.seen.length === 1);
  await assert.rejects(bridge.eraseAll(), /A reply is still running\. Stop it first, then erase\./);
  assert.equal(secrets.map.get("tool:tavily"), "tvly-keep-me");
  assert.deepEqual(erased, []);
  finish();
  await sending;
  await bridge.eraseAll();
  assert.equal(secrets.map.size, 0);
  assert.equal(erased.length, 1);
});

test("Erase ends a sign-in first, so its tokens cannot land after the keychain is cleared", async () => {
  nativeLoopback();
  const world = signInWorld();
  const opened = [];
  const secrets = memorySecrets();
  const { host, bridge } = await makeHost({
    secrets,
    fetch: world.fetch,
    openExternal: (url) => void opened.push(url),
  });
  const signIn = bridge.signInProvider("codex");
  const ended = assert.rejects(signIn, /cancelled/);
  await until(() => opened.length === 1);
  await bridge.eraseAll();
  await ended;
  assert.equal(secrets.map.size, 0);
});

// Automatic with only an API key (the advisor's check 1, run and not read): the key pass takes the free models the composer offers.
const chunks = (text) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
function routerWorld(models) {
  return async (url, init = {}) => {
    const address = String(url);
    if (address.endsWith("/key")) return json({ data: { label: "k" } });
    if (address.includes("/models")) return json({ data: models.map((id) => ({ id })) });
    if (address.endsWith("/chat/completions")) return chunks("Answered by the key.");
    return new Response("{}", { status: 404 });
  };
}
async function sendOnAutomatic(models, provider = "openrouter") {
  const { host, bridge } = await makeHost({ fetch: routerWorld(models) });
  await bridge.saveProviderKey(provider, "sk-or-v1-automatic-0123456789");
  const routes = await bridge.routes();
  const chat = await bridge.createChat();
  let outcome;
  try {
    await bridge.send(chat.id, "hello", "automatic");
    await host.engine.whenIdle();
    const reply = (await bridge.getChat(chat.id)).messages.at(-1);
    outcome = {
      status: reply.status,
      route: reply.route,
      content: reply.content,
      error: reply.error,
    };
  } catch (error) {
    outcome = { thrown: error.message };
  }
  await host.close();
  return { routes: routes.map((r) => r.id), outcome };
}

test("Automatic with only a key: a free model the composer offers answers, on either router", async () => {
  const free = await sendOnAutomatic(["nvidia/nemotron-3.5-super-vl:free"]);
  assert.equal(free.outcome.status, "complete");
  assert.equal(free.outcome.route.model, "nvidia/nemotron-3.5-super-vl:free");
  assert.equal(free.outcome.content, "Answered by the key.");
  const orca = await sendOnAutomatic(["deepseek/deepseek-v4.1-flash-free"], "orcarouter");
  assert.equal(orca.outcome.status, "complete");
  assert.equal(orca.outcome.route.provider, "orcarouter");
});

test("Automatic with a key that lists only models the composer does not offer: routes are listed, and the send is refused with the engine's sentence", async () => {
  const paid = await sendOnAutomatic(["openai/gpt-paid-only"]);
  assert.equal(paid.routes.length, 1, "the key still makes a route, so 'ready' is true");
  assert.equal(paid.outcome.thrown, "No signed-in subscription is available.");
});

test("a second sign-in is refused and the first stays tracked: Cancel still ends it", async () => {
  nativeLoopback();
  const world = signInWorld();
  const opened = [];
  const { host, bridge } = await makeHost({
    fetch: world.fetch,
    openExternal: (url) => void opened.push(url),
  });
  const first = bridge.signInProvider("codex");
  const ended = assert.rejects(first, /cancelled/);
  await until(() => opened.length === 1);
  await assert.rejects(bridge.signInProvider("codex"), /sign-in is already open/);
  await bridge.cancelSignIn("codex");
  await ended;
  await host.close();
});

test("a refused Erase leaves a waiting sign-in running", async () => {
  nativeLoopback();
  const world = signInWorld();
  const opened = [];
  let finish;
  const held = new Promise((resolve) => (finish = resolve));
  const provider = scripted(async () => (await held, "done"));
  const { host, bridge } = await makeHost({
    fetch: world.fetch,
    extraProviders: [provider.entry],
    openExternal: (url) => void opened.push(url),
  });
  const signIn = bridge.signInProvider("codex");
  const settled = signIn.then(
    () => "done",
    (error) => error.message,
  );
  await until(() => opened.length === 1);
  const chat = await bridge.createChat();
  const sending = bridge.send(chat.id, "hello", route.id);
  await until(() => provider.seen.length === 1);
  await assert.rejects(bridge.eraseAll(), /A reply is still running/);
  const state = await Promise.race([
    settled,
    new Promise((r) => setTimeout(() => r("waiting"), 100)),
  ]);
  assert.equal(state, "waiting", "the sign-in was ended by a refused erase");
  await bridge.cancelSignIn("codex");
  assert.match(await settled, /cancelled/);
  finish();
  await sending;
  await host.close();
});

test("a token refresh while a sign-in waits does not switch Cancel off", async () => {
  nativeLoopback();
  const world = signInWorld();
  const opened = [];
  const fetch = async (url, init = {}) => {
    if (String(url) === discovery.token_endpoint && String(init.body).includes("refresh_token"))
      return json({ error: "invalid_grant" }, 400);
    return world.fetch(url, init);
  };
  const { host, bridge } = await makeHost({ fetch, openExternal: (url) => void opened.push(url) });
  const signIn = bridge.signInProvider("codex");
  const ended = assert.rejects(signIn, /cancelled/);
  await until(() => opened.length === 1);
  await fetch(discovery.token_endpoint, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "r" }),
  });
  await bridge.cancelSignIn("codex");
  await ended;
  await host.close();
});
