// What Google's and Microsoft's accounts share (google.ts, microsoft.ts): the saved record of an account, the permissions it was
// granted, and the access tokens made from its refresh token, one account at a time. Tokens are never logged or put in an error.

/** The part of a token store (router-key-store.ts, createAccountTokenStore) the accounts use. */
export interface TokenStore {
  getKey(id: string): Promise<string | null>;
  setKey(id: string, value: string): Promise<void>;
  removeKey(id: string): Promise<void>;
  list(): Promise<string[]>;
}

/** What is kept for an account: its refresh token, the address it shows, and the permissions that sign-in was granted (short names). */
export type Saved = { refreshToken: string; email: string; scope: string[] };

// Kept base64url-encoded: the key store takes printable ASCII only, and an address may not be.
export const encode = (saved: Saved) => Buffer.from(JSON.stringify(saved)).toString("base64url");
/** A record from the store. One saved before permissions were kept (the first Gmail sign-in) has the scope `fallback` says. */
export function decode(value: string | null, fallback: string[]): Saved | null {
  if (!value) return null;
  try {
    const saved = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof saved?.refreshToken !== "string" || typeof saved?.email !== "string") return null;
    const scope =
      Array.isArray(saved.scope) && saved.scope.every((s: unknown) => typeof s === "string")
        ? (saved.scope as string[])
        : fallback;
    return { refreshToken: saved.refreshToken, email: saved.email, scope };
  } catch {
    return null;
  }
}

/** The permissions in a grant, as short lower-case names: "calendar.events", "mail.readwrite". Each provider's own prefixes are dropped. */
export function scopeNames(scopes: string | string[] | null | undefined): string[] {
  const list = Array.isArray(scopes) ? scopes : String(scopes ?? "").split(/[\s,]+/);
  const names = list
    .map((scope) =>
      scope
        .trim()
        .toLowerCase()
        .replace(/^https:\/\/www\.googleapis\.com\/auth\//, "")
        .replace(/^https:\/\/graph\.microsoft\.com\//, "")
        .replace(/^userinfo\.email$/, "email")
        .replace(/^userinfo\.profile$/, "profile"),
    )
    .filter(Boolean);
  return [...new Set(names)];
}

/** Permissions that only say who signed in; they don't decide whether a grant is wider than another. */
const IDENTITY = new Set(["openid", "email", "profile", "offline_access", "user.read"]);

/** Permissions JAI once asked for and no longer uses (notes, dropped): a grant without them is no narrower. */
const RETIRED = new Set(["notes.readwrite", "shortnotes.readwrite"]);

/** Whether `next` gives everything `old` did. `implied` names permissions another one includes (gmail.modify includes gmail.readonly). */
export function covers(next: string[], old: string[], implied: Record<string, string[]> = {}) {
  const have = new Set(next);
  const has = (scope: string) => have.has(scope) || (implied[scope] ?? []).some((s) => have.has(s));
  return old.filter((scope) => !IDENTITY.has(scope) && !RETIRED.has(scope)).every(has);
}

/** The claims of a sign-in's id token. It comes straight from the provider's token endpoint over TLS, so its signature isn't checked. */
export function idTokenClaims(idToken: unknown): Record<string, unknown> {
  try {
    const payload = JSON.parse(
      Buffer.from(String(idToken ?? "").split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    return payload && typeof payload === "object" ? payload : {};
  } catch {
    return {};
  }
}

/** Thrown when the provider no longer accepts the saved account: the person has to sign in again. */
export class AccountReconnectError extends Error {
  constructor(label = "The account") {
    super(`${label} needs you to connect again.`);
    this.name = "AccountReconnectError";
  }
}

/** A response's JSON; {} for one that isn't. */
export async function responseJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

/** A form posted to a token endpoint. */
export async function tokenRequest(
  request: typeof globalThis.fetch,
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
) {
  const response = await request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal,
  });
  return { ok: response.ok, body: await responseJson(response) };
}

export type AccountRequest = {
  signal?: AbortSignal;
  /** A host-approved request rechecks its live authority at the actual provider dispatch. */
  check?: () => void;
  /** Sent as JSON. */
  body?: unknown;
  ifMatch?: string;
  headers?: Record<string, string>;
};

export type Refreshed = {
  accessToken: string;
  /** Seconds. */
  expiresIn: number;
  /** A replacement refresh token, when the provider gives one on each use (Microsoft does). */
  refreshToken?: string;
};

export interface SessionOptions {
  store: TokenStore;
  now?: () => number;
  /** The sentence's subject for a failure: "Google", "Microsoft". */
  label: string;
  /** What a record saved before permissions were kept was granted. */
  fallbackScope: string[];
  /** Trades a refresh token for an access token. Throws AccountReconnectError when the provider has dropped the grant. */
  refresh(saved: Saved, signal?: AbortSignal): Promise<Refreshed>;
}

type Cached = { token: string; expires: number; refreshToken: string };

/** Access tokens of the accounts in a store: refreshed on demand, kept until a minute before they expire, one refresh at a time per account. */
export function createSessions({
  store,
  now = Date.now,
  label,
  fallbackScope,
  refresh,
}: SessionOptions) {
  const cached = new Map<string, Cached>();
  // The refresh token the provider refused, so a sign-in that replaced it makes the account usable again.
  const refused = new Map<string, string>();
  const refreshing = new Map<string, Promise<string>>();

  const read = async (id: string) => decode(await store.getKey(id), fallbackScope);

  async function renew(
    id: string,
    saved: Saved,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<string> {
    let got: Refreshed;
    try {
      check?.();
      got = await refresh(saved, signal);
      check?.();
    } catch (error) {
      if (error instanceof AccountReconnectError) refused.set(id, saved.refreshToken);
      throw error;
    }
    let refreshToken = saved.refreshToken;
    if (got.refreshToken && got.refreshToken !== saved.refreshToken) {
      // The new refresh token is saved before the access token is handed out, and only over the record it came from: a sign-in made
      // meanwhile has the newer one.
      const current = await read(id);
      if (current?.refreshToken === saved.refreshToken) {
        check?.();
        await store.setKey(id, encode({ ...current, refreshToken: got.refreshToken }));
      }
      refreshToken = got.refreshToken;
    }
    check?.();
    const seconds = got.expiresIn > 0 ? got.expiresIn : 3600;
    cached.set(id, {
      token: got.accessToken,
      expires: now() + seconds * 1000 - 60_000,
      refreshToken,
    });
    return got.accessToken;
  }

  /** Whether the account can be used or the provider has dropped it. Null for an account that isn't saved. */
  async function state(
    id: string,
  ): Promise<{ saved: Saved; state: "connected" | "reconnect" } | null> {
    const saved = await read(id);
    if (!saved) return null;
    return { saved, state: refused.get(id) === saved.refreshToken ? "reconnect" : "connected" };
  }

  /** A current access token, refreshed on demand. */
  async function accessToken(
    id: string,
    signal?: AbortSignal,
    check?: () => void,
  ): Promise<string> {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    check?.();
    const saved = await read(id);
    check?.();
    if (!saved) throw new Error(`${label} account isn't connected.`);
    if (refused.get(id) === saved.refreshToken) throw new AccountReconnectError(label);
    const hit = cached.get(id);
    if (hit && hit.refreshToken === saved.refreshToken && hit.expires > now()) return hit.token;
    let running = refreshing.get(id);
    if (!running) {
      running = renew(id, saved, signal, check).finally(() => refreshing.delete(id));
      refreshing.set(id, running);
    }
    const token = await running;
    check?.();
    return token;
  }

  return {
    read,
    state,
    accessToken,
    /** The saved accounts whose id starts with `prefix`. A record that can't be read is left out. */
    async list(prefix: string) {
      const ids = (await store.list()).filter((id) => id.startsWith(prefix));
      const found = await Promise.all(
        ids.map(async (id) => {
          const account = await state(id).catch(() => null);
          return account && { id, ...account };
        }),
      );
      return found.filter((account) => account !== null);
    },
    /**
     * A request as the account through `api`, the provider's guarded fetch. A 401 drops the cached token and tries once more (the
     * provider refused it, so nothing was done).
     */
    async send(
      api: typeof globalThis.fetch,
      id: string,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      { signal, body, ifMatch, headers, check }: AccountRequest = {},
    ) {
      for (let attempt = 0; ; attempt++) {
        const token = await accessToken(id, signal, check);
        check?.();
        const init: RequestInit & { check?: () => void } = {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...headers,
            ...(ifMatch ? { "if-match": ifMatch } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
          check,
        };
        const response = await api(url, init);
        if (response.status === 401 && attempt === 0) {
          cached.delete(id);
          continue;
        }
        return { status: response.status, body: await responseJson(response) };
      }
    },
    /**
     * For an account being signed in again: the saved sign-in when it is wider than the new grant and still works, so it is the one
     * to keep; else null. Only a refresh that the provider refuses shows the old one dead.
     */
    async keptSignIn(
      id: string,
      granted: string[],
      implied: Record<string, string[]> | undefined,
      signal?: AbortSignal,
    ): Promise<Saved | null> {
      const existing = await state(id);
      if (!existing || covers(granted, existing.saved.scope, implied)) return null;
      if (existing.state !== "connected") return null;
      const works = await accessToken(id, signal).then(
        () => true,
        (error) => !(error instanceof AccountReconnectError),
      );
      return works ? existing.saved : null;
    },
    /** The account has just signed in: its new access token is kept, and a refusal of the old refresh token no longer counts. */
    adopt(id: string, saved: Saved, accessToken: string, expiresIn: number) {
      refused.delete(id);
      const seconds = expiresIn > 0 ? expiresIn : 3600;
      cached.set(id, {
        token: accessToken,
        expires: now() + seconds * 1000 - 60_000,
        refreshToken: saved.refreshToken,
      });
    },
    forget(id: string) {
      cached.delete(id);
      refused.delete(id);
    },
  };
}
export type Sessions = ReturnType<typeof createSessions>;
