// P5-a on the phone host (docs/mobile-step-3-plan.md, "P5-a in detail"): first, what a typed answer does to a planner card; then one
// sign-in across the three providers, the Erase hook, the client config, and the accounts through the phone's own listener.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gEvent } from "../../../desktop/test/fixtures/planner-provider.mjs";
import { setNative } from "../../src/node/native.ts";
import { deviceParts } from "../../src/host/device.ts";
import { scriptedParts } from "../../src/app/scripted.ts";
import {
  makeHost,
  memorySecrets,
  pretendWorld,
  route,
  scripted,
  seedGoogle,
  until,
} from "./helpers.mjs";

const NOW = () => Date.parse("2026-12-11T10:00:00Z");

/** A chat holding one Planner write at its Apply card, over the pretend Google. */
async function held() {
  const world = pretendWorld({ google: { events: [gEvent("Standup")] } });
  const secrets = memorySecrets();
  seedGoogle(secrets);
  const calls = [
    { name: "calendar_read", arguments: { from: "2026-12-11", to: "2026-12-12" } },
    {
      name: "calendar_create",
      arguments: { title: "Dentist", date: "2026-12-12", start: "10:00" },
    },
  ];
  const provider = scripted(async (request, n) => {
    if (n > 0) return "done";
    for (const [i, call] of calls.entries()) await request.tools.call({ id: `c${i}`, ...call });
    return "Asked.";
  });
  const made = await makeHost({
    secrets,
    fetch: world.fetch,
    now: NOW,
    zone: () => "Europe/Istanbul",
    extraProviders: [provider.entry],
  });
  const chat = await made.bridge.createChat();
  await made.bridge.send(chat.id, "add it", route.id);
  const asked = await made.bridge.getChat(chat.id);
  assert.deepEqual(asked.decision.options, ["Apply", "Don’t Apply"]);
  assert.deepEqual(world.writes(), [], "nothing is written before an answer");
  return { ...made, world, chat, asked, provider };
}

// What a typed answer to a planner card does. Read, not assumed: the result decides P5-b's rules (whether the model's words can write).
for (const text of ["Apply", "apply", "Yes, go ahead", "Don’t Apply"])
  test(`a typed answer "${text}" to a held Planner write: what is written`, async () => {
    const { host, bridge, world, chat } = await held();
    const sent = await bridge.send(chat.id, text, route.id).then(
      () => "accepted",
      (error) => `refused: ${error.message}`,
    );
    await host.engine.whenIdle();
    const writes = world.writes().length;
    const after = (await bridge.getChat(chat.id)).decision;
    console.log(
      `typed "${text}": ${sent}; wrote ${writes}; card ${after ? "still open" : "closed"}`,
    );
    // The card is the only gate: typed words never write.
    assert.equal(writes, 0, `a typed "${text}" wrote to the calendar`);
    await host.close();
  });

// ---- Google and Microsoft sign-ins through the phone's own listener ----

const SECRET = "SECRET-SENTINEL-7f3a91";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const MICROSOFT_TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

/** A native side that listens (port 4242) and hands a request to the loopback server, as the phone's plugin does. */
const handlers = new Map();
const nativeLoopback = () => {
  setNative({
    on: (name, handler) => handlers.set(name, handler),
    call: async (method) => (method === "listen" ? { server: "s1", port: 4242 } : {}),
  });
  return {
    redirect: (query) =>
      handlers.get("loopback")({ server: "s1", request: "r1", method: "GET", url: `/?${query}` }),
  };
};

/**
 * Google's and Microsoft's token endpoints, and Google's revoke. `hold()` makes the next code exchange wait until `release()`; every
 * request is kept, with its signal, so a test can see what was sent and whether it was aborted.
 */
function accountsWorld({ address = "nick@example.test", hold = false } = {}) {
  const sent = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const fetch = async (url, init = {}) => {
    const body = String(init.body ?? "");
    sent.push({ url: String(url), body, signal: init.signal });
    if (String(url) === GOOGLE_TOKEN || String(url) === MICROSOFT_TOKEN) {
      if (body.includes("grant_type=authorization_code")) {
        if (hold) await held;
        return json({
          access_token: "access-token-value",
          refresh_token: "refresh-token-value",
          expires_in: 3600,
          scope:
            String(url) === GOOGLE_TOKEN
              ? "openid email https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/tasks"
              : "openid email offline_access Calendars.ReadWrite Tasks.ReadWrite User.Read",
          id_token: jwt({ email: address, oid: "oid-1", tid: "tenant-1" }),
        });
      }
      return json({ access_token: "renewed-access", expires_in: 3600 });
    }
    if (String(url) === "https://oauth2.googleapis.com/revoke") return json({});
    return json({}, 404);
  };
  return { fetch, sent, release };
}
const waitingHost = async (world, extra = {}) => {
  const opened = [];
  const made = await makeHost({
    fetch: world.fetch,
    openExternal: (url) => void opened.push(url),
    googleClient: () => ({ clientId: "google-client", clientSecret: SECRET }),
    microsoftClient: () => ({ clientId: "microsoft-client" }),
    ...extra,
  });
  return { ...made, opened };
};
const stateOf = (url) => new URL(url).searchParams.get("state");
const settle = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

for (const [provider, address] of [
  ["google", "nick@example.test"],
  ["microsoft", "nick@outlook.test"],
]) {
  test(`${provider}: a sign-in through the native listener lists the account; a restart keeps it; Erase removes it; the secret is in no result`, async () => {
    const native = nativeLoopback();
    const world = accountsWorld({ address });
    const secrets = memorySecrets();
    const first = await waitingHost(world, { secrets });
    const results = [];
    const signIn = first.bridge.accounts.connect(provider);
    await until(() => first.opened.length === 1);
    native.redirect(`state=${stateOf(first.opened[0])}&code=abc`);
    const shown = await signIn;
    results.push(shown, await first.bridge.accounts.list());
    assert.equal(shown.address, address);
    assert.equal(first.closed.length, 1, "the sign-in sheet was closed");
    const listed = (await first.bridge.accounts.list()).accounts;
    assert.deepEqual(
      listed.map((a) => [a.provider, a.address, a.state]),
      [[provider, address, "connected"]],
    );
    assert.ok(
      [...secrets.map.keys()].some((name) => name.startsWith("account:")),
      "the token is in the keychain",
    );
    // The secret went to Google in the exchange (that is how it signs in) and to nothing else the page can see.
    if (provider === "google")
      assert.ok(
        world.sent.some((r) => r.body.includes(SECRET)),
        "Google's exchange carried it",
      );
    assert.doesNotMatch(JSON.stringify(results), new RegExp(SECRET));
    await first.host.close();

    const second = await waitingHost(world, { secrets });
    assert.deepEqual(
      (await second.bridge.accounts.list()).accounts.map((a) => a.address),
      [address],
      "the account survived a restart",
    );
    await second.bridge.eraseAll();
    assert.deepEqual(
      [...secrets.map.keys()].filter((name) => name.startsWith("account")),
      [],
      "Erase removed the account's tokens",
    );
  });
}

test("one sign-in at a time across the three providers; Cancel ends whichever waits, so the next can start", async () => {
  nativeLoopback();
  const { host, bridge, opened } = await waitingHost(accountsWorld());
  const google = settle(bridge.accounts.connect("google"));
  await until(() => opened.length === 1);
  for (const refused of [
    () => bridge.accounts.connect("microsoft"),
    () => bridge.accounts.connect("google"),
    () => bridge.signInProvider("codex"),
  ])
    await assert.rejects(refused(), /sign-in is already open/);
  assert.equal(opened.length, 1, "a refused sign-in opened nothing");
  // A page that was left and come back to names ChatGPT; it still frees the Google sign-in.
  await bridge.cancelSignIn("codex");
  assert.equal((await google).error?.name, "AbortError");
  const microsoft = settle(bridge.accounts.connect("microsoft"));
  await until(() => opened.length === 2);
  await bridge.cancelSignIn("microsoft");
  assert.equal((await microsoft).error?.name, "AbortError");
  await assert.rejects(bridge.cancelSignIn("claude"), /Unknown subscription provider/);
  await assert.rejects(bridge.accounts.connect("yahoo"), /Unknown provider/);
  await host.close();
});

for (const provider of ["google", "microsoft"])
  test(`${provider}: Cancel once the token exchange has begun does not abort it`, async () => {
    const native = nativeLoopback();
    const world = accountsWorld({ hold: true });
    const { host, bridge, opened } = await waitingHost(world);
    const signIn = settle(bridge.accounts.connect(provider));
    await until(() => opened.length === 1);
    native.redirect(`state=${stateOf(opened[0])}&code=abc`);
    await until(() => world.sent.some((r) => r.body.includes("authorization_code")));
    await bridge.cancelSignIn("google");
    const exchange = world.sent.find((r) => r.body.includes("authorization_code"));
    assert.equal(exchange.signal?.aborted ?? false, false, "the exchange was aborted");
    world.release();
    const done = await signIn;
    assert.equal(done.error, undefined, String(done.error));
    assert.equal((await bridge.accounts.list()).accounts.length, 1);
    await host.close();
  });

test("a token refresh the host makes while a sign-in waits does not switch Cancel off", async () => {
  nativeLoopback();
  const world = accountsWorld();
  const secrets = memorySecrets();
  seedGoogle(secrets);
  const { host, bridge, opened } = await waitingHost(world, { secrets });
  const signIn = settle(bridge.accounts.connect("microsoft"));
  await until(() => opened.length === 1);
  // A read of the saved Google account renews its token: a POST through the host's own fetch (grant_type=refresh_token).
  await bridge.planner
    .card("calendar_read", { from: "2026-12-11", to: "2026-12-12" })
    .catch(() => {});
  assert.ok(
    world.sent.some((r) => r.url === GOOGLE_TOKEN && r.body.includes("grant_type=refresh_token")),
    "the host made a refresh through its fetch",
  );
  await bridge.cancelSignIn("microsoft");
  assert.equal((await signIn).error?.name, "AbortError");
  await host.close();
});

test("Erase ends a sign-in that waits for its redirect, and nothing is left or rejected unhandled", async () => {
  nativeLoopback();
  const unhandled = [];
  const watch = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", watch);
  const world = accountsWorld();
  const secrets = memorySecrets();
  const { host, bridge, opened } = await waitingHost(world, { secrets });
  const signIn = settle(bridge.accounts.connect("google"));
  await until(() => opened.length === 1);
  await bridge.eraseAll();
  assert.equal((await signIn).error?.name, "AbortError");
  assert.deepEqual([...secrets.map.keys()], []);
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", watch);
  assert.deepEqual(unhandled, []);
  assert.ok(host);
});

test("Erase after the redirect arrived, with the exchange in flight: the keychain is empty afterwards and nothing is rejected unhandled", async () => {
  const native = nativeLoopback();
  const unhandled = [];
  const watch = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", watch);
  const world = accountsWorld({ hold: true });
  const secrets = memorySecrets();
  const { bridge, opened } = await waitingHost(world, { secrets });
  const signIn = settle(bridge.accounts.connect("google"));
  await until(() => opened.length === 1);
  native.redirect(`state=${stateOf(opened[0])}&code=abc`);
  await until(() => world.sent.some((r) => r.body.includes("authorization_code")));
  const erased = bridge.eraseAll();
  world.release();
  await erased;
  await signIn;
  assert.deepEqual(
    [...secrets.map.keys()],
    [],
    "a token was saved after Erase, or Erase left one behind",
  );
  await new Promise((r) => setTimeout(r, 30));
  process.off("unhandledRejection", watch);
  assert.deepEqual(unhandled, []);
});

// ---- The clients a build carries ----

const fakeNative = { call: async () => ({}), on: () => {} };

test("a build's clients set Google and Outlook up; without them each says it is not set up in this build", async () => {
  const withClients = deviceParts(fakeNative, {
    clients: { google: { clientId: "g", clientSecret: SECRET }, microsoft: { clientId: "m" } },
  });
  assert.deepEqual(withClients.googleClient(), { clientId: "g", clientSecret: SECRET });
  assert.deepEqual(withClients.microsoftClient(), { clientId: "m" });
  const without = deviceParts(fakeNative, {});
  assert.deepEqual(without.googleClient(), {
    missing: "Google sign-in is not set up in this build.",
  });
  assert.deepEqual(without.microsoftClient(), {
    missing: "Outlook sign-in is not set up in this build.",
  });
  const half = deviceParts(fakeNative, { clients: { microsoft: { clientId: "m" } } });
  assert.match(half.googleClient().missing, /not set up/);
  assert.deepEqual(half.microsoftClient(), { clientId: "m" });
});

test("the accounts' overview says only what is missing, never a client", async () => {
  const { host, bridge } = await makeHost({
    googleClient: () => ({ clientId: "g", clientSecret: SECRET }),
    microsoftClient: () => ({ missing: "Outlook sign-in is not set up in this build." }),
  });
  const overview = await bridge.accounts.list();
  assert.deepEqual(overview.clients, {
    google: null,
    microsoft: "Outlook sign-in is not set up in this build.",
  });
  assert.doesNotMatch(JSON.stringify(overview), new RegExp(SECRET));
  await host.close();
});

test("a scripted launch never carries the build's own clients", () => {
  const real = deviceParts(fakeNative, {
    clients: {
      google: { clientId: "REAL-ID", clientSecret: SECRET },
      microsoft: { clientId: "REAL-M" },
    },
  });
  for (const flag of ["scripted", "scripted-empty"]) {
    const scripted = scriptedParts(real, flag);
    assert.doesNotMatch(
      JSON.stringify([scripted.googleClient(), scripted.microsoftClient()]),
      /REAL-ID|REAL-M|SECRET-SENTINEL/,
    );
  }
});

test("a refused or failed exchange puts the secret in no error, bridge result or log", async () => {
  const native = nativeLoopback();
  const logged = [];
  const log = console.log;
  const world = {
    ...accountsWorld(),
    fetch: async (url, init = {}) => {
      if (String(url) === GOOGLE_TOKEN && String(init.body).includes("authorization_code"))
        return json({ error: "invalid_client", error_description: "Unauthorized" }, 401);
      return json({}, 404);
    },
  };
  const { host, bridge, opened } = await waitingHost(world);
  console.log = (...args) => logged.push(args.join(" "));
  try {
    const signIn = settle(bridge.accounts.connect("google"));
    await until(() => opened.length === 1);
    native.redirect(`state=${stateOf(opened[0])}&code=abc`);
    const done = await signIn;
    assert.ok(done.error, "the sign-in was refused");
    assert.doesNotMatch(
      JSON.stringify([done.error.message, done.error.stack, await bridge.accounts.list(), logged]),
      new RegExp(SECRET),
    );
  } finally {
    console.log = log;
  }
  await host.close();
});

// ---- What a model on the phone is offered, and web search end to end ----

test("the tools a model on the phone is offered are exactly these (a change is a decision)", async () => {
  const provider = scripted(async () => "ok");
  const { host, bridge } = await makeHost({ extraProviders: [provider.entry] });
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "hello", route.id);
  await host.engine.whenIdle();
  assert.deepEqual(
    provider.seen[0].tools.definitions.map((d) => d.name),
    [
      "web_search",
      "web_fetch",
      "agent_start",
      "agent_message",
      "ask_user",
      "notify_user",
      "memory_write",
      "email_search",
      "email_read",
      "calendar_read",
      "todo_read",
      "calendar_create",
      "calendar_change",
      "calendar_delete",
      "calendar_answer",
      "todo_create",
      "todo_change",
      "todo_delete",
      "email_draft",
      "email_mark",
      "email_move",
      "email_trash",
    ],
  );
  await host.close();
});

test("web_search and web_fetch run with the key typed on the phone, over the phone's fetch, and the key goes only to Tavily", async () => {
  const KEY = "tvly-test-key-0123456789";
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers, body: String(init.body ?? "") });
    if (String(url) === "https://api.tavily.com/search")
      return json({
        results: [
          {
            title: "Ferry timetable",
            url: "https://example.com/ferry",
            content: "Every 20 minutes.",
          },
        ],
      });
    if (String(url) === "https://api.tavily.com/extract")
      return json({
        results: [{ url: "https://example.com/ferry", raw_content: "Ferries leave at ten." }],
        failed_results: [],
      });
    return json({}, 404);
  };
  const results = [];
  const provider = scripted(async (request, n) => {
    if (n > 0) return "done";
    results.push(
      await request.tools.call({
        id: "s1",
        name: "web_search",
        arguments: { query: "ferry times" },
      }),
      await request.tools.call({
        id: "f1",
        name: "web_fetch",
        arguments: { url: "https://example.com/ferry" },
      }),
    );
    return "Looked.";
  });
  const { host, bridge } = await makeHost({ fetch, extraProviders: [provider.entry] });
  await bridge.saveToolSecret("tavily", KEY);
  const chat = await bridge.createChat();
  await bridge.send(chat.id, "when is the ferry", route.id);
  await host.engine.whenIdle();
  assert.equal(results[0].isError, false, results[0].content);
  assert.match(results[0].content, /Ferry timetable/);
  assert.equal(results[1].isError, false, results[1].content);
  assert.match(results[1].content, /Ferries leave at ten/);
  assert.deepEqual(
    requests.map((r) => r.url),
    ["https://api.tavily.com/search", "https://api.tavily.com/extract"],
  );
  for (const request of requests)
    assert.ok(
      JSON.stringify(request).includes(KEY) || request.body.includes(KEY),
      "the key was sent",
    );
  // The key is in no result the model sees and no chat text.
  assert.doesNotMatch(JSON.stringify([results, await bridge.getChat(chat.id)]), new RegExp(KEY));
  await host.close();
});
