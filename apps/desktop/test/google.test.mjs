import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOOGLE_SCOPES, createGoogleAccounts, googleBlocks, googleId } from "@jai/accounts/google";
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

// Google accounts (google.ts): several at once, each with its own token, refresh and cache; the sign-in over a fake token endpoint and a
// fake browser; what a grant leaves out; a narrower grant never replacing a wider one. No network, no real account.

const client = () => ({ clientId: "client-id", clientSecret: "client-secret" });
const AUTH = "https://www.googleapis.com/auth/";
const ALL = GOOGLE_SCOPES.join(" ");
const NO_MAIL = ALL.replace(`${AUTH}gmail.modify`, "");
const A = "nick@example.com";
const B = "second@example.com";
const full = ["calendar.readonly", "calendar.events", "tasks", "gmail.modify", "email", "openid"];
const tokenReply = (email, { scope = ALL, refresh = "refresh-new", access = "access-new" } = {}) =>
  reply(200, {
    access_token: access,
    refresh_token: refresh,
    expires_in: 3600,
    scope,
    id_token: idToken({ email }),
  });
const profileRoute = (historyId = "900") => [
  "GET https://gmail.googleapis.com/gmail/v1/users/me/profile",
  () => reply(200, { emailAddress: A, historyId }),
];

test("the sign-in asks for exactly the permissions the plan lists", () => {
  assert.deepEqual(
    [...GOOGLE_SCOPES],
    [
      "openid",
      "email",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/tasks",
      "https://www.googleapis.com/auth/gmail.modify",
    ],
  );
  assert.equal(googleId(" Nick@Example.COM "), "google:nick@example.com");
});

test("blocks follow what was granted: gmail.modify covers mail, and calendar needs both its permissions", () => {
  assert.deepEqual(googleBlocks(full), { calendar: true, tasks: true, mail: true });
  assert.deepEqual(googleBlocks(["gmail.readonly"]), {
    calendar: false,
    tasks: false,
    mail: true,
  });
  assert.equal(googleBlocks(["calendar.events"]).calendar, false);
  assert.equal(googleBlocks(["email", "openid"]).mail, false);
});

test("lists every account, each connected or asking to connect again; a record saved before permissions were kept is mail only", async () => {
  const store = memoryStore({
    "google:a@example.com": savedValue({ email: "a@example.com", scope: full }),
    "google:b@example.com": savedValue({ email: "b@example.com" }),
    "microsoft:x.y": savedValue({ email: "x@outlook.test" }),
  });
  const { fetch } = fakeFetch([
    ["POST https://oauth2.googleapis.com/token", () => reply(400, { error: "invalid_grant" })],
  ]);
  const google = createGoogleAccounts({ client, store, fetch });
  const list = await google.list();
  assert.deepEqual(
    list.map((a) => [a.address, a.state, a.blocks.mail, a.blocks.calendar, a.missing]),
    [
      ["a@example.com", "connected", true, true, []],
      ["b@example.com", "connected", true, false, ["Calendar", "Tasks"]],
    ],
  );
  await assert.rejects(google.get("b@example.com", "profile"), /Google needs you to connect again/);
  assert.equal((await google.list())[1].state, "reconnect");
  assert.equal((await google.list())[0].state, "connected");
  // Another account's refusal doesn't touch this one's state, and asking again doesn't call the token endpoint again.
  await assert.rejects(google.get("b@example.com", "profile"), /connect again/);
});

test("each account refreshes with its own token and keeps its own access token until a minute before it expires", async () => {
  let clock = 1_000_000;
  const refreshed = [];
  const { fetch, calls } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("client_secret"), "client-secret");
        refreshed.push(body.get("refresh_token"));
        return reply(200, {
          access_token: `access-for-${body.get("refresh_token")}`,
          expires_in: 3600,
        });
      },
    ],
    [
      "GET https://gmail.googleapis.com/gmail/v1/users/me/profile",
      (_url, init) => reply(200, { emailAddress: init.headers.authorization, historyId: "1" }),
    ],
  ]);
  const google = createGoogleAccounts({
    client,
    store: memoryStore({
      "google:a@example.com": savedValue({
        refreshToken: "ra",
        email: "a@example.com",
        scope: full,
      }),
      "google:b@example.com": savedValue({
        refreshToken: "rb",
        email: "b@example.com",
        scope: full,
      }),
    }),
    fetch,
    now: () => clock,
  });
  const [a, b, a2] = await Promise.all([
    google.profile("a@example.com"),
    google.profile("B@Example.com"),
    google.profile("a@example.com"),
  ]);
  assert.equal(a.email, "Bearer access-for-ra");
  assert.equal(b.email, "Bearer access-for-rb");
  assert.equal(a2.email, "Bearer access-for-ra");
  assert.deepEqual(refreshed.sort(), ["ra", "rb"]);
  clock += 3540_000 - 1;
  await google.profile("a@example.com");
  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 2);
  clock += 2;
  await google.profile("a@example.com");
  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 3);
});

test("a 401 from Gmail drops that account's access token and tries once more", async () => {
  let issued = 0;
  let profileCalls = 0;
  const { fetch } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      () => reply(200, { access_token: `access-${++issued}`, expires_in: 3600 }),
    ],
    [
      "GET https://gmail.googleapis.com/gmail/v1/users/me/profile",
      (_url, init) => {
        profileCalls++;
        return init.headers.authorization === "Bearer access-1"
          ? reply(401, {})
          : reply(200, { emailAddress: A, historyId: "42" });
      },
    ],
  ]);
  const google = createGoogleAccounts({
    client,
    store: memoryStore({ "google:nick@example.com": savedValue() }),
    fetch,
  });
  assert.deepEqual(await google.profile(A), { email: A, historyId: "42" });
  assert.equal(profileCalls, 2);
});

test("an account can only make the requests the provider list allows", async () => {
  const { fetch, calls } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      () => reply(200, { access_token: "a", expires_in: 3600 }),
    ],
  ]);
  const google = createGoogleAccounts({
    client,
    store: memoryStore({ "google:nick@example.com": savedValue() }),
    fetch,
  });
  for (const path of [
    "messages/abc/send",
    "drafts/send",
    "messages/abc/modify",
    "messages/../messages/send",
  ])
    await assert.rejects(google.get(A, path), /doesn't make this google request/, path);
  assert.equal(calls.filter((c) => c.url.includes("gmail.googleapis.com")).length, 0);
});

test("sign-in: PKCE on a loopback address, every permission asked, the account named by its id token and saved with its grant", async () => {
  const store = memoryStore();
  let authorize;
  const { fetch, calls } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("grant_type"), "authorization_code");
        assert.equal(body.get("code"), "the-code");
        assert.equal(body.get("redirect_uri"), authorize.searchParams.get("redirect_uri"));
        const verifier = body.get("code_verifier");
        assert.equal(
          authorize.searchParams.get("code_challenge"),
          createHash("sha256").update(verifier).digest("base64url"),
        );
        return tokenReply("Nick@Example.com");
      },
    ],
    profileRoute("900"),
  ]);
  const google = createGoogleAccounts({
    client,
    store,
    fetch,
    openExternal: browser({
      check(url) {
        authorize = url;
        assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
        assert.equal(url.searchParams.get("scope"), ALL);
        assert.equal(url.searchParams.get("access_type"), "offline");
        assert.equal(url.searchParams.get("prompt"), "consent");
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.equal(new URL(url.searchParams.get("redirect_uri")).hostname, "127.0.0.1");
      },
    }),
  });
  assert.deepEqual(await google.signIn(), {
    id: "google:nick@example.com",
    address: "nick@example.com",
    kept: false,
    missing: [],
    lacked: [],
    historyId: "900",
  });
  const stored = decodeValue(store.values.get("google:nick@example.com"));
  assert.deepEqual(stored, {
    refreshToken: "refresh-new",
    email: "nick@example.com",
    scope: ["openid", "email", "calendar.readonly", "calendar.events", "tasks", "gmail.modify"],
  });
  // The access token from the sign-in is used at once, with no refresh.
  assert.deepEqual(await google.profile("nick@example.com"), { email: A, historyId: "900" });
  assert.equal(calls.filter((c) => c.url.endsWith("/token")).length, 1);
});

test("a grant with Mail unticked is kept, named, and asks Gmail nothing", async () => {
  const store = memoryStore();
  const { fetch, calls } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      () =>
        tokenReply(B, {
          scope: `openid https://www.googleapis.com/auth/userinfo.email ${NO_MAIL.split(" ")
            .filter((s) => s.startsWith("https://www.googleapis.com/auth/"))
            .join(" ")}`,
        }),
    ],
    profileRoute(),
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  const result = await google.signIn();
  assert.deepEqual(result, {
    id: googleId(B),
    address: B,
    kept: false,
    missing: ["Mail"],
    lacked: [],
  });
  assert.equal(
    calls.some((c) => c.url.includes("gmail.googleapis.com")),
    false,
  );
  const [row] = await google.list();
  assert.deepEqual(row.missing, ["Mail"]);
  assert.equal(row.blocks.calendar, true);
});

test("the same address signed in twice is one account with the newer token", async () => {
  const store = memoryStore({
    "google:nick@example.com": savedValue({ refreshToken: "old", email: A, scope: full }),
  });
  const { fetch } = fakeFetch([
    ["POST https://oauth2.googleapis.com/token", () => tokenReply("NICK@example.com")],
    profileRoute(),
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  const result = await google.signIn();
  assert.equal(result.kept, false);
  assert.deepEqual([...store.values.keys()], ["google:nick@example.com"]);
  assert.equal(
    decodeValue(store.values.get("google:nick@example.com")).refreshToken,
    "refresh-new",
  );
  assert.equal((await google.list()).length, 1);
});

test("a second account is added beside the first without touching it", async () => {
  const first = savedValue({ refreshToken: "ra", email: A, scope: full });
  const store = memoryStore({ "google:nick@example.com": first });
  const { fetch } = fakeFetch([
    ["POST https://oauth2.googleapis.com/token", () => tokenReply(B)],
    profileRoute(),
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  await google.signIn();
  assert.equal(store.values.get("google:nick@example.com"), first);
  assert.deepEqual(
    (await google.list()).map((a) => a.address),
    [B, A].sort(),
  );
  // Removing one leaves the other.
  await google.disconnect(B);
  assert.deepEqual(
    (await google.list()).map((a) => a.address),
    [A],
  );
});

test("a widening sign-in replaces the old Gmail token, which only had gmail.readonly", async () => {
  const store = memoryStore({ "google:nick@example.com": savedValue() });
  const { fetch } = fakeFetch([
    ["POST https://oauth2.googleapis.com/token", () => tokenReply(A)],
    profileRoute(),
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  const before = (await google.list())[0];
  assert.deepEqual([before.blocks.mail, before.blocks.calendar], [true, false]);
  assert.equal((await google.signIn()).kept, false);
  const after = (await google.list())[0];
  assert.deepEqual(
    [after.blocks.mail, after.blocks.calendar, after.blocks.tasks],
    [true, true, true],
  );
});

test("a narrower sign-in never replaces a wider token that still works, and says what it lacked", async () => {
  const wide = savedValue({ refreshToken: "wide", email: A, scope: full });
  const store = memoryStore({ "google:nick@example.com": wide });
  const { fetch, calls } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) =>
        new URLSearchParams(init.body).get("grant_type") === "refresh_token"
          ? reply(200, { access_token: "still-works", expires_in: 3600 })
          : tokenReply(A, { scope: NO_MAIL, refresh: "narrow" }),
    ],
    profileRoute(),
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  const result = await google.signIn();
  assert.deepEqual(result, {
    id: googleId(A),
    address: A,
    kept: true,
    missing: [],
    lacked: ["Mail"],
  });
  assert.equal(store.values.get("google:nick@example.com"), wide);
  assert.equal(JSON.stringify([...store.values.values()]).includes("narrow"), false);
  // No cursor start for a sign-in that changed nothing.
  assert.equal(result.historyId, undefined);
  assert.equal(
    calls.some((c) => c.url.includes("gmail.googleapis.com")),
    false,
  );
  // A grant with Calendar but without Tasks, against one with Mail only, lacks Mail, which the old one had.
  const mailOnly = savedValue({ refreshToken: "mail", email: B, scope: ["gmail.readonly"] });
  const store2 = memoryStore({ [googleId(B)]: mailOnly });
  const fetch2 = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) =>
        new URLSearchParams(init.body).get("grant_type") === "refresh_token"
          ? reply(200, { access_token: "x", expires_in: 3600 })
          : tokenReply(B, { scope: NO_MAIL, refresh: "narrow" }),
    ],
  ]).fetch;
  const second = await createGoogleAccounts({
    client,
    store: store2,
    fetch: fetch2,
    openExternal: browser(),
  }).signIn();
  assert.equal(second.kept, true);
  // The account still has Mail only, so Calendar and Tasks stay off; what the new grant lacked was its Mail.
  assert.deepEqual(second.missing, ["Calendar", "Tasks"]);
  assert.deepEqual(second.lacked, ["Mail"]);
  assert.equal(store2.values.get(googleId(B)), mailOnly);
});

test("a narrower sign-in does replace a wider token Google has already dropped", async () => {
  const store = memoryStore({
    "google:nick@example.com": savedValue({ refreshToken: "dead", email: A, scope: full }),
  });
  const { fetch } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) =>
        new URLSearchParams(init.body).get("grant_type") === "refresh_token"
          ? reply(400, { error: "invalid_grant" })
          : tokenReply(A, { scope: NO_MAIL, refresh: "fresh" }),
    ],
  ]);
  const google = createGoogleAccounts({ client, store, fetch, openExternal: browser() });
  const result = await google.signIn();
  assert.equal(result.kept, false);
  assert.deepEqual(result.missing, ["Mail"]);
  assert.equal(decodeValue(store.values.get("google:nick@example.com")).refreshToken, "fresh");
  assert.equal((await google.list())[0].state, "connected");
});

test("sign-in fails, and saves nothing, on a forged state, a refusal, no id token and no refresh token, and says no token", async () => {
  const run = async (answer, tokenBody) => {
    const { fetch } = fakeFetch([
      ["POST https://oauth2.googleapis.com/token", () => reply(200, tokenBody)],
      profileRoute(),
    ]);
    const store = memoryStore();
    const google = createGoogleAccounts({
      client,
      store,
      fetch,
      openExternal: browser({ answer }),
    });
    let message = "";
    await assert.rejects(google.signIn(), (error) => {
      message = error.message;
      assert.ok(!/access-|refresh-/.test(error.message), "no token in the error");
      return true;
    });
    assert.equal(store.values.size, 0);
    return message;
  };
  const ok = {
    access_token: "access-x",
    refresh_token: "refresh-x",
    scope: ALL,
    id_token: idToken({ email: A }),
  };
  assert.match(await run({ state: "forged" }, ok), /didn't match/);
  assert.match(await run({ error: "access_denied" }, ok), /didn't give JAI access/);
  assert.match(await run({}, { ...ok, id_token: undefined }), /which account/);
  assert.match(await run({}, { ...ok, refresh_token: undefined }), /stay connected/);
  assert.match(await run({}, {}), /didn't give JAI a token/);
});

test("sign-in can be stopped, and gives up when the browser never answers", async () => {
  const controller = new AbortController();
  const stopped = createGoogleAccounts({
    client,
    store: memoryStore(),
    fetch: fakeFetch([]).fetch,
    openExternal: async () => setTimeout(() => controller.abort(), 0),
  });
  await assert.rejects(stopped.signIn(controller.signal), { name: "AbortError" });
  const silent = createGoogleAccounts({
    client,
    store: memoryStore(),
    fetch: fakeFetch([]).fetch,
    openExternal: async () => {},
    signInTimeoutMs: 20,
  });
  await assert.rejects(silent.signIn(), /timed out/);
  const noClient = createGoogleAccounts({
    client: () => ({ missing: "Set it." }),
    store: memoryStore(),
  });
  await assert.rejects(noClient.signIn(), /Set it\./);
  assert.deepEqual(noClient.clientStatus(), { missing: "Set it." });
});

test("disconnect revokes that account's token at Google and forgets it, even when the revoke fails", async () => {
  const store = memoryStore({
    "google:nick@example.com": savedValue({ refreshToken: "refresh-9", email: A }),
    "google:second@example.com": savedValue({ refreshToken: "refresh-8", email: B }),
  });
  const { fetch, calls } = fakeFetch([
    ["POST https://oauth2.googleapis.com/revoke", () => reply(200, {})],
  ]);
  const google = createGoogleAccounts({ client, store, fetch });
  await google.disconnect("Nick@example.com");
  assert.equal(new URLSearchParams(calls[0].init.body).get("token"), "refresh-9");
  assert.deepEqual([...store.values.keys()], ["google:second@example.com"]);
  await createGoogleAccounts({
    client,
    store,
    fetch: async () => {
      throw new Error("offline");
    },
  }).disconnect(B);
  assert.equal(store.values.size, 0);
});

test("a 4 KB refresh token goes through sign-in, the real account store and a refresh intact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jai-google-4kb-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
    decryptStringAsync: async (buffer) => ({
      result: buffer.toString().replace(/^protected:/, ""),
      shouldReEncrypt: false,
    }),
  };
  const long = "r".repeat(4096);
  let sent;
  const { fetch } = fakeFetch([
    [
      "POST https://oauth2.googleapis.com/token",
      (_url, init) => {
        const body = new URLSearchParams(init.body);
        if (body.get("grant_type") === "refresh_token") {
          sent = body.get("refresh_token");
          return reply(200, { access_token: "a2", expires_in: 3600 });
        }
        return tokenReply(A, { refresh: long });
      },
    ],
    profileRoute(),
  ]);
  let clock = 0;
  const google = createGoogleAccounts({
    client,
    store: createAccountTokenStore({ userDataPath: dir, safeStorage }),
    fetch,
    openExternal: browser(),
    now: () => clock,
  });
  await google.signIn();
  clock += 10_000_000;
  await google.profile(A);
  assert.equal(sent, long);
});
