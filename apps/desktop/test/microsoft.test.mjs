import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MICROSOFT_SCOPES,
  createMicrosoftAccounts,
  microsoftBlocks,
  microsoftId,
} from "@jai/accounts/microsoft";
import { microsoftClient } from "../src/oauth-clients.ts";
import { createAccountTokenStore } from "../src/router-key-store.ts";
import {
  browser,
  decodeValue,
  fakeFetch,
  idToken,
  memoryStore,
  reply,
  savedValue,
} from "./fixtures/accounts.mjs";

// Microsoft accounts (microsoft.ts): the public-client sign-in over a fake token endpoint and a fake browser, a refresh token replaced on
// every use, several accounts, and a refusal by an organization. No network, no real account.

const client = () => ({ clientId: "app-id" });
const TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const ID = microsoftId("OID-1", "TID-1");
const ALL =
  "openid profile email offline_access User.Read Calendars.ReadWrite Tasks.ReadWrite Mail.ReadWrite";
const claims = (extra = {}) =>
  idToken({ oid: "oid-1", tid: "tid-1", preferred_username: "Nick@Outlook.test", ...extra });
const tokenReply = ({
  scope = ALL,
  refresh = "refresh-new",
  access = "access-new",
  id = claims(),
} = {}) =>
  reply(200, {
    access_token: access,
    refresh_token: refresh,
    expires_in: 3600,
    scope,
    id_token: id,
  });
const full = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "user.read",
  "calendars.readwrite",
  "tasks.readwrite",
  "mail.readwrite",
];

test("the sign-in asks for exactly the permissions the plan lists, and an account is named by its object id and tenant", () => {
  assert.deepEqual([...MICROSOFT_SCOPES], ALL.split(" "));
  assert.equal(ID, "microsoft:oid-1.tid-1");
  // Notes were dropped: nothing asks for them, and a grant that still has them says nothing of them.
  assert.ok(!MICROSOFT_SCOPES.some((scope) => /notes/i.test(scope)));
  assert.deepEqual(microsoftBlocks(["calendars.readwrite", "shortnotes.readwrite"]), {
    calendar: true,
    tasks: false,
    mail: false,
  });
});

test("the client id comes from the environment, then the file, else a sentence", async (t) => {
  assert.deepEqual(microsoftClient({ JAI_MICROSOFT_CLIENT_ID: " id " }), { clientId: "id" });
  const dir = await mkdtemp(join(tmpdir(), "jai-ms-client-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "microsoft-oauth.json");
  await writeFile(file, JSON.stringify({ clientId: "file-id" }), { mode: 0o600 });
  assert.deepEqual(microsoftClient({}, file), { clientId: "file-id" });
  assert.match(microsoftClient({}, join(dir, "absent.json")).missing, /JAI_MICROSOFT_CLIENT_ID/);
  await writeFile(file, "{not json");
  assert.ok("missing" in microsoftClient({}, file));
});

test("sign-in: PKCE and no secret on a localhost redirect, the grant read from the token response", async () => {
  const store = memoryStore();
  let authorize;
  const { fetch, calls } = fakeFetch([
    [
      `POST ${TOKEN}`,
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("client_id"), "app-id");
        assert.equal(body.has("client_secret"), false);
        assert.equal(body.get("redirect_uri"), authorize.searchParams.get("redirect_uri"));
        assert.equal(
          authorize.searchParams.get("code_challenge"),
          createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
        );
        return tokenReply({
          scope:
            "openid profile email https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/User.Read",
        });
      },
    ],
  ]);
  const microsoft = createMicrosoftAccounts({
    client,
    store,
    fetch,
    openExternal: browser({
      check(url) {
        authorize = url;
        assert.equal(
          url.origin + url.pathname,
          "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        );
        assert.equal(url.searchParams.get("scope"), ALL);
        assert.equal(url.searchParams.get("response_type"), "code");
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.match(url.searchParams.get("redirect_uri"), /^http:\/\/localhost:\d+$/);
      },
    }),
  });
  const result = await microsoft.signIn();
  assert.deepEqual(result, {
    id: ID,
    address: "nick@outlook.test",
    kept: false,
    missing: ["To Do"],
    lacked: [],
  });
  assert.deepEqual(decodeValue(store.values.get(ID)), {
    refreshToken: "refresh-new",
    email: "nick@outlook.test",
    scope: ["openid", "profile", "email", "calendars.readwrite", "mail.readwrite", "user.read"],
  });
  assert.equal(calls.length, 1);
  assert.equal(await microsoft.accessToken(ID), "access-new");
  assert.equal(calls.length, 1);
});

test("an id token with no address asks Graph who signed in, through the request list", async () => {
  const { fetch, calls } = fakeFetch([
    [`POST ${TOKEN}`, () => tokenReply({ id: idToken({ oid: "o", tid: "t" }) })],
    [
      "GET https://graph.microsoft.com/v1.0/me",
      () => reply(200, { mail: null, userPrincipalName: "Upn@Work.test" }),
    ],
  ]);
  const microsoft = createMicrosoftAccounts({
    client,
    store: memoryStore(),
    fetch,
    openExternal: browser(),
  });
  assert.equal((await microsoft.signIn()).address, "upn@work.test");
  assert.equal(calls[1].init.headers.authorization, "Bearer access-new");
});

test("each refresh saves the replacement token before it hands out the access token, and the next refresh uses it", async () => {
  const store = memoryStore({
    [ID]: savedValue({ refreshToken: "r1", email: "n@o.test", scope: full }),
  });
  let issued = 0;
  const seen = [];
  const { fetch } = fakeFetch([
    [
      `POST ${TOKEN}`,
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.has("client_secret"), false);
        assert.equal(body.has("scope"), false);
        seen.push(body.get("refresh_token"));
        issued++;
        return reply(200, {
          access_token: `a${issued}`,
          refresh_token: `r${issued + 1}`,
          expires_in: 3600,
        });
      },
    ],
  ]);
  let clock = 0;
  const microsoft = createMicrosoftAccounts({ client, store, fetch, now: () => clock });
  // Two callers at once share one refresh.
  const [x, y] = await Promise.all([microsoft.accessToken(ID), microsoft.accessToken(ID)]);
  assert.deepEqual([x, y, issued], ["a1", "a1", 1]);
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "r2");
  assert.deepEqual(decodeValue(store.values.get(ID)).scope, full);
  clock += 4_000_000;
  assert.equal(await microsoft.accessToken(ID), "a2");
  assert.deepEqual(seen, ["r1", "r2"]);
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "r3");
});

test("a refresh that can't save the replacement fails, and the old token is still the saved one", async () => {
  const store = memoryStore({
    [ID]: savedValue({ refreshToken: "r1", email: "n@o.test", scope: full }),
  });
  store.failSetFor = ID;
  const { fetch } = fakeFetch([
    [
      `POST ${TOKEN}`,
      () => reply(200, { access_token: "a1", refresh_token: "r2", expires_in: 3600 }),
    ],
  ]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch });
  await assert.rejects(microsoft.accessToken(ID), /Unable to save/);
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "r1");
});

test("a refresh that gives no new token keeps the saved one", async () => {
  const store = memoryStore({
    [ID]: savedValue({ refreshToken: "r1", email: "n@o.test", scope: full }),
  });
  const { fetch } = fakeFetch([
    [`POST ${TOKEN}`, () => reply(200, { access_token: "a1", expires_in: 3600 })],
  ]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch });
  assert.equal(await microsoft.accessToken(ID), "a1");
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "r1");
});

test("a revoked token turns into signed out, for that account only, until it signs in again", async () => {
  const other = microsoftId("oid-2", "tid-1");
  const store = memoryStore({
    [ID]: savedValue({ refreshToken: "r1", email: "n@o.test", scope: full }),
    [other]: savedValue({ refreshToken: "r9", email: "m@o.test", scope: full }),
  });
  let first = true;
  const { fetch } = fakeFetch([
    [
      `POST ${TOKEN}`,
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        if (body.get("grant_type") === "authorization_code") return tokenReply();
        if (body.get("refresh_token") === "r9")
          return reply(200, { access_token: "ok", expires_in: 3600 });
        const code = first ? "invalid_grant" : "interaction_required";
        first = false;
        return reply(400, { error: code });
      },
    ],
  ]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch, openExternal: browser() });
  await assert.rejects(microsoft.accessToken(ID), /Microsoft needs you to connect again/);
  assert.deepEqual(
    (await microsoft.list()).map((a) => [a.id, a.state]).sort(),
    [
      [ID, "reconnect"],
      [other, "connected"],
    ].sort(),
  );
  await assert.rejects(microsoft.accessToken(ID), /connect again/);
  assert.equal(await microsoft.accessToken(other), "ok");
  // Signing in as the same account again makes it usable.
  await microsoft.signIn();
  assert.equal((await microsoft.list()).find((a) => a.id === ID).state, "connected");
  assert.equal(await microsoft.accessToken(ID), "access-new");
});

test("the same account signed in twice stays one row; a second account is added beside it; removing one leaves the other", async () => {
  const store = memoryStore({
    [ID]: savedValue({ refreshToken: "old", email: "n@o.test", scope: full }),
  });
  const { fetch, calls } = fakeFetch([[`POST ${TOKEN}`, () => tokenReply()]]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch, openExternal: browser() });
  assert.equal((await microsoft.signIn()).kept, false);
  assert.equal((await microsoft.list()).length, 1);
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "refresh-new");
  const { fetch: fetch2 } = fakeFetch([
    [
      `POST ${TOKEN}`,
      () => tokenReply({ id: claims({ oid: "oid-2", preferred_username: "second@work.test" }) }),
    ],
  ]);
  const both = createMicrosoftAccounts({ client, store, fetch: fetch2, openExternal: browser() });
  await both.signIn();
  assert.deepEqual((await both.list()).map((a) => a.address).sort(), [
    "nick@outlook.test",
    "second@work.test",
  ]);
  await both.disconnect(microsoftId("oid-2", "tid-1"));
  assert.deepEqual(
    (await both.list()).map((a) => a.address),
    ["nick@outlook.test"],
  );
  // There is no revoke call to make: nothing but the token endpoint is asked.
  assert.deepEqual([...new Set(calls.map((c) => c.url))], [TOKEN]);
});

test("a narrower sign-in never replaces a wider token that works", async () => {
  const wide = savedValue({ refreshToken: "wide", email: "n@o.test", scope: full });
  const store = memoryStore({ [ID]: wide });
  const { fetch } = fakeFetch([
    [
      `POST ${TOKEN}`,
      (_url, init) =>
        new URLSearchParams(init.body).get("grant_type") === "refresh_token"
          ? reply(200, { access_token: "works", expires_in: 3600 })
          : tokenReply({ scope: ALL.replace(" Mail.ReadWrite", ""), refresh: "narrow" }),
    ],
  ]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch, openExternal: browser() });
  const result = await microsoft.signIn();
  assert.deepEqual([result.kept, result.missing, result.lacked], [true, [], ["Mail"]]);
  assert.equal(store.values.get(ID), wide);
});

test("a token saved with the notes permissions, dropped since, is replaced by a grant without them", async () => {
  const store = memoryStore({
    [ID]: savedValue({
      refreshToken: "with-notes",
      email: "n@o.test",
      scope: [...full, "notes.readwrite", "shortnotes.readwrite"],
    }),
  });
  const { fetch } = fakeFetch([[`POST ${TOKEN}`, () => tokenReply()]]);
  const microsoft = createMicrosoftAccounts({ client, store, fetch, openExternal: browser() });
  const result = await microsoft.signIn();
  assert.deepEqual([result.kept, result.missing, result.lacked], [false, [], []]);
  assert.equal(decodeValue(store.values.get(ID)).refreshToken, "refresh-new");
});

test("an organization that wants an admin's approval is told so, and nothing is added", async () => {
  const run = async (answer) => {
    const store = memoryStore();
    const microsoft = createMicrosoftAccounts({
      client,
      store,
      fetch: fakeFetch([]).fetch,
      openExternal: browser({ answer }),
    });
    let message = "";
    await assert.rejects(microsoft.signIn(), (error) => ((message = error.message), true));
    assert.equal(store.values.size, 0);
    return message;
  };
  assert.match(
    await run({
      error: "access_denied",
      description: "AADSTS90094: The grant requires admin permission.",
    }),
    /organization didn’t let JAI in: an admin must approve it first/,
  );
  assert.match(
    await run({
      error: "access_denied",
      description: "AADSTS65004: The user declined to consent.",
    }),
    /Microsoft didn’t give JAI access/,
  );
  assert.match(await run({ error: "server_error" }), /didn’t finish the sign-in/);
  assert.match(await run({ state: "forged" }), /didn't match/);
});

test("a sign-in without a refresh token or an account id fails, and says no token", async () => {
  const run = async (body) => {
    const store = memoryStore();
    const microsoft = createMicrosoftAccounts({
      client,
      store,
      fetch: fakeFetch([[`POST ${TOKEN}`, () => reply(200, body)]]).fetch,
      openExternal: browser(),
    });
    await assert.rejects(microsoft.signIn(), (error) => !/access-|refresh-/.test(error.message));
    assert.equal(store.values.size, 0);
  };
  await run({ access_token: "access-1", id_token: claims(), scope: ALL });
  await run({
    access_token: "access-1",
    refresh_token: "refresh-1",
    id_token: idToken({}),
    scope: ALL,
  });
  await run({});
  const none = createMicrosoftAccounts({
    client: () => ({ missing: "Set it." }),
    store: memoryStore(),
  });
  await assert.rejects(none.signIn(), /Set it\./);
  assert.deepEqual(none.clientStatus(), { missing: "Set it." });
});

test("a 4 KB refresh token, and its replacement, survive the real account store", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jai-ms-4kb-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
    decryptStringAsync: async (buffer) => ({
      result: buffer.toString().replace(/^protected:/, ""),
      shouldReEncrypt: false,
    }),
  };
  const first = "a".repeat(4096),
    second = "b".repeat(4096);
  const sent = [];
  const { fetch } = fakeFetch([
    [
      `POST ${TOKEN}`,
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        if (body.get("grant_type") === "authorization_code") return tokenReply({ refresh: first });
        sent.push(body.get("refresh_token"));
        return reply(200, { access_token: "a2", refresh_token: second, expires_in: 3600 });
      },
    ],
  ]);
  let clock = 0;
  const microsoft = createMicrosoftAccounts({
    client,
    store: createAccountTokenStore({ userDataPath: dir, safeStorage }),
    fetch,
    openExternal: browser(),
    now: () => clock,
  });
  await microsoft.signIn();
  clock += 10_000_000;
  await microsoft.accessToken(ID);
  clock += 10_000_000;
  await microsoft.accessToken(ID);
  assert.equal(sent[0], first);
  assert.equal(sent[1], second);
});
