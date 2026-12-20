import { createPublicKey, randomUUID, verify } from "node:crypto";
import type { webcrypto } from "node:crypto";
import { join } from "node:path";
import * as fs from "node:fs/promises";
import type { CodedError } from "@jai/plugin-api/contracts";
type Fetch = typeof globalThis.fetch;
import { abortable, abortError, checkAbort, loopbackRedirect, random } from "./oauth-loopback.ts";

export interface ChatGPTAccountsOptions {
  /** The folder that holds openai-oauth.json. */
  home?: string;
  /** Application identity shown by dynamic ChatGPT sign-in. */
  applicationName?: string;
  fetch?: Fetch;
  /** Opens the sign-in page in the user's browser. */
  openExternal?: (url: string) => unknown;
  now?: () => number;
  /**
   * Checks the signature of the ID token against the signing key OpenAI published. The default is Node's `verify`; a host without it
   * (the phone, which has only `crypto.subtle`) passes its own. Answers false, or throws, for a signature that does not match.
   */
  verifySignature?: (check: SignatureCheck) => boolean | Promise<boolean>;
  /** Installed hosts check private storage paths before opening or committing records. */
  validatePath?: (path: string) => Promise<void>;
  readPrivateFile?: (path: string) => Promise<string>;
  /** Host-provided OS protection for the full OAuth record. Mobile persists its virtual files in native protected storage. */
  protection?: {
    seal(plaintext: string): Promise<string>;
    open(ciphertext: string): Promise<string>;
  };
}

/** What `verifySignature` is asked: the signed text (`header.payload`), its signature, and the key (a JWK) and algorithm that signed it. */
export interface SignatureCheck {
  alg: "RS256" | "ES256";
  key: webcrypto.JsonWebKey;
  data: Uint8Array;
  signature: Uint8Array;
}

/** Node's own check: RSASSA-PKCS1-v1_5 or ECDSA over SHA-256, the ECDSA signature in the JWS form (r and s joined). */
const nodeVerifySignature = ({ alg, key, data, signature }: SignatureCheck): boolean =>
  verify(
    "sha256",
    data,
    {
      key: createPublicKey({ key, format: "jwk" }),
      ...(alg === "ES256" ? { dsaEncoding: "ieee-p1363" as const } : {}),
    },
    signature,
  );

/** An account as saved in openai-oauth.json. */
export interface SavedChatGPTAccount {
  /** The OpenAI client registration id. */
  id: string;
  subject: string;
  label: string;
  email?: string | null;
  revision?: number;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  scopes: string[];
  expiresAt: number;
  earliestRefreshAt?: number;
  signedOut?: { at: number; why: string };
  limits?: { probe?: unknown; [key: string]: unknown }[];
}

interface ChatGPTStore {
  accounts: SavedChatGPTAccount[];
  revision: number;
  preferred: string | null;
  active: string | null;
}

/** What listing an account shows: who it is and whether it can run turns, never the credentials. */
export interface ChatGPTAccountSummary {
  id: string;
  subject: string;
  revision: number;
  email: string | null;
  label: string;
  connected: boolean;
  needsConsent: boolean;
  canSignOut: boolean;
  signInAvailable: boolean;
  /** Set by list(): the one account turns run on. It changes only when the user picks another, or removes this one. */
  inUse?: boolean;
}

/** The provider metadata, as far as `metadata()` has checked it. */
interface OpenIDMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  revocation_endpoint?: string;
}

interface SigningKey extends webcrypto.JsonWebKey {
  kid?: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  earliest_refresh_at?: number | null;
  error?: string;
}

/** The claims of an ID token whose signature, issuer, audience, subject and expiry were checked. */
interface IdTokenPayload {
  iss: string;
  aud: string | string[];
  sub: string;
  exp: number;
  nbf?: number;
  nonce?: string;
  email?: unknown;
}

/** The installed host supplies a live authorization fence. Preview hosts may omit it. */
interface AccountFence {
  signal?: AbortSignal;
  check?: () => void;
}
function guard(fence?: AccountFence): void {
  checkAbort(fence?.signal);
  fence?.check?.();
}

function reauthenticate(message: string, installed = true): CodedError {
  const error: CodedError = new Error(message);
  if (installed) error.code = "ACCOUNT_REAUTH_REQUIRED";
  return error;
}

const ISSUER = "https://auth.openai.com",
  RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export function createChatGPTAccounts({
  home,
  applicationName = "JAI",
  fetch: request = globalThis.fetch,
  openExternal,
  now = Date.now,
  verifySignature = nodeVerifySignature,
  protection,
  validatePath,
  readPrivateFile,
}: ChatGPTAccountsOptions = {}) {
  if (!home) throw new Error("createChatGPTAccounts needs the folder that holds openai-oauth.json");
  const file = join(home, "openai-oauth.json"),
    hostFile = join(home, "openai-host.json"),
    lock = join(home, ".openai-oauth.lock");
  let discovery: OpenIDMetadata | undefined;
  // The parsed JSON is of unknown shape; each caller checks what it uses.
  async function readJSON(path: string, fallback?: unknown): Promise<any> {
    try {
      await validatePath?.(path);
      return JSON.parse(
        readPrivateFile ? await readPrivateFile(path) : await fs.readFile(path, "utf8"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      if (error instanceof SyntaxError)
        throw new SyntaxError("JAI could not read the ChatGPT sign-in file.");
      throw error;
    }
  }
  function validateStore(v: any): ChatGPTStore {
    if (
      !v ||
      !Array.isArray(v.accounts) ||
      !Number.isSafeInteger(v.revision) ||
      !v.accounts.every(
        (a) =>
          a &&
          typeof a.id === "string" &&
          typeof a.subject === "string" &&
          typeof a.label === "string" &&
          Number.isFinite(a.expiresAt) &&
          Array.isArray(a.scopes) &&
          a.scopes.every((s) => typeof s === "string"),
      )
    )
      throw new Error(
        "JAI’s OpenAI connection file is unreadable. Restore it before signing in again.",
      );
    return v;
  }
  const emptyStore = (): ChatGPTStore => ({
    accounts: [],
    revision: 0,
    preferred: null,
    active: null,
  });
  const encrypted = (v: any): v is { version: 1; encrypted: string } =>
    v?.version === 1 && typeof v.encrypted === "string";
  async function decode(value: unknown): Promise<ChatGPTStore> {
    if (!encrypted(value)) {
      if (protection)
        throw new Error("The ChatGPT sign-in must be moved to protected storage before use.");
      return validateStore(value);
    }
    if (!protection)
      throw new Error("Protected ChatGPT sign-in requires the JAI app's secure storage.");
    try {
      return validateStore(JSON.parse(await protection.open(value.encrypted)));
    } catch {
      throw new Error("Unable to unlock the ChatGPT sign-in. Unlock secure storage and retry.");
    }
  }
  async function read(): Promise<ChatGPTStore> {
    const v = await readJSON(file, null);
    return v === null ? emptyStore() : decode(v);
  }
  async function write(path: string, value: unknown, fence?: AccountFence): Promise<void> {
    guard(fence);
    const temp = `${path}.${randomUUID()}.tmp`;
    let text = JSON.stringify(value);
    if (path === file && protection) {
      const ciphertext = await protection.seal(text);
      if (!ciphertext || (await protection.open(ciphertext)) !== text)
        throw new Error("Protected ChatGPT sign-in could not be verified.");
      text = JSON.stringify({ version: 1, encrypted: ciphertext });
    }
    try {
      await validatePath?.(path);
      guard(fence);
      await fs.writeFile(temp, text, { mode: 0o600, flag: "wx" });
      await validatePath?.(path);
      guard(fence);
      await fs.rename(temp, path);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  async function locked<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await validatePath?.(file);
    checkAbort(signal);
    await fs.mkdir(home!, { recursive: true, mode: 0o700 });
    const id = randomUUID(),
      until = Date.now() + 45000;
    for (;;) {
      await validatePath?.(file);
      checkAbort(signal);
      try {
        await fs.mkdir(lock, { mode: 0o700 });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      let dead = false;
      try {
        const owner = await readJSON(join(lock, "owner.json"), null);
        if (Number.isInteger(owner?.pid) && owner.pid > 0) {
          try {
            process.kill(owner.pid, 0);
          } catch (e) {
            dead = (e as NodeJS.ErrnoException).code === "ESRCH";
          }
        } else if (!owner) dead = Date.now() - (await fs.stat(lock)).mtimeMs > 30000;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
        try {
          dead = Date.now() - (await fs.stat(lock)).mtimeMs > 30000;
        } catch {}
      }
      if (dead) {
        const stale = `${lock}.${id}`;
        try {
          await fs.rename(lock, stale);
          await fs.rm(stale, { recursive: true, force: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
      if (Date.now() > until) throw new Error("Another JAI is updating this sign-in. Try again.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      await validatePath?.(join(lock, "owner.json"));
      await fs.writeFile(join(lock, "owner.json"), JSON.stringify({ id, pid: process.pid }), {
        mode: 0o600,
        flag: "wx",
      });
      return await fn();
    } finally {
      try {
        if ((await readJSON(join(lock, "owner.json"), null))?.id === id)
          await fs.rm(lock, { recursive: true, force: true });
      } catch {}
    }
  }
  /** Migrate a pre-protection account file while holding the same lock used for token updates.
   * Keep the old file intact if encryption or its verification fails. Reads fail closed until migration succeeds.
   */
  async function secureStore(): Promise<void> {
    if (!protection) return;
    await locked(async () => {
      const saved = await readJSON(file, null);
      if (saved === null) return;
      if (encrypted(saved)) {
        await decode(saved);
        return;
      }
      await write(file, validateStore(saved));
    });
  }
  async function metadata(signal?: AbortSignal, check?: () => void): Promise<OpenIDMetadata> {
    guard({ signal, check });
    if (discovery) return discovery;
    const deadline = AbortSignal.timeout(15_000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await abortable(
      request(`${ISSUER}/.well-known/openid-configuration`, {
        redirect: "error",
        signal: bounded,
      }),
      bounded,
    );
    if (!response.ok) throw new Error("Cannot reach OpenAI sign-in. Try again.");
    const d = (await abortable(response.json(), bounded)) as OpenIDMetadata;
    guard({ signal: bounded, check });
    if (d.issuer !== ISSUER) throw new Error("OpenAI sign-in returned an unexpected issuer.");
    for (const key of [
      "authorization_endpoint",
      "token_endpoint",
      "jwks_uri",
      "revocation_endpoint",
    ]) {
      if (key === "revocation_endpoint" && !d[key]) continue;
      let u;
      try {
        u = new URL(d[key]);
      } catch {
        throw new Error("OpenAI sign-in returned incomplete metadata.");
      }
      if (u.origin !== ISSUER || u.username || u.password)
        throw new Error("OpenAI sign-in returned an unexpected endpoint.");
    }
    return (discovery = d);
  }
  async function tokenRequest(
    fields: Record<string, string>,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<TokenResponse> {
    const deadline = AbortSignal.timeout(15_000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const d = await metadata(bounded, check);
    guard({ signal: bounded, check });
    const response = await abortable(
      request(d.token_endpoint, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
        signal: bounded,
      }),
      bounded,
    );
    const value = (await abortable(
      response.json().catch(() => {
        throw new Error("OpenAI returned an unreadable sign-in response.");
      }),
      bounded,
    )) as TokenResponse;
    guard({ signal: bounded, check });
    if (!response.ok) {
      const e: CodedError = new Error("ChatGPT sign-in needs to be renewed.");
      e.code = value.error;
      throw e;
    }
    return value;
  }
  async function identity(
    token: string,
    audience: string,
    nonce?: string,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<IdTokenPayload> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) throw 0;
      const header = JSON.parse(Buffer.from(parts[0], "base64url") as unknown as string),
        payload = JSON.parse(Buffer.from(parts[1], "base64url") as unknown as string);
      if (!["RS256", "ES256"].includes(header.alg) || !header.kid) throw 0;
      const deadline = AbortSignal.timeout(15_000);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const endpoint = (await metadata(bounded, check)).jwks_uri;
      guard({ signal: bounded, check });
      const response = await abortable(
        request(endpoint, {
          redirect: "error",
          signal: bounded,
        }),
        bounded,
      );
      if (!response.ok) throw 0;
      const keys = ((await abortable(response.json(), bounded)) as { keys: SigningKey[] }).keys,
        key = keys.find(
          (k) =>
            k.kid === header.kid &&
            k.kty === (header.alg === "RS256" ? "RSA" : "EC") &&
            (!k.alg || k.alg === header.alg) &&
            (!k.use || k.use === "sig"),
        );
      if (
        !key ||
        !(await abortable(
          Promise.resolve(
            verifySignature({
              alg: header.alg,
              key,
              data: Buffer.from(`${parts[0]}.${parts[1]}`),
              signature: Buffer.from(parts[2], "base64url"),
            }),
          ),
          bounded,
        ))
      )
        throw 0;
      guard({ signal: bounded, check });
      const t = now() / 1000;
      if (
        payload.iss !== ISSUER ||
        !(
          payload.aud === audience ||
          (Array.isArray(payload.aud) && payload.aud.includes(audience))
        ) ||
        typeof payload.sub !== "string" ||
        !payload.sub ||
        typeof payload.exp !== "number" ||
        payload.exp <= t ||
        (payload.nbf !== undefined && payload.nbf > t) ||
        (nonce !== undefined && payload.nonce !== nonce)
      )
        throw 0;
      return payload;
    } catch {
      guard({ signal, check });
      throw new Error("OpenAI identity validation failed. Sign in again.");
    }
  }
  function credentials(
    t: TokenResponse,
    a: SavedChatGPTAccount,
  ): SavedChatGPTAccount & { accessToken: string } {
    if (
      typeof t.access_token !== "string" ||
      !t.access_token ||
      !Number.isFinite(t.expires_in) ||
      t.expires_in! <= 0 ||
      (t.token_type ?? "bearer").toLowerCase() !== "bearer"
    )
      throw new Error("OpenAI returned incomplete credentials.");
    return {
      ...a,
      accessToken: t.access_token,
      refreshToken: t.refresh_token ?? a.refreshToken,
      idToken: t.id_token ?? a.idToken,
      scopes: typeof t.scope === "string" ? t.scope.trim().split(/\s+/) : a.scopes,
      expiresAt: now() + t.expires_in! * 1000,
      earliestRefreshAt: t.earliest_refresh_at == null ? undefined : t.earliest_refresh_at * 1000,
      signedOut: undefined,
    };
  }
  const hasTokens = (a: SavedChatGPTAccount) =>
    Boolean(a.accessToken && (a.refreshToken || a.expiresAt > now()));
  const safe = (a: SavedChatGPTAccount): ChatGPTAccountSummary => ({
    id: a.id,
    subject: a.subject,
    revision: a.revision ?? 0,
    email: a.email ?? null,
    label: a.label,
    connected: hasTokens(a) && a.scopes.includes("chatgpt.tokens.use.direct"),
    needsConsent: hasTokens(a) && !a.scopes.includes("chatgpt.tokens.use.direct"),
    canSignOut: Boolean(a.accessToken || a.refreshToken || a.idToken),
    signInAvailable: true,
  });
  async function list(fence?: AccountFence): Promise<ChatGPTAccountSummary[]> {
    guard(fence);
    const saved = await read(),
      // A file from before this choice may name an account it no longer holds: the first one stands in.
      used = saved.accounts.find((a) => a.id === saved.active) ?? saved.accounts[0];
    guard(fence);
    return saved.accounts.map((a) => ({ ...safe(a), inUse: a === used }));
  }
  /** Picks the account every turn runs on from now. */
  async function useAccount(id: string, fence?: AccountFence): Promise<void> {
    guard(fence);
    return locked(async () => {
      guard(fence);
      const saved = await read();
      if (!saved.accounts.some((a) => a.id === id))
        throw new Error("This OpenAI account is no longer saved.");
      saved.active = id;
      await write(file, saved, fence);
    }, fence?.signal);
  }
  /**
   * The token to send a request with. `rejected` is the token a request was just refused with (HTTP 401). When the saved token
   * is that one, a refresh token is saved, and OpenAI's `earliestRefreshAt` is present and has passed, it is renewed now even
   * though the usual rule would still use it: a forced renewal. Nothing else forces one: before that time, with no such time
   * saved, or with no refresh token, the same token comes back and nothing is renewed. A forced renewal is best effort: if its
   * token request fails for any reason (the network, a 5xx, OpenAI refusing the refresh token with any code), the same token
   * comes back and nothing is written, so no sign-out, no new revision. The caller's stop does not cut that renewal, whose
   * requests have their own deadlines, so a rotated refresh token is stored; the stop ends the caller at once, though, and the
   * renewal finishes by itself and then releases the lock. A fault in an answer that did arrive (the signing keys could not be
   * fetched, incomplete credentials, another account) still throws, and an answer without plan access is written first, as in
   * any renewal. A renewal the usual rule makes, a token over or within a minute of its end,
   * is unchanged by `rejected`, including its sign-out. A different saved token, renewed since by another turn or process, is
   * checked as usual and returned. An installed host supplies a live authorization check: its forced renewal is cancelled and
   * cannot commit after the caller stops or loses permission, even if the provider already rotated the token.
   */
  async function accessToken(
    id: string,
    expected: { subject: string; revision: number },
    signal?: AbortSignal,
    { rejected, check }: { rejected?: string; check?: () => void } = {},
  ): Promise<string> {
    if (!id || !expected?.subject || !Number.isSafeInteger(expected.revision))
      throw new Error("An exact ChatGPT account, subject and revision are required.");
    const fence = { signal, check };
    guard(fence);
    const work = locked(async () => {
      guard(fence);
      const saved = await read(),
        a = saved.accounts.find((x) => x.id === id);
      guard(fence);
      if (
        !a ||
        a.subject !== expected.subject ||
        (a.revision ?? 0) !== expected.revision ||
        !hasTokens(a) ||
        !a.scopes.includes("chatgpt.tokens.use.direct")
      )
        throw reauthenticate(
          "Connect the selected ChatGPT account and authorize plan usage.",
          Boolean(check),
        );
      const usable =
        a.expiresAt > now() + 60000 || (a.earliestRefreshAt! > now() && a.expiresAt > now());
      const forced =
        usable &&
        rejected !== undefined &&
        a.accessToken === rejected &&
        Boolean(a.refreshToken) &&
        Number.isFinite(a.earliestRefreshAt) &&
        a.earliestRefreshAt! <= now();
      if (usable && !forced) return a.accessToken!;
      if (!a.refreshToken)
        throw reauthenticate("ChatGPT sign-in expired. Connect again.", Boolean(check));
      const reach = forced && !check ? undefined : signal;
      const renewalFence = { signal: reach, check };
      try {
        let t: TokenResponse;
        try {
          guard(renewalFence);
          t = await tokenRequest(
            {
              grant_type: "refresh_token",
              client_id: a.id,
              refresh_token: a.refreshToken,
              resource: RESOURCE,
            },
            reach,
            check,
          );
        } catch (e) {
          if (!forced) throw e;
          guard(fence);
          return a.accessToken!;
        }
        guard(renewalFence);
        if (
          t.id_token &&
          (await identity(t.id_token, a.id, undefined, reach, check)).sub !== a.subject
        )
          throw new Error("OpenAI returned a different account during refresh.");
        guard(renewalFence);
        const updated = credentials(t, a);
        saved.accounts[saved.accounts.indexOf(a)] = updated;
        await write(file, saved, renewalFence);
        guard(fence);
        if (!updated.scopes.includes("chatgpt.tokens.use.direct"))
          throw reauthenticate("ChatGPT plan access was not granted.", Boolean(check));
        return updated.accessToken;
      } catch (e) {
        if (check) guard(fence);
        if (
          [
            "invalid_grant",
            "invalid_refresh_token",
            "token_expired",
            "refresh_token_expired",
            "refresh_token_invalidated",
            "refresh_token_reused",
          ].includes((e as CodedError).code!)
        ) {
          delete a.accessToken;
          delete a.refreshToken;
          delete a.idToken;
          a.revision = (a.revision ?? 0) + 1;
          a.signedOut = { at: now(), why: "OpenAI would not renew the sign-in." };
          await write(file, saved, renewalFence);
          if (check) throw reauthenticate("ChatGPT sign-in needs to be renewed.");
        }
        throw e;
      }
    }, signal);
    // A forced renewal is not cut by the caller's stop, so the caller must not wait for it either: the work runs on by itself
    // (storing a rotated refresh token, releasing the lock) and the caller ends on its own signal. The work's later failure is
    // handled here, so it is never an unhandled rejection.
    if ((rejected === undefined && !check) || !signal) return work;
    return new Promise<string>((resolve, reject) => {
      const stop = () => reject(abortError());
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }
  async function signOutAccount(
    id: string,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<void> {
    const fence = { signal, check };
    guard(fence);
    if (typeof id !== "string" || !id.length)
      throw new Error("Choose an OpenAI account to sign out.");
    return locked(async () => {
      guard(fence);
      const saved = await read(),
        account = saved.accounts.find((item) => item.id === id);
      if (!account) throw new Error("This OpenAI account is no longer saved.");
      delete account.accessToken;
      delete account.refreshToken;
      delete account.idToken;
      account.revision = (account.revision ?? 0) + 1;
      saved.revision++;
      account.signedOut = { at: now(), why: "Signed out." };
      await write(file, saved, fence);
    }, signal);
  }
  async function removeAccount(
    id: string,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<void> {
    const fence = { signal, check };
    guard(fence);
    if (typeof id !== "string" || !id.length)
      throw new Error("Choose an OpenAI account to remove.");
    return locked(async () => {
      guard(fence);
      const saved = await read();
      const account = saved.accounts.find((item) => item.id === id);
      if (!account) throw new Error("This OpenAI account is no longer saved.");
      saved.accounts = saved.accounts.filter((item) => item !== account);
      const next = saved.accounts[0]?.id ?? null;
      if (saved.preferred === id) saved.preferred = next;
      if (saved.active === id) saved.active = next;
      saved.revision = Math.max(saved.revision, account.revision ?? 0) + 1;
      await write(file, saved, fence);
    }, signal);
  }
  async function signIn(
    accountId?: string,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<ChatGPTAccountSummary> {
    const fence = { signal, check };
    guard(fence);
    if (typeof openExternal !== "function") throw new Error("Opening the browser is unavailable.");
    const saved = await read(),
      account = accountId ? saved.accounts.find((a) => a.id === accountId) : undefined;
    if (accountId && !account) throw new Error("No such saved ChatGPT account.");
    guard(fence);
    await metadata(signal, check);
    guard(fence);
    const host = await locked(async () => {
      guard(fence);
      const existing = await readJSON(hostFile, null);
      if (existing) {
        if (!/^urn:uuid:[a-f0-9-]{36}$/.test(existing.id))
          throw new Error("Invalid OpenAI host identifier.");
        return existing.id;
      }
      const id = `urn:uuid:${randomUUID()}`;
      await write(hostFile, { id }, fence);
      return id;
    }, signal);
    const nonce = random();
    return loopbackRedirect<ChatGPTAccountSummary>({
      redirectHost: "127.0.0.1",
      path: "/auth/callback",
      openExternal: (url) => {
        guard(fence);
        return openExternal(url);
      },
      signal,
      mismatch: "OpenAI sign-in state did not match. Start again.",
      timedOut: "ChatGPT sign-in timed out. Try again.",
      donePage: (summary) =>
        summary.connected
          ? "ChatGPT connected. Return to JAI."
          : "ChatGPT identity saved. Return to JAI to authorize plan access.",
      failedPage: "ChatGPT sign-in failed. Return to JAI.",
      authorizeUrl({ redirect, state, challenge }) {
        const url = new URL(`${ISSUER}/api/accounts/authorize`);
        const fields: Record<string, string> = {
          client_id: account?.id ?? "dynamic_agent_client",
          ext_agent_host_id: host,
          response_type: "code",
          redirect_uri: redirect,
          scope: SCOPES,
          resource: RESOURCE,
          state,
          nonce,
          code_challenge_method: "S256",
          code_challenge: challenge,
        };
        if (!account) fields.agent_name_hint = applicationName;
        else if (account.idToken) fields.id_token_hint = account.idToken;
        if (account && !account.scopes.includes("chatgpt.tokens.use.direct"))
          fields.prompt = "consent";
        url.search = new URLSearchParams(fields).toString();
        return url.toString();
      },
      async complete({ query, verifier, redirect }, completionSignal) {
        const completionFence = { signal: completionSignal, check };
        guard(completionFence);
        if (query.has("error")) throw new Error("OpenAI authorization was declined.");
        const code = query.get("code"),
          issued = query.get("client_id") ?? account?.id;
        if (
          !code ||
          !issued ||
          issued === "dynamic_agent_client" ||
          !/^[a-zA-Z0-9_-]{1,160}$/.test(issued)
        )
          throw new Error("OpenAI registration did not complete. Start again.");
        if (account && issued !== account.id)
          throw new Error("OpenAI returned a different account registration.");
        const t = await tokenRequest(
          {
            grant_type: "authorization_code",
            client_id: issued,
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
            resource: RESOURCE,
          },
          completionSignal,
          check,
        );
        guard(completionFence);
        const who = await identity(t.id_token!, issued, nonce, completionSignal, check);
        guard(completionFence);
        if (account && who.sub !== account.subject)
          throw new Error("OpenAI returned a different account.");
        const record = credentials(t, {
          id: issued,
          subject: who.sub,
          label: "",
          email: typeof who.email === "string" ? who.email : undefined,
          expiresAt: 0,
          scopes: [],
        });
        await locked(async () => {
          guard(completionFence);
          const current = await read();
          if (current.revision !== saved.revision)
            throw new Error("The ChatGPT connection changed while signing in. Start again.");
          const previous = current.accounts.find((a) => a.id === issued);
          if (previous && previous.subject !== record.subject)
            throw new Error("This registration belongs to a different account.");
          if (
            previous &&
            hasTokens(previous) &&
            previous.scopes.includes("chatgpt.tokens.use.direct") &&
            !record.scopes.includes("chatgpt.tokens.use.direct")
          )
            throw new Error(
              "OpenAI did not grant plan access; the existing connection was retained.",
            );
          record.label =
            previous?.label ??
            `${record.email ?? "ChatGPT account"} · ${current.accounts.length + 1}`;
          record.revision = Math.max(previous?.revision ?? 0, current.revision) + 1;
          if (previous?.limits)
            record.limits = previous.limits.map(({ probe: _probe, ...limit }) => limit);
          if (previous) current.accounts[current.accounts.indexOf(previous)] = record;
          else current.accounts.push(record);
          current.preferred ??= issued;
          current.active ??= issued;
          current.revision++;
          await write(file, current, completionFence);
        }, completionSignal);
        return safe(record);
      },
    });
  }
  return { list, useAccount, accessToken, signIn, removeAccount, signOutAccount, secureStore };
}

export type ChatGPTAccounts = ReturnType<typeof createChatGPTAccounts>;
