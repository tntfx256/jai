import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createChatGPTAccounts } from "../src/chatgpt-accounts.ts";

const account = {
  id: "client",
  subject: "subject",
  label: "Account",
  email: "a@example.test",
  accessToken: "old",
  refreshToken: "refresh",
  expiresAt: 1000,
  scopes: ["chatgpt.tokens.use.direct"],
};
async function fixture(fn) {
  const home = await mkdtemp(join(tmpdir(), "jai-accounts-"));
  try {
    await writeFile(
      join(home, "openai-oauth.json"),
      JSON.stringify({ revision: 1, active: "client", preferred: "client", accounts: [account] }),
    );
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
const discovery = {
  issuer: "https://auth.openai.com",
  authorization_endpoint: "https://auth.openai.com/authorize",
  token_endpoint: "https://auth.openai.com/token",
  jwks_uri: "https://auth.openai.com/keys",
};
test("lists safe metadata and serializes refresh across instances", () =>
  fixture(async (home) => {
    let calls = 0;
    const fetch = async (url) => {
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return Response.json({
        access_token: "new",
        refresh_token: "rotated",
        expires_in: 3600,
        scope: "chatgpt.tokens.use.direct",
      });
    };
    const a = createChatGPTAccounts({ home, fetch, now: () => 2000 }),
      b = createChatGPTAccounts({ home, fetch, now: () => 2000 });
    assert.deepEqual(await a.list(), [
      {
        id: "client",
        subject: "subject",
        revision: 0,
        email: "a@example.test",
        label: "Account",
        connected: true,
        needsConsent: false,
        canSignOut: true,
        signInAvailable: true,
        inUse: true,
      },
    ]);
    assert.deepEqual(
      await Promise.all([
        a.accessToken("client", { subject: "subject", revision: 0 }),
        b.accessToken("client", { subject: "subject", revision: 0 }),
      ]),
      ["new", "new"],
    );
    assert.equal(calls, 1);
    assert.equal(
      JSON.parse(await readFile(join(home, "openai-oauth.json"))).accounts[0].refreshToken,
      "rotated",
    );
    await assert.rejects(
      a.accessToken("client", { subject: "wrong", revision: 0 }),
      /selected ChatGPT account/,
    );
  }));
test("refuses missing direct grant and unsafe discovery endpoints", () =>
  fixture(async (home) => {
    const a = createChatGPTAccounts({
      home,
      now: () => 2000,
      fetch: async () => Response.json({ ...discovery, token_endpoint: "https://evil.test/token" }),
    });
    await assert.rejects(
      a.accessToken("client", { subject: "subject", revision: 0 }),
      /unexpected endpoint/,
    );
    const saved = JSON.parse(await readFile(join(home, "openai-oauth.json")));
    saved.accounts[0].scopes = [];
    await writeFile(join(home, "openai-oauth.json"), JSON.stringify(saved));
    await assert.rejects(
      a.accessToken("client", { subject: "subject", revision: 0 }),
      /authorize plan usage/,
    );
  }));
test("rejects a callback with the wrong state without storing credentials", () =>
  fixture(async (home) => {
    const a = createChatGPTAccounts({
      home,
      fetch: async () => Response.json(discovery),
      openExternal: async (uri) => {
        const redirect = new URL(uri).searchParams.get("redirect_uri");
        setTimeout(() => globalThis.fetch(`${redirect}?state=wrong&code=x&client_id=client`), 0);
      },
    });
    await assert.rejects(a.signIn(), /state did not match/);
    assert.equal(JSON.parse(await readFile(join(home, "openai-oauth.json"))).revision, 1);
  }));
test("signs in with PKCE and verifies the signed identity", async () => {
  const { generateKeyPairSync, sign, createHash } = await import("node:crypto");
  const home = await mkdtemp(join(tmpdir(), "jai-login-"));
  try {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256", use: "sig" };
    let params;
    const fetch = async (url, init) => {
      assert.equal(init?.redirect, "error");
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      if (url.endsWith("/keys")) return Response.json({ keys: [jwk] });
      const body = new URLSearchParams(init.body);
      assert.equal(
        createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
        params.get("code_challenge"),
      );
      const enc = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
      const data = `${enc({ alg: "RS256", kid: "key" })}.${enc({ iss: discovery.issuer, aud: "new-client", sub: "new-subject", email: "new@example.test", nonce: params.get("nonce"), exp: 9999999999 })}`;
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        id_token: `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`,
        expires_in: 3600,
        scope: "chatgpt.tokens.use.direct",
      });
    };
    const a = createChatGPTAccounts({
      home,
      applicationName: "Example Fork",
      fetch,
      openExternal: async (uri) => {
        params = new URL(uri).searchParams;
        if (params.get("client_id") === "dynamic_agent_client")
          assert.equal(params.get("agent_name_hint"), "Example Fork");
        const callback = new URL(params.get("redirect_uri"));
        callback.search = new URLSearchParams({
          state: params.get("state"),
          code: "code",
          client_id: "new-client",
        });
        setTimeout(() => globalThis.fetch(callback), 0);
      },
    });
    assert.deepEqual(await a.signIn(), {
      id: "new-client",
      subject: "new-subject",
      revision: 1,
      email: "new@example.test",
      label: "new@example.test · 1",
      connected: true,
      needsConsent: false,
      canSignOut: true,
      signInAvailable: true,
    });
    await a.signOutAccount("new-client");
    assert.equal((await a.list())[0].canSignOut, false);
    const reconnected = await a.signIn("new-client");
    assert.equal(reconnected.id, "new-client");
    assert.equal(reconnected.subject, "new-subject");
    assert.equal((await a.list())[0].subject, "new-subject");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

/** A sign-in whose ID token is signed with `alg` by a key the "service" publishes as a JWKS entry; `verifySignature` is what the host passes. */
async function signInSigned(alg, verifySignature) {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const home = await mkdtemp(join(tmpdir(), "jai-login-"));
  try {
    const { privateKey, publicKey } =
      alg === "RS256"
        ? generateKeyPairSync("rsa", { modulusLength: 2048 })
        : generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg, use: "sig" };
    let params;
    const fetch = async (url, init) => {
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      if (url.endsWith("/keys")) return Response.json({ keys: [jwk] });
      const enc = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
      const data = `${enc({ alg, kid: "key" })}.${enc({ iss: discovery.issuer, aud: "new-client", sub: "new-subject", email: "new@example.test", nonce: params.get("nonce"), exp: 9999999999 })}`;
      const signature =
        alg === "RS256"
          ? sign("RSA-SHA256", Buffer.from(data), privateKey)
          : sign("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "ieee-p1363" });
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        id_token: `${data}.${signature.toString("base64url")}`,
        expires_in: 3600,
        scope: "chatgpt.tokens.use.direct",
      });
    };
    const a = createChatGPTAccounts({
      home,
      fetch,
      verifySignature,
      openExternal: async (uri) => {
        params = new URL(uri).searchParams;
        const callback = new URL(params.get("redirect_uri"));
        callback.search = new URLSearchParams({
          state: params.get("state"),
          code: "code",
          client_id: "new-client",
        });
        setTimeout(() => globalThis.fetch(callback), 0);
      },
    });
    const result = await a.signIn().then(
      (ok) => ({ ok }),
      (error) => ({ error }),
    );
    return { ...result, listed: await a.list() };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** What a phone passes: the web view's own `crypto.subtle`, which answers in a promise. */
const subtleVerify = async ({ alg, key, data, signature }) => {
  const algorithm =
    alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", namedCurve: "P-256" };
  const imported = await crypto.subtle.importKey(
    "jwk",
    key,
    alg === "RS256" ? { ...algorithm, hash: "SHA-256" } : algorithm,
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    alg === "RS256" ? algorithm : { name: "ECDSA", hash: "SHA-256" },
    imported,
    signature,
    data,
  );
};

for (const alg of ["RS256", "ES256"])
  test(`an awaitable verifySignature (the phone's crypto.subtle) signs in an ${alg} identity, and the default Node check gives the same answer`, async () => {
    const viaSubtle = await signInSigned(alg, subtleVerify);
    assert.equal(viaSubtle.error, undefined, String(viaSubtle.error));
    assert.equal(viaSubtle.ok.subject, "new-subject");
    const viaNode = await signInSigned(alg, undefined);
    assert.equal(viaNode.error, undefined);
    assert.equal(viaNode.ok.subject, viaSubtle.ok.subject);
  });

test("verifySignature is asked once, for the key, algorithm, signed text and signature; a false answer, a rejection or a throw refuses the identity and saves nothing", async () => {
  const asked = [];
  const spy = async (check) => {
    asked.push(check);
    return true;
  };
  await signInSigned("ES256", spy);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].alg, "ES256");
  assert.equal(asked[0].key.kid, "key");
  assert.equal(asked[0].key.kty, "EC");
  assert.ok(asked[0].data instanceof Uint8Array && asked[0].signature instanceof Uint8Array);
  assert.equal(asked[0].signature.length, 64);
  assert.equal(Buffer.from(asked[0].data).toString().split(".").length, 2);
  for (const refuse of [
    async () => false,
    () => false,
    async () => {
      throw new Error("no such key");
    },
    () => {
      throw new Error("no such key");
    },
  ]) {
    const refused = await signInSigned("RS256", refuse);
    assert.match(String(refused.error), /OpenAI identity validation failed/);
    assert.equal(refused.listed.length, 0);
  }
  // A signature that does not match is refused by crypto.subtle too.
  for (const alg of ["RS256", "ES256"]) {
    const tampered = await signInSigned(alg, (check) =>
      subtleVerify({ ...check, signature: check.signature.map((b, i) => (i === 5 ? b ^ 1 : b)) }),
    );
    assert.match(String(tampered.error), /OpenAI identity validation failed/, alg);
    assert.equal(tampered.listed.length, 0);
  }
  // The injected check is the one that decides: a true answer signs in whatever the signature.
  assert.equal((await signInSigned("RS256", async () => true)).ok.subject, "new-subject");
});

test("sign-out clears all stored credentials and invalidates the selected revision", () =>
  fixture(async (home) => {
    const path = join(home, "openai-oauth.json"),
      saved = JSON.parse(await readFile(path));
    const second = { ...account, id: "second", subject: "other" };
    saved.accounts = [{ ...account, idToken: "id", scopes: ["openid"] }, second];
    await writeFile(path, JSON.stringify(saved));
    const accounts = createChatGPTAccounts({ home, now: () => 0 });
    const [selected] = await accounts.list();
    assert.equal(selected.needsConsent, true);
    assert.equal(selected.canSignOut, true);
    await accounts.signOutAccount("client");
    const after = JSON.parse(await readFile(path));
    assert.equal(after.revision, 2);
    assert.equal(after.accounts[0].revision, 1);
    assert.equal(after.accounts[0].subject, "subject");
    assert.equal(after.accounts[0].accessToken, undefined);
    assert.equal(after.accounts[0].refreshToken, undefined);
    assert.equal(after.accounts[0].idToken, undefined);
    assert.deepEqual(after.accounts[1], second);
    assert.equal((await accounts.list())[0].canSignOut, false);
    await assert.rejects(accounts.accessToken("client", selected), /selected ChatGPT account/);
  }));

test("a saved identity without plan access requests consent on connect", () =>
  fixture(async (home) => {
    const path = join(home, "openai-oauth.json");
    const saved = JSON.parse(await readFile(path));
    saved.accounts[0].scopes = ["openid", "email"];
    await writeFile(path, JSON.stringify(saved));
    const a = createChatGPTAccounts({
      home,
      fetch: async () => Response.json(discovery),
      async openExternal(uri) {
        const params = new URL(uri).searchParams;
        assert.equal(params.get("client_id"), "client");
        assert.equal(params.get("prompt"), "consent");
        const redirect = new URL(params.get("redirect_uri"));
        redirect.search = new URLSearchParams({
          state: params.get("state"),
          error: "access_denied",
        });
        setTimeout(() => globalThis.fetch(redirect), 0);
      },
    });
    await assert.rejects(a.signIn("client"), /declined/);
  }));

test("rejects the old revision after same-subject reauthorization", () =>
  fixture(async (home) => {
    const accounts = createChatGPTAccounts({ home, now: () => 2000 });
    const selected = (await accounts.list())[0];
    const path = join(home, "openai-oauth.json");
    const saved = JSON.parse(await readFile(path));
    saved.accounts[0] = {
      ...saved.accounts[0],
      revision: 1,
      accessToken: "new-grant",
      expiresAt: 99999999,
    };
    await writeFile(path, JSON.stringify(saved));
    await assert.rejects(accounts.accessToken(selected.id, selected), /selected ChatGPT account/);
  }));

test("sign-in discovery honors cancellation", () =>
  fixture(async (home) => {
    const controller = new AbortController();
    const accounts = createChatGPTAccounts({
      home,
      openExternal: async () => assert.fail("browser opened"),
      fetch: async (_url, { signal }) => {
        assert.ok(signal);
        return new Promise((resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      },
    });
    const pending = accounts.signIn(undefined, controller.signal);
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, { name: "AbortError" });
  }));

test("identity-only sign-in reports consent needed and preserves an existing direct grant", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256", use: "sig" };
  async function attempt(home, accountId) {
    let params, callbackResponse;
    const fetch = async (url) => {
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      if (url.endsWith("/keys")) return Response.json({ keys: [jwk] });
      const enc = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
      const data = `${enc({ alg: "RS256", kid: "key" })}.${enc({ iss: discovery.issuer, aud: "client", sub: "subject", nonce: params.get("nonce"), exp: 9999999999 })}`;
      return Response.json({
        access_token: "identity-only",
        refresh_token: "identity-refresh",
        id_token: `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`,
        expires_in: 3600,
        scope: "openid email",
      });
    };
    const accounts = createChatGPTAccounts({
      home,
      fetch,
      now: () => 2000,
      openExternal: async (uri) => {
        params = new URL(uri).searchParams;
        const callback = new URL(params.get("redirect_uri"));
        callback.search = new URLSearchParams({
          state: params.get("state"),
          code: "code",
          client_id: "client",
        });
        callbackResponse = new Promise((resolve) =>
          setTimeout(async () => resolve(await (await globalThis.fetch(callback)).text()), 0),
        );
      },
    });
    let result, error;
    try {
      result = await accounts.signIn(accountId);
    } catch (e) {
      error = e;
    }
    return { result, error, text: await callbackResponse, accounts };
  }
  const empty = await mkdtemp(join(tmpdir(), "jai-consent-"));
  try {
    const created = await attempt(empty);
    assert.equal(created.result.connected, false);
    assert.equal(created.result.needsConsent, true);
    assert.match(created.text, /authorize plan access/);
    assert.equal((await created.accounts.list())[0].needsConsent, true);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
  await fixture(async (home) => {
    const before = await readFile(join(home, "openai-oauth.json"), "utf8");
    const existing = await attempt(home, "client");
    assert.match(existing.error.message, /existing connection was retained/);
    assert.equal(await readFile(join(home, "openai-oauth.json"), "utf8"), before);
  });
});

test("removes only the chosen OpenAI account and retains the host and the remaining grant", () =>
  fixture(async (home) => {
    const accountFile = join(home, "openai-oauth.json"),
      hostFile = join(home, "openai-host.json");
    const second = {
      ...account,
      id: "second",
      subject: "different",
      label: "Second",
      expiresAt: 900000,
    };
    const host = { id: "urn:uuid:1af50937-1ada-46c1-b74f-a6ab1a64359b" };
    await writeFile(hostFile, JSON.stringify(host));
    await writeFile(
      accountFile,
      JSON.stringify({
        revision: 1,
        active: "client",
        preferred: "client",
        accounts: [{ ...account, revision: 4 }, second],
      }),
    );
    const store = createChatGPTAccounts({
      home,
      fetch: () => assert.fail("unexpected network"),
      now: () => 0,
    });
    const [first] = await store.list();
    await store.removeAccount("client");
    assert.deepEqual(await readFile(hostFile, "utf8"), JSON.stringify(host));
    assert.deepEqual(JSON.parse(await readFile(accountFile, "utf8")), {
      revision: 5,
      active: "second",
      preferred: "second",
      accounts: [second],
    });
    await assert.rejects(store.accessToken("client", first), /selected ChatGPT account/);
    await store.removeAccount("second");
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(JSON.parse(await readFile(accountFile, "utf8")), {
      revision: 6,
      active: null,
      preferred: null,
      accounts: [],
    });
  }));

// A request the service refused with 401 asks for a token again, naming the one it refused: `{ rejected }`.
// The tokens in these tests are made-up strings; no test reads or writes the real accounts folder or reaches OpenAI.
const NOW = 10_000_000;
const expected = { subject: "subject", revision: 0 };
const live = {
  ...account,
  accessToken: "current",
  refreshToken: "refresh",
  expiresAt: NOW + 1_800_000,
  earliestRefreshAt: NOW - 1000,
};
const accountFile = (home) => join(home, "openai-oauth.json");
const seed = (home, patch = {}) =>
  writeFile(
    accountFile(home),
    JSON.stringify({
      revision: 1,
      active: "client",
      preferred: "client",
      accounts: [{ ...live, ...patch }],
    }),
  );
const stored = async (home) => JSON.parse(await readFile(accountFile(home), "utf8")).accounts[0];
const renewedTokens = {
  access_token: "renewed",
  refresh_token: "rotated",
  expires_in: 3600,
  scope: "chatgpt.tokens.use.direct",
};
// A fetch that answers discovery and counts the requests to the token endpoint.
function tokenService(reply = () => Response.json(renewedTokens), delay = 0) {
  const seen = { requests: 0, bodies: [] };
  const fetch = async (url, init) => {
    if (url.endsWith("openid-configuration")) return Response.json(discovery);
    seen.requests++;
    seen.bodies.push(new URLSearchParams(init.body));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    return reply();
  };
  return { fetch, seen };
}
const noNetwork = () => assert.fail("unexpected network");
const lockDir = (home) => join(home, ".openai-oauth.lock");
// Waits for what runs on after a caller was stopped, then for the lock it held to be released.
async function until(ready, what = "the condition") {
  for (const by = Date.now() + 20_000; !(await ready()); await delay(10))
    assert.ok(Date.now() < by, `${what} did not come`);
}
// The promise, or a failure if it takes longer than `ms`.
const within = (promise, ms, what) =>
  Promise.race([promise, delay(ms, undefined, { ref: false }).then(() => assert.fail(what))]);
const idle = (home) => until(() => !existsSync(lockDir(home)), "the release of the lock");
const deferred = () => {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  return d;
};
// Fails the test if a promise is rejected and nobody handles it, however late.
async function withoutUnhandledRejections(fn) {
  const seen = [];
  const spy = (reason) => seen.push(reason);
  process.on("unhandledRejection", spy);
  try {
    await fn();
    await delay(50);
  } finally {
    process.off("unhandledRejection", spy);
  }
  assert.deepEqual(seen, []);
}
// The keys an ID token is signed with, and the ID tokens (for the account "client") that they sign.
async function signing() {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256", use: "sig" };
  const enc = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const idToken = (sub) => {
    const data = `${enc({ alg: "RS256", kid: "key" })}.${enc({ iss: discovery.issuer, aud: "client", sub, exp: 9999999999 })}`;
    return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
  };
  return { jwk, idToken };
}

test("a refused token is renewed at once when the service allows it, and the new one is saved", async () => {
  await fixture(async (home) => {
    await seed(home);
    const { fetch, seen } = tokenService();
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    assert.equal(
      await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      "renewed",
    );
    assert.equal(seen.requests, 1);
    assert.equal(seen.bodies[0].get("grant_type"), "refresh_token");
    assert.equal(seen.bodies[0].get("client_id"), "client");
    assert.equal(seen.bodies[0].get("refresh_token"), "refresh");
    const saved = await stored(home);
    assert.equal(saved.accessToken, "renewed");
    assert.equal(saved.refreshToken, "rotated");
    assert.equal(saved.expiresAt, NOW + 3_600_000);
    assert.equal(saved.signedOut, undefined);
    // The sign-in is the same one: a renewal never changes the revision the chat checks.
    assert.equal(saved.revision, undefined);
    assert.deepEqual(
      (await accounts.list()).map(({ revision, connected }) => ({ revision, connected })),
      [{ revision: 0, connected: true }],
    );
    // The refused token is now old: asking again returns the saved one without another renewal.
    assert.equal(
      await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      "renewed",
    );
    assert.equal(await accounts.accessToken("client", expected), "renewed");
    assert.equal(seen.requests, 1);
  });
});

test("a refusal never renews early: before earliestRefreshAt, with no earliestRefreshAt, or with no refresh token, the same token comes back untouched", () =>
  fixture(async (home) => {
    for (const patch of [
      { earliestRefreshAt: NOW + 300_000 },
      { earliestRefreshAt: undefined },
      { earliestRefreshAt: null },
      { refreshToken: undefined },
    ]) {
      await seed(home, patch);
      const before = await readFile(accountFile(home), "utf8");
      // A renewal that failed would also give the same token back: only the count of requests shows none was tried.
      const { fetch, seen } = tokenService();
      const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
      assert.equal(
        await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
        "current",
      );
      assert.equal(seen.requests, 0, JSON.stringify(patch));
      assert.equal(await readFile(accountFile(home), "utf8"), before);
    }
  }));

test("an expired token that was refused is renewed as it would be without the refusal", () =>
  fixture(async (home) => {
    await seed(home, { expiresAt: NOW - 1, earliestRefreshAt: NOW + 300_000 });
    const { fetch, seen } = tokenService();
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    assert.equal(
      await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      "renewed",
    );
    assert.equal(seen.requests, 1);
  }));

test("a newer saved token than the refused one is returned and nothing is renewed", () =>
  fixture(async (home) => {
    await seed(home, { accessToken: "newer" });
    const accounts = createChatGPTAccounts({ home, fetch: noNetwork, now: () => NOW });
    assert.equal(
      await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      "newer",
    );
  }));

test("a refusal still needs the exact account, subject, revision and plan access", () =>
  fixture(async (home) => {
    await seed(home);
    const accounts = createChatGPTAccounts({ home, fetch: noNetwork, now: () => NOW });
    for (const wrong of [
      { subject: "wrong", revision: 0 },
      { subject: "subject", revision: 1 },
    ])
      await assert.rejects(
        accounts.accessToken("client", wrong, undefined, { rejected: "current" }),
        /selected ChatGPT account/,
      );
    await assert.rejects(
      accounts.accessToken("other", expected, undefined, { rejected: "current" }),
      /selected ChatGPT account/,
    );
    await seed(home, { scopes: ["openid"] });
    await assert.rejects(
      accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      /authorize plan usage/,
    );
  }));

const REFUSAL_CODES = [
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
];
// What can go wrong with the token request of a renewal, as the service or the network may do it.
const tokenFailures = [
  ["fetch failed", () => Promise.reject(new TypeError("fetch failed"))],
  ["a 500", () => Response.json({ error: "server_error" }, { status: 500 })],
  ["a 503", () => Response.json({ error: "temporarily_unavailable" }, { status: 503 })],
  ["an unreadable answer", () => new Response("<html>gateway</html>", { status: 200 })],
  ...REFUSAL_CODES.map((code) => [
    `a refusal, ${code}`,
    () => Response.json({ error: code }, { status: 400 }),
  ]),
];

test("a renewal made only because of a refusal that fails changes nothing: the same token comes back, whatever the failure, and nobody is signed out", async () => {
  for (const [what, reply] of tokenFailures)
    await fixture(async (home) => {
      await seed(home);
      const before = await readFile(accountFile(home), "utf8");
      const { fetch, seen } = tokenService(reply);
      const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
      assert.equal(
        await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
        "current",
        what,
      );
      assert.equal(seen.requests, 1, what);
      assert.equal(await readFile(accountFile(home), "utf8"), before, what);
      assert.equal((await accounts.list())[0].connected, true, what);
    });
  // The discovery of the token endpoint failing is the same: the token request never goes out.
  await fixture(async (home) => {
    await seed(home);
    const before = await readFile(accountFile(home), "utf8");
    const accounts = createChatGPTAccounts({
      home,
      fetch: async () => new Response("down", { status: 503 }),
      now: () => NOW,
    });
    assert.equal(
      await accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      "current",
    );
    assert.equal(await readFile(accountFile(home), "utf8"), before);
  });
});

test("a renewal that is due anyway still signs the account out when OpenAI refuses the refresh token, and any other failure signs nothing out", async () => {
  // Due because the token is within a minute of its end, or is over: the refusal changes nothing about that.
  for (const patch of [{ expiresAt: NOW + 30_000 }, { expiresAt: NOW - 1 }])
    for (const rejected of [undefined, "current"])
      await fixture(async (home) => {
        await seed(home, patch);
        const { fetch, seen } = tokenService(() =>
          Response.json({ error: "invalid_grant" }, { status: 400 }),
        );
        const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
        await assert.rejects(
          accounts.accessToken("client", expected, undefined, rejected && { rejected }),
          {
            code: "invalid_grant",
          },
        );
        assert.equal(seen.requests, 1);
        const saved = await stored(home);
        assert.equal(saved.accessToken, undefined);
        assert.equal(saved.refreshToken, undefined);
        assert.equal(saved.revision, 1);
        assert.deepEqual(saved.signedOut, { at: NOW, why: "OpenAI would not renew the sign-in." });
        assert.equal((await accounts.list())[0].connected, false);
      });
  await fixture(async (home) => {
    await seed(home, { expiresAt: NOW + 30_000 });
    const before = await readFile(accountFile(home), "utf8");
    const { fetch } = tokenService(() => Response.json({ error: "server_error" }, { status: 500 }));
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    await assert.rejects(
      accounts.accessToken("client", expected, undefined, { rejected: "current" }),
    );
    assert.equal(await readFile(accountFile(home), "utf8"), before);
  });
});

test("after a successful answer to a renewal made because of a refusal, its faults still surface: missing plan access, another account", async () => {
  const { jwk, idToken } = await signing();
  const serve = (answer) => async (url) => {
    if (url.endsWith("openid-configuration")) return Response.json(discovery);
    if (url.endsWith("/keys")) return Response.json({ keys: [jwk] });
    return answer();
  };
  await fixture(async (home) => {
    await seed(home);
    const accounts = createChatGPTAccounts({
      home,
      fetch: serve(() => Response.json({ ...renewedTokens, scope: "openid" })),
      now: () => NOW,
    });
    await assert.rejects(
      accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      /plan access was not granted/,
    );
  });
  await fixture(async (home) => {
    await seed(home);
    const before = await readFile(accountFile(home), "utf8");
    const accounts = createChatGPTAccounts({
      home,
      fetch: serve(() => Response.json({ ...renewedTokens, id_token: idToken("someone-else") })),
      now: () => NOW,
    });
    await assert.rejects(
      accounts.accessToken("client", expected, undefined, { rejected: "current" }),
      /different account/,
    );
    assert.equal(await readFile(accountFile(home), "utf8"), before);
  });
});

test("a stop while a renewal made because of a refusal is out does not cut it: the rotated refresh token is stored, then the stop is honoured, and the next renewal works", () =>
  fixture(async (home) => {
    await seed(home);
    let clock = NOW;
    const stop = new AbortController();
    const spent = new Set();
    // The service takes each refresh token once, at the moment it is sent, and answers later; a real fetch ends when its signal does.
    const fetch = async (url, init) => {
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      const used = new URLSearchParams(init.body).get("refresh_token");
      if (spent.has(used)) return Response.json({ error: "refresh_token_reused" }, { status: 400 });
      spent.add(used);
      if (used === "refresh") setTimeout(() => stop.abort(new Error("stopped")), 10);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 60);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal.reason);
          },
          { once: true },
        );
      });
      return Response.json(
        used === "refresh"
          ? renewedTokens
          : { ...renewedTokens, access_token: "second", refresh_token: "rotated-again" },
      );
    };
    const accounts = createChatGPTAccounts({ home, fetch, now: () => clock });
    await assert.rejects(
      accounts.accessToken("client", expected, stop.signal, { rejected: "current" }),
      {
        name: "AbortError",
      },
    );
    // The caller is stopped at once; the renewal goes on, and is stored.
    await idle(home);
    const saved = await stored(home);
    assert.equal(saved.accessToken, "renewed");
    assert.equal(saved.refreshToken, "rotated");
    assert.equal(saved.signedOut, undefined);
    // The stored tokens run out later: the renewal uses the refresh token that was stored, and nobody is signed out.
    clock = NOW + 3_700_000;
    assert.equal(await accounts.accessToken("client", expected), "second");
    const after = await stored(home);
    assert.equal(after.refreshToken, "rotated-again");
    assert.equal(after.signedOut, undefined);
    assert.equal((await accounts.list())[0].connected, true);
  }));

test("a stop during a renewal made because of a refusal that then fails is still honoured, and nothing is written", () =>
  fixture(async (home) => {
    await seed(home);
    const before = await readFile(accountFile(home), "utf8");
    const stop = new AbortController();
    const { fetch } = tokenService(async () => {
      stop.abort(new Error("stopped"));
      throw new TypeError("fetch failed");
    });
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    await assert.rejects(
      accounts.accessToken("client", expected, stop.signal, { rejected: "current" }),
      {
        name: "AbortError",
      },
    );
    await idle(home);
    assert.equal(await readFile(accountFile(home), "utf8"), before);
  }));

test("a stop ends the caller of a renewal made because of a refusal at once, though its token endpoint is silent; the renewal finishes on its own, is stored, and releases the lock", () =>
  fixture(async (home) => {
    await withoutUnhandledRejections(async () => {
      await seed(home);
      const stop = new AbortController();
      const answer = deferred();
      const { fetch, seen } = tokenService(() => answer.promise);
      const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
      const pending = accounts.accessToken("client", expected, stop.signal, {
        rejected: "current",
      });
      await until(() => seen.requests > 0, "the token request");
      stop.abort(new Error("stopped"));
      await assert.rejects(within(pending, 2000, "the caller waited for the renewal"), {
        name: "AbortError",
      });
      assert.ok(existsSync(lockDir(home)), "the renewal still holds the lock");
      answer.resolve(Response.json(renewedTokens));
      await idle(home);
      const saved = await stored(home);
      assert.equal(saved.accessToken, "renewed");
      assert.equal(saved.refreshToken, "rotated");
      assert.equal(saved.signedOut, undefined);
      assert.equal(await accounts.accessToken("client", expected), "renewed");
      assert.equal(seen.requests, 1);
    });
  }));

test("a renewal made because of a refusal that fails after its caller was stopped writes nothing and leaves no unhandled rejection", () =>
  fixture(async (home) => {
    await withoutUnhandledRejections(async () => {
      await seed(home);
      const before = await readFile(accountFile(home), "utf8");
      const stop = new AbortController();
      const answer = deferred();
      const { fetch, seen } = tokenService(() => answer.promise);
      const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
      const pending = accounts.accessToken("client", expected, stop.signal, {
        rejected: "current",
      });
      await until(() => seen.requests > 0, "the token request");
      stop.abort(new Error("stopped"));
      await assert.rejects(within(pending, 2000, "the caller waited for the renewal"), {
        name: "AbortError",
      });
      answer.reject(new TypeError("fetch failed"));
      await idle(home);
      assert.equal(await readFile(accountFile(home), "utf8"), before);
    });
  }));

test("a stop ends the caller of a renewal made because of a refusal at once, though the signing keys are silent; the renewal's later fault is not a rejection nobody handles", () =>
  fixture(async (home) => {
    await withoutUnhandledRejections(async () => {
      const { jwk, idToken } = await signing();
      await seed(home);
      const before = await readFile(accountFile(home), "utf8");
      const keys = deferred();
      let keyRequests = 0;
      const accounts = createChatGPTAccounts({
        home,
        now: () => NOW,
        fetch: async (url) => {
          if (url.endsWith("openid-configuration")) return Response.json(discovery);
          if (url.endsWith("/keys")) {
            keyRequests++;
            return keys.promise;
          }
          return Response.json({ ...renewedTokens, id_token: idToken("subject") });
        },
      });
      const stop = new AbortController();
      const pending = accounts.accessToken("client", expected, stop.signal, {
        rejected: "current",
      });
      await until(() => keyRequests > 0, "the request for the keys");
      stop.abort(new Error("stopped"));
      await assert.rejects(within(pending, 2000, "the caller waited for the keys"), {
        name: "AbortError",
      });
      // The keys come back late and the answer cannot be checked: nothing is stored.
      keys.resolve(new Response("down", { status: 503 }));
      await idle(home);
      assert.equal(await readFile(accountFile(home), "utf8"), before);
      // With the keys, the same renewal would have been stored.
      assert.ok(jwk);
    });
  }));

test("a stop during a renewal that is due anyway still reaches its token request, as before: the request ends and nothing is written", () =>
  fixture(async (home) => {
    await seed(home, { expiresAt: NOW - 1 });
    const before = await readFile(accountFile(home), "utf8");
    const stop = new AbortController();
    let sent = 0,
      given;
    // Silent, like a real fetch: it ends when the signal it was given does.
    const fetch = async (url, init) => {
      if (url.endsWith("openid-configuration")) return Response.json(discovery);
      sent++;
      given = init.signal;
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }),
      );
    };
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    const pending = accounts.accessToken("client", expected, stop.signal, { rejected: "current" });
    await until(() => sent > 0, "the token request");
    stop.abort(new Error("stopped"));
    await assert.rejects(within(pending, 2000, "the caller waited for the renewal"), {
      name: "AbortError",
    });
    await idle(home);
    assert.equal(given.aborted, true);
    assert.equal(await readFile(accountFile(home), "utf8"), before);
  }));

test("two requests refused with the same token renew once, across instances", () =>
  fixture(async (home) => {
    await seed(home);
    const { fetch, seen } = tokenService(undefined, 30);
    const a = createChatGPTAccounts({ home, fetch, now: () => NOW }),
      b = createChatGPTAccounts({ home, fetch, now: () => NOW });
    assert.deepEqual(
      await Promise.all([
        a.accessToken("client", expected, undefined, { rejected: "current" }),
        b.accessToken("client", expected, undefined, { rejected: "current" }),
        a.accessToken("client", expected, undefined, { rejected: "current" }),
      ]),
      ["renewed", "renewed", "renewed"],
    );
    assert.equal(seen.requests, 1);
  }));

test(
  "two processes refused with the same token renew exactly once",
  { timeout: 90_000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "jai-accounts-2p-"));
    const counter = join(home, "token-requests.count");
    // Each child waits for the other before asking, then goes through the real lock on the shared folder; the token
    // endpoint is slow, so the one that gets the lock is still renewing when the other arrives.
    const script = `
    import { createChatGPTAccounts } from ${JSON.stringify(new URL("../src/chatgpt-accounts.ts", import.meta.url).href)};
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [home, counter, now] = process.argv.slice(1);
    setTimeout(() => process.exit(3), 60000).unref();
    const accounts = createChatGPTAccounts({ home, now: () => Number(now), fetch: async (url) => {
      if (url.endsWith("openid-configuration")) return Response.json(${JSON.stringify(discovery)});
      appendFileSync(counter, "x");
      await new Promise((resolve) => setTimeout(resolve, 400));
      return Response.json(${JSON.stringify(renewedTokens)});
    } });
    console.log("ready");
    for await (const line of createInterface({ input: process.stdin })) if (line === "go") break;
    const token = await accounts.accessToken("client", { subject: "subject", revision: 0 }, undefined, { rejected: "current" });
    console.log(JSON.stringify({ renewed: token === "renewed" }));
    process.stdin.destroy();
  `;
    const children = [];
    t.after(async () => {
      for (const { child, done } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await done;
      }
      await rm(home, { recursive: true, force: true });
    });
    await seed(home);
    await writeFile(counter, "");
    for (let i = 0; i < 2; i++) {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script, home, counter, String(NOW)],
        {
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const run = { child, out: "", err: "" };
      child.stdout.on("data", (chunk) => (run.out += chunk));
      child.stderr.on("data", (chunk) => (run.err += chunk));
      run.done = new Promise((resolve) => child.once("close", (code) => resolve(code)));
      children.push(run);
    }
    const readyBy = Date.now() + 30_000;
    while (!children.every(({ out }) => out.includes("ready\n"))) {
      if (Date.now() > readyBy)
        assert.fail(`the children were not ready: ${children.map((c) => c.err).join("")}`);
      await delay(20);
    }
    for (const { child } of children) child.stdin.end("go\n");
    const codes = await Promise.all(children.map(({ done }) => done));
    assert.deepEqual(codes, [0, 0], children.map((c) => c.err).join(""));
    for (const { out } of children) assert.equal(out.trim().split("\n").at(-1), '{"renewed":true}');
    assert.equal((await readFile(counter, "utf8")).length, 1, "token requests");
    assert.equal((await stored(home)).accessToken, "renewed");
  },
);

test("protected account migration verifies replacement before retiring plaintext and fails closed", () =>
  fixture(async (home) => {
    const file = join(home, "openai-oauth.json");
    const original = JSON.parse(await readFile(file));
    original.accounts[0].idToken = "fixture-id-token";
    await writeFile(file, JSON.stringify(original));
    const values = new Map();
    let blocked = true;
    const protection = {
      async seal(value) {
        if (blocked) throw Error("unavailable");
        const key = `opaque-${values.size}`;
        values.set(key, value);
        return key;
      },
      async open(key) {
        if (blocked || !values.has(key)) throw Error("unavailable");
        return values.get(key);
      },
    };
    const accounts = createChatGPTAccounts({ home, protection, now: () => 1 });
    await assert.rejects(accounts.list(), /protected storage/);
    await assert.rejects(accounts.secureStore(), /unavailable/);
    assert.deepEqual(JSON.parse(await readFile(file)), original);
    blocked = false;
    await accounts.secureStore();
    const saved = JSON.parse(await readFile(file));
    assert.deepEqual(Object.keys(saved).sort(), ["encrypted", "version"]);
    assert.deepEqual(JSON.parse(await protection.open(saved.encrypted)), original);
    assert.equal((await accounts.list())[0].inUse, true);
    await accounts.useAccount("client");
    assert.equal(JSON.parse(await readFile(file)).version, 1);
    blocked = true;
    await assert.rejects(accounts.list(), /Unable to unlock/);
    assert.equal(JSON.parse(await readFile(file)).version, 1);
  }));
