/**
 * ChatGPT sign-in inside its own plugin, on `signIn.*`, `account.*` and `secrets.*`. The shipped entry does not use it yet. JAI only
 * listens on this Mac, asks the person and keeps the keys encrypted. Everything that makes a sign-in OpenAI's is checked here: the
 * issuer and its endpoints, the signed identity and its nonce, that the same account came back, and the scopes asked for.
 *
 * A sign-in is longer than one key may be, so it is kept in parts under new names, and one small key that points to them is written
 * last. A renewal changes the pass at OpenAI, so what it returns is held in memory until a call that may save it has done so.
 */
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import type { webcrypto } from "node:crypto";
import type {
  RuntimeContext,
  RuntimeMethod,
  RuntimeValue,
} from "../../../../packages/plugin-api/src/runtime.ts";

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const PLAN = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN}`;
const CLIENT = /^[a-zA-Z0-9_-]{1,160}$/;
const PART_BYTES = 16_384;
const DEADLINE_MS = 15_000;
const REFUSED = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export const SIGN_IN_HOST_METHODS = [
  "secrets.get",
  "secrets.set",
  "secrets.delete",
  "signIn.begin",
  "signIn.finish",
];

interface Saved {
  /** The client ID OpenAI gave this sign-in. It is also the account's name. */
  id: string;
  subject: string;
  label: string;
  email?: string;
  revision: number;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  scopes: string[];
  expiresAt: number;
  earliestRefreshAt?: number;
}
/** A first sign-in that has named its account and not finished saving it: what it was about to write. */
interface Unfinished {
  id: string;
  generation: number;
  parts: number;
}
interface Index {
  revision: number;
  active: string | null;
  ids: string[];
  unfinished: Unfinished[];
}
interface Metadata {
  issuer: string;
  token_endpoint: string;
  jwks_uri: string;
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
interface Claims {
  sub: string;
  email?: unknown;
}

const random = () => randomBytes(32).toString("base64url");
const coded = (message: string, code: string | undefined) =>
  Object.assign(new Error(message), { code });
const reauthenticate = (message: string) => coded(message, "ACCOUNT_REAUTH_REQUIRED");
/** A parser's own message can quote what was saved, and errors are logged. */
function saved<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("JAI could not read the saved ChatGPT sign-in.");
  }
}
const hasTokens = (a: Saved, now: number) =>
  Boolean(a.accessToken && (a.refreshToken || a.expiresAt > now));

/** Stops waiting when the signal ends. The work itself goes on. */
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * One per plugin process: what must outlive a call (one renewal at a time, a pass not yet saved) is kept here. `accounts` and
 * `methods` use the call they are given for every key they read or write.
 */
export function chatGPTSignIn({
  fetch: request = globalThis.fetch,
  now = Date.now,
  deadlineMs = DEADLINE_MS,
}: { fetch?: typeof globalThis.fetch; now?: () => number; deadlineMs?: number } = {}) {
  let discovery: Metadata | undefined;
  const tails = new Map<string, Promise<unknown>>();
  /** What a renewal returned and no call has saved yet. */
  const pending = new Map<string, Saved>();
  const renewals = new Map<string, Promise<void>>();
  /** Goes up when an account signs in or out, so a renewal that began before counts for nothing. */
  const epochs = new Map<string, number>();

  /** One at a time for each account, and for the list of them (""). */
  function serial<T>(key: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const work = (tails.get(key) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return run();
    });
    tails.set(
      key,
      work.catch(() => {}),
    );
    return abortable(work, signal);
  }

  // Keys.
  const read = async (
    { host }: RuntimeContext,
    key: string,
    account?: string,
  ): Promise<string | null> =>
    (await host.call("secrets.get", { key, ...(account ? { account } : {}) })) as string | null;
  const write = async (
    { host }: RuntimeContext,
    key: string,
    value: string,
    account?: string,
  ): Promise<void> => {
    await host.call("secrets.set", { key, value, ...(account ? { account } : {}) });
  };
  const readJSON = async <T>(context: RuntimeContext, key: string, account?: string) => {
    const text = await read(context, key, account);
    return text === null ? null : saved<T>(text);
  };
  const partName = (generation: number, part: number) => `sign-in/${generation}/${part}`;
  type Pointer = { generation: number; parts: number };
  async function load(context: RuntimeContext, id: string): Promise<Saved | null> {
    const pointer = await readJSON<Pointer>(context, "sign-in", id);
    if (!pointer) return null;
    let text = "";
    for (let part = 0; part < pointer.parts; part++) {
      const value = await read(context, partName(pointer.generation, part), id);
      if (value === null) return null;
      text += value;
    }
    return saved<Saved>(text);
  }
  /**
   * New parts under new names, then the pointer, then the old parts go. A stop leaves the old sign-in or the new one, whole.
   * `before` is told what is about to be written, ahead of the first key.
   */
  async function save(
    context: RuntimeContext,
    record: Saved,
    before?: (generation: number, parts: number) => Promise<void>,
  ): Promise<void> {
    const old = await readJSON<Pointer>(context, "sign-in", record.id);
    const generation = (old?.generation ?? 0) + 1;
    // ASCII only, so a character is a byte and no part is over the limit of one key.
    const text = JSON.stringify(record).replace(
      /[\u0080-\uffff]/g,
      (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
    );
    const parts = Math.ceil(text.length / PART_BYTES);
    await before?.(generation, parts);
    for (let part = 0; part < parts; part++)
      await write(
        context,
        partName(generation, part),
        text.slice(part * PART_BYTES, (part + 1) * PART_BYTES),
        record.id,
      );
    await write(context, "sign-in", JSON.stringify({ generation, parts }), record.id);
    // The new sign-in is saved. A part that stays behind is only unused, and goes with the account.
    for (let part = 0; part < (old?.parts ?? 0); part++)
      await context.host
        .call("secrets.delete", { key: partName(old!.generation, part), account: record.id })
        .catch(() => {});
  }
  const readIndex = async (context: RuntimeContext): Promise<Index> =>
    (await readJSON<Index>(context, "accounts")) ?? {
      revision: 0,
      active: null,
      ids: [],
      unfinished: [],
    };
  const writeIndex = (context: RuntimeContext, index: Index) =>
    write(context, "accounts", JSON.stringify(index));
  /** Saves what a renewal left in memory. Call it inside the account's turn. */
  async function flush(context: RuntimeContext, id: string): Promise<void> {
    const record = pending.get(id);
    if (!record) return;
    try {
      await save(context, record);
    } catch (error) {
      // A stopped call may no longer write: the pass stays for the next one. A refusal while the call runs means the person signed
      // the account out, and then it must not live on.
      if (!context.signal.aborted && (error as { code?: unknown }).code === "PERMISSION_DENIED")
        pending.delete(id);
      throw error;
    }
    if (pending.get(id) === record) pending.delete(id);
  }
  async function flushAll(context: RuntimeContext): Promise<void> {
    for (const id of pending.keys())
      await serial(id, context.signal, () => flush(context, id)).catch(() => {});
  }
  /**
   * Deletes what a stopped first sign-in left. It takes the turn a sign-in writes in, so one that still runs is never touched,
   * and it forgets the account only after its keys are gone, so a stop here is made good by a later call.
   */
  async function cleanUp(context: RuntimeContext): Promise<void> {
    if (!(await readIndex(context)).unfinished.length) return;
    await serial("", context.signal, async () => {
      const index = await readIndex(context);
      // The sign-in this waited for may have finished.
      if (!index.unfinished.length) return;
      for (const { id, generation, parts } of index.unfinished) {
        const pointer = await readJSON<Pointer>(context, "sign-in", id);
        const names = [
          ...Array.from({ length: parts }, (_, part) => partName(generation, part)),
          ...Array.from({ length: pointer?.parts ?? 0 }, (_, part) =>
            partName(pointer!.generation, part),
          ),
          "sign-in",
        ];
        for (const key of new Set(names))
          await context.host.call("secrets.delete", { key, account: id });
      }
      await writeIndex(context, { ...index, unfinished: [] });
    });
  }
  /**
   * The newest sign-in of an account, saved or not. Call it inside the account's turn. A renewal can end while the keys are read,
   * so `pending` is looked at again after them: the old pass must never start a second renewal.
   */
  async function current(context: RuntimeContext, id: string): Promise<Saved | null> {
    const saved = pending.get(id) ?? (await load(context, id));
    return pending.get(id) ?? saved;
  }
  const newest = (context: RuntimeContext, id: string) =>
    serial(id, context.signal, () => current(context, id));
  const forget = (id: string) => {
    epochs.set(id, (epochs.get(id) ?? 0) + 1);
    pending.delete(id);
  };

  // OpenAI.
  async function metadata(signal: AbortSignal): Promise<Metadata> {
    if (discovery) return discovery;
    const response = await request(`${ISSUER}/.well-known/openid-configuration`, {
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("Cannot reach OpenAI sign-in. Try again.");
    const found = (await response.json()) as Metadata & Record<string, string | undefined>;
    if (found.issuer !== ISSUER) throw new Error("OpenAI sign-in returned an unexpected issuer.");
    for (const key of [
      "authorization_endpoint",
      "token_endpoint",
      "jwks_uri",
      "revocation_endpoint",
    ]) {
      if (key === "revocation_endpoint" && !found[key]) continue;
      const url = URL.parse(found[key] ?? "");
      if (!url) throw new Error("OpenAI sign-in returned incomplete metadata.");
      if (url.origin !== ISSUER || url.username || url.password)
        throw new Error("OpenAI sign-in returned an unexpected endpoint.");
    }
    return (discovery = found);
  }
  async function tokenRequest(
    fields: Record<string, string>,
    signal: AbortSignal,
  ): Promise<TokenResponse> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
    const response = await request((await metadata(bounded)).token_endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
      signal: bounded,
    });
    const value = (await response.json().catch(() => {
      throw new Error("OpenAI returned an unreadable sign-in response.");
    })) as TokenResponse;
    if (!response.ok) throw coded("ChatGPT sign-in needs to be renewed.", value.error);
    return value;
  }
  async function identity(
    token: string,
    audience: string,
    signal: AbortSignal,
    nonce?: string,
  ): Promise<Claims> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) throw 0;
      const [header, payload] = parts
        .slice(0, 2)
        .map((part) => JSON.parse(Buffer.from(part, "base64url").toString()));
      if (!["RS256", "ES256"].includes(header.alg) || !header.kid) throw 0;
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      const response = await request((await metadata(bounded)).jwks_uri, {
        redirect: "error",
        signal: bounded,
      });
      if (!response.ok) throw 0;
      const { keys } = (await response.json()) as {
        keys: (webcrypto.JsonWebKey & { kid?: string })[];
      };
      const key = keys.find(
        (k) =>
          k.kid === header.kid &&
          k.kty === (header.alg === "RS256" ? "RSA" : "EC") &&
          (!k.alg || k.alg === header.alg) &&
          (!k.use || k.use === "sig"),
      );
      const signed = () =>
        verify(
          "sha256",
          Buffer.from(`${parts[0]}.${parts[1]}`),
          {
            key: createPublicKey({ key: key!, format: "jwk" }),
            ...(header.alg === "ES256" ? { dsaEncoding: "ieee-p1363" as const } : {}),
          },
          Buffer.from(parts[2], "base64url"),
        );
      const time = now() / 1000;
      if (
        !key ||
        !signed() ||
        payload.iss !== ISSUER ||
        !(Array.isArray(payload.aud) ? payload.aud.includes(audience) : payload.aud === audience) ||
        typeof payload.sub !== "string" ||
        !payload.sub ||
        typeof payload.exp !== "number" ||
        payload.exp <= time ||
        (payload.nbf !== undefined && payload.nbf > time) ||
        (nonce !== undefined && payload.nonce !== nonce)
      )
        throw 0;
      return payload;
    } catch {
      signal.throwIfAborted();
      throw new Error("OpenAI identity validation failed. Sign in again.");
    }
  }
  function credentials(t: TokenResponse, a: Saved): Saved {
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
    };
  }

  /**
   * Renews one account's pass, once however many calls wait. It has its own deadlines and no caller's stop, since OpenAI may have
   * changed the pass already. It writes nothing: a call that waits for it, or the next one, saves what it leaves in `pending`.
   * A forced renewal, of a pass that still works, changes nothing when OpenAI can't be asked.
   */
  function renew(a: Saved, forced: boolean): Promise<void> {
    const running = renewals.get(a.id);
    if (running) return running;
    const epoch = epochs.get(a.id) ?? 0;
    const keep = (record: Saved) => {
      if ((epochs.get(a.id) ?? 0) === epoch) pending.set(a.id, record);
    };
    const never = new AbortController().signal;
    const work = (async () => {
      let t: TokenResponse;
      try {
        t = await tokenRequest(
          {
            grant_type: "refresh_token",
            client_id: a.id,
            refresh_token: a.refreshToken!,
            resource: RESOURCE,
          },
          never,
        );
      } catch (error) {
        if (forced) return;
        if (!REFUSED.has((error as { code?: string }).code!)) throw error;
        const { accessToken: _a, refreshToken: _r, idToken: _i, ...rest } = a;
        keep({ ...rest, revision: a.revision + 1 });
        throw reauthenticate("ChatGPT sign-in needs to be renewed.");
      }
      if (t.id_token && (await identity(t.id_token, a.id, never)).sub !== a.subject)
        throw new Error("OpenAI returned a different account during refresh.");
      keep(credentials(t, a));
    })().finally(() => renewals.delete(a.id));
    work.catch(() => {});
    renewals.set(a.id, work);
    return work;
  }

  async function accessToken(
    context: RuntimeContext,
    id: string,
    expected: { subject: string; revision: number },
    signal: AbortSignal,
    rejected?: string,
  ): Promise<string> {
    const check = (a: Saved | null): Saved => {
      if (
        !a ||
        a.subject !== expected.subject ||
        a.revision !== expected.revision ||
        !hasTokens(a, now()) ||
        !a.scopes.includes(PLAN)
      )
        throw reauthenticate("Connect the selected ChatGPT account and authorize plan usage.");
      return a;
    };
    type Next = { token: string } | { token?: undefined; renewal: Promise<void> };
    const next = await serial(id, signal, async (): Promise<Next> => {
      // A save that fails here is tried again below, and by the next call.
      await flush(context, id).catch(() => {});
      const a = check(await current(context, id));
      const usable =
        a.expiresAt > now() + 60_000 || (a.earliestRefreshAt! > now() && a.expiresAt > now());
      const forced =
        usable &&
        rejected !== undefined &&
        a.accessToken === rejected &&
        Boolean(a.refreshToken) &&
        Number.isFinite(a.earliestRefreshAt) &&
        a.earliestRefreshAt! <= now();
      if (usable && !forced) return { token: a.accessToken! };
      if (!a.refreshToken) throw reauthenticate("ChatGPT sign-in expired. Connect again.");
      return { renewal: renew(a, forced) };
    });
    if (next.token !== undefined) return next.token;
    let failure: unknown;
    await abortable(next.renewal, signal).catch((error) => (failure = error));
    signal.throwIfAborted();
    return serial(id, signal, async () => {
      // The request can go on with the new pass while it waits to be saved.
      await flush(context, id).catch(() => {});
      if (failure) throw failure;
      const a = check(await current(context, id));
      // The renewal can count for nothing, and then the old pass may have run out.
      if (a.expiresAt <= now()) throw reauthenticate("ChatGPT sign-in expired. Connect again.");
      return a.accessToken!;
    });
  }

  /** The account reads and passes the ChatGPT model adapter needs. */
  function accounts(context: RuntimeContext) {
    return {
      async list() {
        await flushAll(context);
        // What can't be cleaned up now is left for the next call, and is in no list meanwhile.
        await cleanUp(context).catch(() => {});
        const index = await readIndex(context);
        const found: Saved[] = [];
        for (const id of index.ids) {
          const record = await newest(context, id);
          if (record) found.push(record);
        }
        return found.map((a) => {
          const signedIn = hasTokens(a, now());
          return {
            id: a.id,
            subject: a.subject,
            revision: a.revision,
            email: a.email ?? null,
            label: a.label,
            connected: signedIn && a.scopes.includes(PLAN),
            needsConsent: signedIn && !a.scopes.includes(PLAN),
            canSignOut: true,
            signInAvailable: true,
            inUse: signedIn && a.id === index.active,
          };
        });
      },
      accessToken(
        id: string,
        expected: { subject: string; revision: number },
        signal?: AbortSignal,
        options?: { rejected?: string },
      ): Promise<string> {
        const stop = signal ? AbortSignal.any([context.signal, signal]) : context.signal;
        return accessToken(context, id, expected, stop, options?.rejected);
      },
    };
  }

  /** The browser visit and the trade of its answer for a pass. */
  async function consent(
    context: RuntimeContext,
    hostId: string,
    client: string,
    old: Saved | null,
    askAgain: boolean,
  ): Promise<Saved> {
    const begun = (await context.host.call("signIn.begin", {
      host: "127.0.0.1",
      path: "/auth/callback",
    })) as { redirect: string; state: string; verifier: string; challenge: string };
    const nonce = random();
    const url = new URL(`${ISSUER}/api/accounts/authorize`);
    const fields: Record<string, string> = {
      client_id: client,
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: begun.redirect,
      scope: SCOPES,
      resource: RESOURCE,
      state: begun.state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: begun.challenge,
    };
    if (client === "dynamic_agent_client") fields.agent_name_hint = "JAI";
    else if (old?.idToken) fields.id_token_hint = old.idToken;
    if (askAgain) fields.prompt = "consent";
    url.search = new URLSearchParams(fields).toString();
    const answer = (await context.host.call("signIn.finish", { url: url.href })) as Record<
      string,
      string
    >;
    if (answer.error !== undefined) throw new Error("OpenAI authorization was declined.");
    const known = client === "dynamic_agent_client" ? undefined : client;
    const issued = answer.client_id ?? known;
    if (!answer.code || !issued || issued === "dynamic_agent_client" || !CLIENT.test(issued))
      throw new Error("OpenAI registration did not complete. Start again.");
    if (known && issued !== known)
      throw new Error("OpenAI returned a different account registration.");
    const t = await tokenRequest(
      {
        grant_type: "authorization_code",
        client_id: issued,
        code: answer.code,
        code_verifier: begun.verifier,
        redirect_uri: begun.redirect,
        resource: RESOURCE,
      },
      context.signal,
    );
    const who = await identity(t.id_token!, issued, context.signal, nonce);
    if (old && who.sub !== old.subject) throw new Error("OpenAI returned a different account.");
    return credentials(t, {
      id: issued,
      subject: who.sub,
      label: "",
      email: typeof who.email === "string" ? who.email : undefined,
      revision: 0,
      expiresAt: 0,
      scopes: [],
    });
  }
  async function signIn(context: RuntimeContext, accountId: string | null): Promise<void> {
    // No `flushAll` here: the person's sign-in lifts JAI's block on a signed-out account, so a sign-in writes only its own.
    const before = await readIndex(context);
    const old =
      accountId !== null && before.ids.includes(accountId)
        ? await newest(context, accountId)
        : null;
    if (accountId !== null && !old) throw new Error("No such saved ChatGPT account.");
    let hostId = await read(context, "host");
    if (hostId === null) await write(context, "host", (hostId = `urn:uuid:${randomUUID()}`));
    const first = old?.id ?? "dynamic_agent_client";
    let record = await consent(
      context,
      hostId,
      first,
      old,
      Boolean(old && !old.scopes.includes(PLAN)),
    );
    // A first sign-in can give only the identity. OpenAI then wants a second yes for the plan.
    if (!record.scopes.includes(PLAN))
      record = await consent(context, hostId, record.id, record, true);
    if (!record.scopes.includes(PLAN))
      throw new Error("OpenAI did not grant plan access; nothing was changed.");
    await serial("", context.signal, async () => {
      const index = await readIndex(context);
      if (index.revision !== before.revision)
        throw new Error("The ChatGPT connection changed while signing in. Start again.");
      const active = index.active === null ? null : await newest(context, index.active);
      await serial(record.id, context.signal, async () => {
        const previous = index.ids.includes(record.id) ? await current(context, record.id) : null;
        if (previous && previous.subject !== record.subject)
          throw new Error("This registration belongs to a different account.");
        forget(record.id);
        const next = {
          ...record,
          label:
            previous?.label ?? `${record.email ?? "ChatGPT account"} · ${index.ids.length + 1}`,
          revision: Math.max(previous?.revision ?? 0, index.revision) + 1,
        };
        // A new account is named before its first key, so a stop never leaves a key that nothing knows of.
        await save(
          context,
          next,
          previous
            ? undefined
            : (generation, parts) =>
                writeIndex(context, {
                  ...index,
                  unfinished: [
                    ...index.unfinished.filter((item) => item.id !== record.id),
                    { id: record.id, generation, parts },
                  ],
                }),
        );
      });
      await writeIndex(context, {
        unfinished: index.unfinished.filter((item) => item.id !== record.id),
        revision: index.revision + 1,
        // The account in use changes only when the person says so, unless it can't run any more.
        active: active && hasTokens(active, now()) ? active.id : record.id,
        ids: index.ids.includes(record.id) ? index.ids : [...index.ids, record.id],
      });
    });
  }

  const idOf = (value: RuntimeValue): string => (value as { id: string }).id;
  const oneArgument = (value: RuntimeValue) =>
    value !== null && typeof value === "object" && !Array.isArray(value) && "id" in value;
  const method = (
    args: RuntimeMethod["args"],
    run: RuntimeMethod["run"],
    mutates = true,
  ): RuntimeMethod => ({
    args,
    result: (value) => value === null || Array.isArray(value),
    mutates,
    run,
  });
  const methods: Record<string, RuntimeMethod> = {
    "account.list": method(
      (value) => value === null,
      async (_args, context) =>
        (await accounts(context).list()).map(({ id, label, inUse }) => ({ id, label, inUse })),
      false,
    ),
    "account.signIn": method(oneArgument, async (args, context) => {
      await signIn(context, (args as { id: string | null }).id);
      return null;
    }),
    "account.use": method(oneArgument, async (args, context) => {
      await serial("", context.signal, async () => {
        const index = await readIndex(context);
        if (!index.ids.includes(idOf(args)))
          throw new Error("This OpenAI account is no longer saved.");
        await writeIndex(context, { ...index, active: idOf(args) });
      });
      return null;
    }),
    // JAI deletes the account's keys after this, whatever happens here.
    "account.signOut": method(oneArgument, async (args, context) => {
      const id = idOf(args);
      await serial("", context.signal, async () => {
        await serial(id, context.signal, async () => forget(id));
        const index = await readIndex(context);
        const ids = index.ids.filter((item) => item !== id);
        await writeIndex(context, {
          ...index,
          revision: index.revision + 1,
          active: index.active === id ? (ids[0] ?? null) : index.active,
          ids,
        });
      });
      return null;
    }),
  };
  return { methods, accounts };
}
