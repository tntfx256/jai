// The host's providers, keys, accounts and tool plugins on the phone's aliases: what is kept in the keychain and when, what the screens are
// told (never a secret), and every refusal the Mac's handlers make (docs/mobile-step-3-plan.md, P3b, tests 5, 6, 11, 12, 13).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsp from "../../src/node/fs-promises.ts";
import { makeHost, memorySecrets, route, seedGoogle } from "./helpers.mjs";

const ok = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const openRouter = () => async (url) => {
  const address = String(url);
  if (address.endsWith("/key")) return ok({ data: { label: "k" } });
  if (address.includes("/models")) return ok({ data: [] });
  return new Response("{}", { status: 404 });
};
const KEY = "sk-or-v1-0123456789abcdef-secret";

test("a router key is checked through fetch, kept in the keychain under router:, and removed again; the screens never see it", async () => {
  const told = [];
  const { host, bridge, secrets } = await makeHost({ fetch: openRouter() });
  host.onChange((change) => told.push(JSON.stringify(change)));
  await bridge.saveProviderKey("openrouter", `  ${KEY}  `);
  assert.equal(secrets.map.get("router:openrouter"), KEY);
  const statuses = await bridge.providerStatus();
  assert.ok(statuses.some((s) => s.id === "openrouter"));
  assert.ok(![JSON.stringify(statuses), ...told].some((text) => text.includes(KEY)));
  await bridge.removeProviderKey("openrouter");
  assert.equal(secrets.map.has("router:openrouter"), false);
  await host.close();
});

test("a key that the router refuses is not kept", async () => {
  const { host, bridge, secrets } = await makeHost({
    fetch: async () => new Response("{}", { status: 401 }),
  });
  await assert.rejects(bridge.saveProviderKey("openrouter", KEY));
  assert.equal(secrets.map.has("router:openrouter"), false);
  assert.ok(![...secrets.map.values()].some((v) => v.includes(KEY)));
  await host.close();
});

test("Tavily's key: the plugins view shows it as set or missing and never as its value, and only declared secrets are kept", async () => {
  const { host, bridge, secrets } = await makeHost();
  const state = async () =>
    (await bridge.toolPlugins())
      .flatMap((family) => family.choices)
      .flatMap((choice) => choice.settings)
      .find((setting) => setting.id === "tavily")?.state;
  assert.equal(await state(), "missing");
  await bridge.saveToolSecret("tavily", " tvly-secret-value ");
  assert.equal(secrets.map.get("tool:tavily"), "tvly-secret-value");
  assert.equal(await state(), "set");
  assert.ok(!JSON.stringify(await bridge.toolPlugins()).includes("tvly-secret-value"));
  await bridge.chooseToolPlugin("web", "tavily@1").catch(() => {});
  await assert.rejects(bridge.saveToolSecret("not-declared", "x"), /Unknown key/);
  await bridge.removeToolSecret("tavily");
  assert.equal(await state(), "missing");
  await host.close();
});

const store = (extra = {}) =>
  JSON.stringify({
    accounts: [
      {
        id: "client",
        subject: "sub-1",
        label: "Nick",
        email: "nick@example.test",
        revision: 1,
        accessToken: "access-secret",
        refreshToken: "refresh-secret",
        scopes: ["openid"],
        expiresAt: Date.now() + 3_600_000,
        ...extra,
      },
    ],
    revision: 1,
    preferred: null,
    active: null,
  });
const FILE = "/accounts/openai-oauth.json";

test("ChatGPT's account file is in the keychain when the account code's temp-and-rename returns, and is back after a restart", async () => {
  const secrets = memorySecrets();
  const first = await makeHost({ secrets });
  await fsp.mkdir("/accounts", { recursive: true });
  await fsp.writeFile(`${FILE}.tmp-1`, store(), { flag: "wx" });
  // The temp file is no account file: nothing is kept for it.
  assert.deepEqual(
    secrets.log.filter(([, name]) => name.startsWith("file:")),
    [],
  );
  await fsp.rename(`${FILE}.tmp-1`, FILE);
  assert.ok(secrets.map.get(`file:${FILE}`).includes("refresh-secret"));
  assert.equal((await first.bridge.chatgptAccounts()).length, 1);
  await first.host.close();

  // A new Worker starts with nothing in memory: the file comes back from the keychain.
  await fsp.rm("/accounts", { recursive: true, force: true }).catch(() => {});
  const second = await makeHost({ secrets });
  const accounts = await second.bridge.chatgptAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].name, "Nick");
  await second.host.close();
});

test("a keychain that fails to keep the account file fails the write, and the old file stays", async () => {
  const secrets = memorySecrets();
  secrets.map.set(`file:${FILE}`, store({ label: "Before" }));
  const { host, bridge } = await makeHost({ secrets });
  secrets.set = async () => {
    throw new Error("keychain locked");
  };
  await fsp.writeFile(`${FILE}.tmp-2`, store({ label: "After" }));
  await assert.rejects(fsp.rename(`${FILE}.tmp-2`, FILE), /keychain locked/);
  assert.equal((await bridge.chatgptAccounts())[0].name, "Before");
  secrets.delete = async () => {
    throw new Error("keychain locked");
  };
  await assert.rejects(fsp.rm(FILE), /keychain locked/);
  assert.equal((await bridge.chatgptAccounts()).length, 1);
  await host.close();
});

test("the accounts' index: a token is never left out of it, and erasing reaches every secret", async () => {
  const secrets = memorySecrets();
  seedGoogle(secrets, "a@x.test");
  seedGoogle(secrets, "b@x.test");
  secrets.map.set(`file:${FILE}`, store());
  const { host } = await makeHost({ secrets, fetch: openRouter() });
  await host.bridge.saveProviderKey("openrouter", KEY);
  await host.bridge.saveToolSecret("tavily", "tvly-1");
  assert.ok(secrets.map.size >= 6);
  assert.equal((await host.bridge.chatgptAccounts()).length, 1);
  await host.eraseSecrets();
  assert.deepEqual([...secrets.map.keys()], []);
  // Signed out here too, not only in the keychain, and what was left in memory is not written back.
  assert.deepEqual(await host.bridge.chatgptAccounts(), []);
  assert.deepEqual(await host.bridge.accounts.list().then((o) => o.accounts), []);
  await host.close();
});

test("a keychain that cannot be read does not make the account index empty: nothing is written over it", async () => {
  const secrets = memorySecrets();
  const { createAccountTokenStore } = await import("../../src/host/secrets.ts");
  const accountStore = createAccountTokenStore(secrets);
  await accountStore.setKey("google:a@x.test", "ta");
  const realGet = secrets.get;
  secrets.get = async (name) => {
    if (name === "account-index") throw new Error("keychain locked");
    return realGet(name);
  };
  await assert.rejects(accountStore.setKey("google:b@x.test", "tb"), /keychain locked/);
  await assert.rejects(accountStore.list(), /keychain locked/);
  secrets.get = realGet;
  assert.deepEqual(await accountStore.list(), ["google:a@x.test"]);
  // An index that is not a list is not replaced either.
  secrets.map.set("account-index", "{oops");
  await assert.rejects(accountStore.setKey("google:b@x.test", "tb"), /could not read the list/);
  assert.equal(secrets.map.get("account-index"), "{oops");
  assert.equal(secrets.map.has("account:google:b@x.test"), false);
});

test("no token, key or secret is in what the screens read, or in the words of an error", async () => {
  const secrets = memorySecrets();
  const { encode } = await import("@jai/accounts/account-session");
  secrets.map.set(`file:${FILE}`, store());
  seedGoogle(secrets);
  const SECRETS = ["access-secret", "refresh-secret", "refresh-secret", KEY, "tvly-hidden"];
  const failing = async (url) =>
    String(url).includes("openrouter")
      ? new Response(`bad key ${KEY}`, { status: 401 })
      : new Response("{}", { status: 404 });
  const { host, bridge } = await makeHost({ secrets, fetch: failing });
  const told = [];
  host.onChange((change) => told.push(JSON.stringify(change)));
  await bridge.saveToolSecret("tavily", "tvly-hidden");
  const seen = [];
  const note = (value) => seen.push(JSON.stringify(value));
  note(await bridge.chatgptAccounts());
  note(await bridge.accounts.list());
  note(await bridge.providerStatus());
  note(await bridge.toolPlugins());
  note(await bridge.getSettings());
  note(await bridge.routes());
  await bridge.saveProviderKey("openrouter", KEY).catch((error) => note(error.message));
  await bridge.planner
    .card("calendar_read", { from: "2026-12-11", to: "2026-12-12" })
    .then(note, (e) => note(e.message));
  for (const text of [...seen, ...told])
    for (const secret of SECRETS)
      assert.ok(!text.includes(secret), `${secret} is in ${text.slice(0, 120)}`);
  assert.ok(encode);
  await host.close();
});

test("a key the stores take is printable text of one to 1024 characters, as on the Mac", async () => {
  const { host, bridge } = await makeHost();
  for (const bad of ["", "a b", "a\nb", "x".repeat(1025), 5, null])
    await assert.rejects(
      bridge.saveToolSecret("tavily", bad),
      /valid API key/,
      JSON.stringify(bad),
    );
  await host.close();
});

test("the index is written before a token and a token is deleted before the index leaves, so a failing second write never orphans one", async () => {
  const secrets = memorySecrets();
  const { createAccountTokenStore } = await import("../../src/host/secrets.ts");
  const accountStore = createAccountTokenStore(secrets);
  const id = "google:c@x.test";
  const realSet = secrets.set;
  // Adding: the token's write fails, after the index was written.
  secrets.set = async (name, value) => {
    if (name === `account:${id}`) throw new Error("no room");
    return realSet(name, value);
  };
  await assert.rejects(accountStore.setKey(id, "t"), /no room/);
  assert.deepEqual(await accountStore.list(), [id]);
  secrets.set = realSet;
  await accountStore.setKey(id, "t");
  // Removing: the index's write fails, after the token went.
  secrets.set = async (name, value) => {
    if (name === "account-index") throw new Error("no room");
    return realSet(name, value);
  };
  await assert.rejects(accountStore.removeKey(id), /no room/);
  assert.equal(secrets.map.has(`account:${id}`), false);
  assert.deepEqual(await accountStore.list(), [id]);
  secrets.set = realSet;
  const { eraseAccountTokens } = await import("../../src/host/secrets.ts");
  await eraseAccountTokens(secrets);
  assert.deepEqual([...secrets.map.keys()], []);
});

test("the sign-in sheet is closed when a sign-in ends, even when it fails", async () => {
  const { host, bridge, closed } = await makeHost();
  await assert.rejects(bridge.signInProvider("codex"));
  assert.equal(closed.length, 1);
  await assert.rejects(bridge.accounts.connect("google"));
  assert.equal(closed.length, 2);
  await host.close();
});

test("every refusal the Mac's handlers make is made here", async () => {
  const { host, bridge } = await makeHost({ fetch: openRouter() });
  const chat = await bridge.createChat();
  const refused = [
    [
      "setSetting of the default accounts",
      () => bridge.setSetting("accountDefaults", {}),
      /Unknown setting/,
    ],
    ["sign in to Claude", () => bridge.signInProvider("claude"), /Unknown subscription provider/],
    [
      "sign in to Google's plan",
      () => bridge.signInProvider("antigravity"),
      /Unknown subscription provider/,
    ],
    ["sign in with a bad account", () => bridge.signInProvider("codex", 5), /Invalid account/],
    [
      "sign out of nothing",
      () => bridge.signOutProviderAccount("codex", ""),
      /Choose a provider account/,
    ],
    [
      "sign out of Claude",
      () => bridge.signOutProviderAccount("claude", "x"),
      /Choose a provider account/,
    ],
    ["use no account", () => bridge.useChatGPTAccount(""), /Choose an OpenAI account/],
    [
      "a key for an unknown router",
      () => bridge.saveProviderKey("nope", "k"),
      /Unknown API key provider/,
    ],
    ["a key with a space", () => bridge.saveProviderKey("openrouter", "a b"), /valid API key/],
    [
      "a key that is too long",
      () => bridge.saveProviderKey("openrouter", "x".repeat(1025)),
      /valid API key/,
    ],
    ["a key that is not text", () => bridge.saveProviderKey("openrouter", 5), /valid API key/],
    [
      "removing an unknown router's key",
      () => bridge.removeProviderKey("nope"),
      /Unknown API key provider/,
    ],
    ["an empty chat id", () => bridge.getChat(""), /Invalid chatId/],
    ["a chat id with a line break", () => bridge.getChat("a\nb"), /Invalid chatId/],
    ["a message that is not text", () => bridge.send(chat.id, 5, route.id), /Invalid message text/],
    [
      "a route with a line break",
      () => bridge.send(chat.id, "x", "a\nb"),
      /Invalid preferred route/,
    ],
    ["a queue call with a bad event id", () => bridge.removeQueued(chat.id, ""), /Invalid eventId/],
    ["an edit that is not text", () => bridge.editQueued(chat.id, "e1", 5), /Invalid message text/],
    [
      "an answer that is not a whole number",
      () => bridge.answerDecision("d", 1.5),
      /Invalid answer/,
    ],
    [
      "a preview in no mode",
      () => bridge.previewAttachment(chat.id, "a", "huge"),
      /Invalid attachment preview mode/,
    ],
    [
      "an empty attachment",
      () => bridge.addAttachmentBytes(chat.id, { filename: "a.png", bytes: new Uint8Array() }),
      /empty/,
    ],
    [
      "an attachment of text",
      () => bridge.addAttachmentBytes(chat.id, { filename: "a.png", bytes: "abc" }),
      /Uint8Array or ArrayBuffer/,
    ],
    [
      "an attachment with no name",
      () => bridge.addAttachmentBytes(chat.id, { filename: " ", bytes: new Uint8Array(1) }),
      /filename/,
    ],
    ["an unknown account", () => bridge.accounts.disconnect("nope"), /Unknown account/],
    ["an unknown provider", () => bridge.accounts.connect("yahoo"), /Unknown provider/],
    ["a default that is not an account", () => bridge.accounts.setDefault("x"), /Unknown account/],
    ["an undo with no ids", () => bridge.planner.undo(1, 2), /Invalid undo/],
    [
      "a Planner card for a write tool",
      () => bridge.planner.card("calendar_create", {}),
      /Unknown card/,
    ],
  ];
  for (const [what, call, message] of refused)
    await assert.rejects(Promise.resolve().then(call), message, what);
  await host.close();
});
