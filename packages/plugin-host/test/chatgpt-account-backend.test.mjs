import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createChatGPTAccountBackend } from "../src/chatgpt-account-backend.ts";

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { resolve, promise };
}

const discovery = {
  issuer: "https://auth.openai.com",
  authorization_endpoint: "https://auth.openai.com/authorize",
  token_endpoint: "https://auth.openai.com/token",
  jwks_uri: "https://auth.openai.com/keys",
};

// All credentials, provider responses, signing and protection keys are synthetic. The only network request
// uses the actual local OAuth callback. The fixture never launches a browser.
async function fixture(t) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-host-chatgpt-")));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const lineage = randomUUID();
  const home = join(profile, "host-accounts", "chatgpt", lineage);
  const file = join(home, "openai-oauth.json");
  const key = randomBytes(32);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", alg: "ES256", use: "sig" };
  const state = { now: 100_000, opens: 0, granted: true, controller: new AbortController() };
  const check = () => {
    if (!state.granted) throw new Error("revoked");
  };
  const operation = () => ({ signal: state.controller.signal, check });
  const protection = {
    async seal(plaintext) {
      await state.onSeal?.();
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    async open(value) {
      const bytes = Buffer.from(value, "base64");
      const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
    },
  };
  const options = {
    profile,
    lineage,
    protection,
    now: () => state.now,
    async fetch(url, init) {
      assert.equal(init.redirect, "error");
      if (url === discovery.issuer + "/.well-known/openid-configuration") {
        await state.onDiscovery?.();
        return Response.json(discovery);
      }
      if (url === discovery.jwks_uri) return Response.json({ keys: [jwk] });
      assert.equal(url, discovery.token_endpoint);
      const body = new URLSearchParams(init.body);
      if (body.get("grant_type") === "refresh_token") {
        assert.ok(state.refresh, "unexpected refresh");
        return state.refresh(init.signal);
      }
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(
        createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
        state.params.get("code_challenge"),
      );
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const signed = `${encode({ alg: "ES256", kid: "key" })}.${encode({
        iss: discovery.issuer,
        aud: "synthetic-client",
        sub: "synthetic-subject",
        email: "fixture@example.test",
        nonce: state.params.get("nonce"),
        exp: 9999999999,
      })}`;
      const signature = sign("sha256", Buffer.from(signed), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return Response.json({
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        id_token: `${signed}.${signature.toString("base64url")}`,
        expires_in: 3600,
        earliest_refresh_at: 100,
        scope: "chatgpt.tokens.use.direct",
      });
    },
    async openExternal(url) {
      state.opens++;
      state.params = new URL(url).searchParams;
      const redirect = new URL(state.params.get("redirect_uri"));
      assert.equal(redirect.hostname, "127.0.0.1");
      redirect.search = new URLSearchParams({
        state: state.params.get("state"),
        code: "fixture-code",
        client_id: "synthetic-client",
      });
      state.callback = globalThis
        .fetch(redirect)
        .then((response) => response.text())
        .catch(() => "");
      await state.callback;
    },
  };
  const backend = await createChatGPTAccountBackend(options);
  return { profile, lineage, home, file, state, operation, protection, options, backend };
}

test("the installed account manager performs a real local OAuth flow, stores encrypted lineage-bound credentials and survives reopening", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.backend.list(f.operation()), []);
  await f.backend.signIn(undefined, f.operation());
  assert.equal(f.state.opens, 1);
  const [account] = await f.backend.list(f.operation());
  assert.equal(account.connected, true);
  assert.equal(account.inUse, true);
  assert.equal(account.subject, "synthetic-subject");
  const raw = await readFile(f.file, "utf8");
  assert.ok(!raw.includes("synthetic-access"));
  assert.equal((await stat(f.home)).mode & 0o777, 0o700);
  assert.equal((await stat(f.file)).mode & 0o777, 0o600);
  const protectedRecord = JSON.parse(await f.protection.open(JSON.parse(raw).encrypted));
  assert.equal(protectedRecord.lineage, f.lineage);
  assert.equal(JSON.parse(protectedRecord.plaintext).accounts[0].accessToken, "synthetic-access");

  const restarted = await createChatGPTAccountBackend(f.options);
  assert.equal(
    await restarted.accessToken(account.id, account, undefined, f.operation()),
    "synthetic-access",
  );
  await restarted.useAccount(account.id, f.operation());
  await restarted.signOut(account.id, f.operation());
  assert.equal((await restarted.list(f.operation()))[0].connected, false);
  await assert.rejects(restarted.accessToken(account.id, account, undefined, f.operation()), {
    code: "ACCOUNT_REAUTH_REQUIRED",
  });

  const otherLineage = randomUUID();
  const another = await createChatGPTAccountBackend({ ...f.options, lineage: otherLineage });
  assert.deepEqual(await another.list(f.operation()), []);
  await copyFile(
    f.file,
    join(f.profile, "host-accounts", "chatgpt", otherLineage, "openai-oauth.json"),
  );
  await assert.rejects(another.list(f.operation()), /Unable to unlock/);
});

test("revocation during asynchronous encryption prevents account mutation, including sign-in completion", async (t) => {
  const f = await fixture(t);
  const reached = deferred(),
    resume = deferred();
  f.state.onSeal = () => {
    reached.resolve();
    return resume.promise;
  };
  const signIn = f.backend.signIn(undefined, f.operation());
  await reached.promise;
  f.state.granted = false;
  resume.resolve();
  await assert.rejects(signIn, /revoked/);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });

  f.state.granted = true;
  f.state.onSeal = undefined;
  await f.backend.signIn(undefined, f.operation());
  const [account] = await f.backend.list(f.operation());
  const old = await readFile(f.file, "utf8");
  f.state.onSeal = async () => {
    f.state.granted = false;
  };
  await assert.rejects(f.backend.signOut(account.id, f.operation()), /revoked/);
  assert.equal(await readFile(f.file, "utf8"), old);
});

test("revocation while preparing the browser sign-in prevents launch and host registration", async (t) => {
  const f = await fixture(t);
  f.state.onDiscovery = async () => {
    f.state.granted = false;
  };
  await assert.rejects(f.backend.signIn(undefined, f.operation()), /revoked/);
  assert.equal(f.state.opens, 0);
  await assert.rejects(readFile(join(f.home, "openai-host.json")), { code: "ENOENT" });
});

test("an installed forced refresh cannot commit a rotated token after cancellation or revocation", async (t) => {
  const f = await fixture(t);
  await f.backend.signIn(undefined, f.operation());
  const [account] = await f.backend.list(f.operation());
  const original = await readFile(f.file, "utf8");
  for (const event of ["abort", "revoke"]) {
    const entered = deferred(),
      resume = deferred();
    f.state.refresh = async (signal) => {
      entered.resolve(signal);
      await resume.promise; // Deliberately ignores abort, as a remote service can.
      return Response.json({
        access_token: "synthetic-rotated",
        refresh_token: "synthetic-new-refresh",
        expires_in: 3600,
        scope: "chatgpt.tokens.use.direct",
      });
    };
    const pending = f.backend.accessToken(account.id, account, "synthetic-access", f.operation());
    const signal = await entered.promise;
    if (event === "abort") {
      f.state.controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.equal(signal.aborted, true);
    } else {
      f.state.granted = false;
      resume.resolve();
      await assert.rejects(pending, /revoked/);
    }
    resume.resolve();
    f.state.controller = new AbortController();
    f.state.granted = true;
    await delay(20);
    assert.equal(await readFile(f.file, "utf8"), original);
  }
  assert.equal(
    await f.backend.accessToken(account.id, account, undefined, f.operation()),
    "synthetic-access",
  );
});

test("plaintext, symlinked, non-private and noncanonical stores are refused", async (t) => {
  const f = await fixture(t);
  await assert.rejects(createChatGPTAccountBackend({ ...f.options, lineage: "../x" }), /Unsafe/);
  await assert.rejects(createChatGPTAccountBackend({ ...f.options, profile: "." }), /Unsafe/);
  const plain = join(f.profile, "plain.json");
  await writeFile(plain, "{}", { mode: 0o600 });
  await symlink(plain, f.file);
  await assert.rejects(f.backend.list(f.operation()), /Unsafe/);
  await rm(f.file);
  await writeFile(f.file, "{}", { mode: 0o600 });
  await assert.rejects(f.backend.list(f.operation()), /protected storage/);
  await rm(f.file);
  await writeFile(f.file, "{}", { mode: 0o644 });
  await assert.rejects(f.backend.list(f.operation()), /Unsafe/);
  const nonPrivate = join(f.profile, "bad-profile");
  await mkdir(nonPrivate, { mode: 0o755 });
  await assert.rejects(
    createChatGPTAccountBackend({ ...f.options, profile: nonPrivate }),
    /Unsafe/,
  );
});
