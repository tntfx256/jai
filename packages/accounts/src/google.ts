// Google accounts (docs/planner-plan.md, part 1): any number of them, each signed in with a loopback PKCE sign-in on the OAuth client
// of the user's own Google Cloud project, whose id and secret come from JAI_GOOGLE_CLIENT_ID and JAI_GOOGLE_CLIENT_SECRET or from the
// google-oauth.json the packaged app carries. One sign-in asks for everything the Planner uses (SCOPES); the account is identified from
// the sign-in's id token (`openid email`), so a grant with Mail unticked is still known and kept. All network goes through an injected
// fetch and all time through an injected clock. Tokens are never logged or put in an error.
import {
  AccountReconnectError,
  createSessions,
  encode,
  idTokenClaims,
  responseJson,
  scopeNames,
  tokenRequest,
  type AccountRequest,
  type Saved,
  type TokenStore,
} from "./account-session.ts";
import { checkAbort, loopbackSignIn } from "./oauth-loopback.ts";
import { guardedFetch } from "./provider-request.ts";

const AUTH = "https://www.googleapis.com/auth/";
/** The permissions one sign-in asks for, in one place: identification, the Calendar and Tasks the Planner shows and changes, and Gmail. */
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  `${AUTH}calendar.readonly`,
  `${AUTH}calendar.events`,
  `${AUTH}tasks`,
  `${AUTH}gmail.modify`,
] as const;
/** What the first Gmail sign-in of Schedules was granted, and what an email schedule needs at the least. */
export const GMAIL_SCOPE = `${AUTH}gmail.readonly`;
export const GMAIL_MODIFY_SCOPE = `${AUTH}gmail.modify`;
/** gmail.modify includes everything gmail.readonly gives. */
const IMPLIED = { "gmail.readonly": ["gmail.modify"] };

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const REVOKE = "https://oauth2.googleapis.com/revoke";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";

type Fetch = typeof globalThis.fetch;
export type GoogleClient = { clientId: string; clientSecret: string };
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The token store's id for a Google account. Addresses are not case-sensitive, so the same one signed in twice stays one account. */
export const googleId = (address: string) => `google:${address.trim().toLowerCase()}`;

/** What a grant lets JAI use. */
export type Blocks = { calendar: boolean; tasks: boolean; mail: boolean };
export function googleBlocks(scope: string[]): Blocks {
  const has = (name: string) => scope.includes(name);
  return {
    calendar: has("calendar.readonly") && has("calendar.events"),
    tasks: has("tasks"),
    mail: has("gmail.readonly") || has("gmail.modify"),
  };
}
/** The blocks of a Google grant that are off, by name, for a row that says what is missing. */
export const googleMissing = (blocks: Blocks) =>
  [!blocks.calendar && "Calendar", !blocks.tasks && "Tasks", !blocks.mail && "Mail"].filter(
    (name): name is string => Boolean(name),
  );

export type AccountView = {
  id: string;
  provider: "google" | "microsoft";
  address: string;
  /** "reconnect": the provider dropped the sign-in; the account is kept until it is signed back in or removed. */
  state: "connected" | "reconnect";
  blocks: Blocks;
  /** The blocks the grant lacks, by name. */
  missing: string[];
};

export type SignInResult = {
  id: string;
  address: string;
  /** The account was already signed in with more than this grant gave, so its sign-in was kept. */
  kept: boolean;
  /** The blocks the account's grant lacks (Mail unticked, say), by name. */
  missing: string[];
  /** When kept: what the new grant lacked that the old one had. */
  lacked: string[];
  /** Gmail's history id at the sign-in, so only mail that comes after starts a run. Absent when the grant has no mail or the sign-in was kept. */
  historyId?: string;
};

/** The address in a sign-in's id token. */
function addressOf(idToken: unknown): string {
  const email = text(idTokenClaims(idToken).email).trim().toLowerCase();
  return email.includes("@") ? email : "";
}

export interface GoogleAccountsOptions {
  client: () => GoogleClient | { missing: string };
  store: TokenStore;
  fetch?: Fetch;
  now?: () => number;
  openExternal?: (url: string) => Promise<unknown> | unknown;
  /** Tests only: how long a sign-in waits for the browser. */
  signInTimeoutMs?: number;
}

export function createGoogleAccounts({
  client,
  store,
  fetch: request = globalThis.fetch,
  now = Date.now,
  openExternal,
  signInTimeoutMs,
}: GoogleAccountsOptions) {
  // Every call to an account's API goes through the list of what JAI may ask Google (provider-request.ts); the token endpoint doesn't.
  const api = guardedFetch("google", request);
  const configured = () => {
    const found = client();
    if ("missing" in found) throw new Error(found.missing);
    return found;
  };

  const sessions = createSessions({
    store,
    now,
    label: "Google",
    fallbackScope: ["gmail.readonly"],
    async refresh(saved, signal) {
      const { clientId, clientSecret } = configured();
      const { ok, body } = await tokenRequest(
        request,
        TOKEN,
        {
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: saved.refreshToken,
        },
        signal,
      );
      if (!ok || typeof body.access_token !== "string") {
        if (body.error === "invalid_grant") throw new AccountReconnectError("Google");
        throw new Error("Google didn't give JAI a token. Try again later.");
      }
      return { accessToken: body.access_token, expiresIn: Number(body.expires_in) };
    },
  });

  /** The signed-in Google accounts, with what each was granted. */
  async function list(): Promise<AccountView[]> {
    return (await sessions.list("google:")).map(({ id, saved, state }) => {
      const blocks = googleBlocks(saved.scope);
      return {
        id,
        provider: "google",
        address: saved.email,
        state,
        blocks,
        missing: googleMissing(blocks),
      };
    });
  }

  /** A request as the account, on an address the request wrapper allows. */
  const send = (
    address: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    options?: AccountRequest,
  ) => sessions.send(api, googleId(address), method, url, options);

  /** A GET on any address the request wrapper allows, as the account. */
  const getUrl = (address: string, url: string, signal?: AbortSignal) =>
    send(address, "GET", url, { signal });

  /** A GET on the Gmail API as the account. */
  const get = (address: string, path: string, signal?: AbortSignal) =>
    getUrl(address, `${API}/${path}`, signal);

  /** The mailbox's address and its current history id. */
  async function profile(address: string, signal?: AbortSignal) {
    const { status, body } = await get(address, "profile", signal);
    if (status !== 200 || typeof body.emailAddress !== "string")
      throw new Error("Gmail didn't answer. Try again later.");
    return { email: body.emailAddress, historyId: String(body.historyId ?? "") };
  }

  /**
   * Opens Google's consent page in the browser and waits for its answer. An address already signed in has its token replaced, unless the
   * new grant lacks a permission the old one had and the old token still works: then the old one stays and the result says what is missing.
   * A grant without Mail (or Calendar, or Tasks) is kept, and its row names what is off.
   */
  async function signIn(signal?: AbortSignal): Promise<SignInResult> {
    checkAbort(signal);
    const { clientId, clientSecret } = configured();
    return loopbackSignIn<SignInResult>({
      name: "Google",
      redirectHost: "127.0.0.1",
      trailingSlash: true,
      openExternal,
      signal,
      timeoutMs: signInTimeoutMs,
      authorizeUrl: ({ redirect, state, challenge }) => {
        const url = new URL(AUTHORIZE);
        url.search = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: GOOGLE_SCOPES.join(" "),
          access_type: "offline",
          prompt: "consent",
          state,
          code_challenge_method: "S256",
          code_challenge: challenge,
        }).toString();
        return url.toString();
      },
      refused: (error) =>
        new Error(
          error === "access_denied"
            ? "Google didn't give JAI access."
            : "Google didn't finish the sign-in. Start again.",
        ),
      async exchange({ code, verifier, redirect, scope }) {
        const { ok, body } = await tokenRequest(
          request,
          TOKEN,
          {
            grant_type: "authorization_code",
            client_id: clientId,
            client_secret: clientSecret,
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
          },
          signal,
        );
        if (!ok || typeof body.access_token !== "string")
          throw new Error("Google didn't give JAI a token. Start again.");
        const address = addressOf(body.id_token);
        if (!address) throw new Error("Google didn't say which account this is. Start again.");
        if (typeof body.refresh_token !== "string")
          throw new Error("Google didn't let JAI stay connected. Start again.");
        const granted = scopeNames(text(body.scope) || scope);
        const id = googleId(address);
        const next: Saved = { refreshToken: body.refresh_token, email: address, scope: granted };
        // A narrower grant never replaces a wider one while the wider one works.
        const wider = await sessions.keptSignIn(id, granted, IMPLIED, signal);
        const kept = wider !== null;
        const blocks = googleBlocks(wider?.scope ?? granted);
        const lacked = kept
          ? googleMissing(googleBlocks(granted)).filter(
              (name) => !googleMissing(blocks).includes(name),
            )
          : [];
        const result: SignInResult = { id, address, kept, missing: googleMissing(blocks), lacked };
        if (!kept) {
          await store.setKey(id, encode(next));
          sessions.adopt(id, next, body.access_token, Number(body.expires_in));
          if (blocks.mail) {
            try {
              const response = await api(`${API}/profile`, {
                headers: { authorization: `Bearer ${body.access_token}` },
                signal,
              });
              const who = await responseJson(response);
              if (response.ok && who.historyId) result.historyId = String(who.historyId);
            } catch {}
          }
        }
        return result;
      },
    });
  }

  /** Revokes the account's token at Google (best effort) and forgets it here. */
  async function disconnect(address: string): Promise<void> {
    const id = googleId(address);
    const saved = await sessions.read(id).catch(() => null);
    sessions.forget(id);
    if (saved)
      await request(REVOKE, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: saved.refreshToken }).toString(),
      }).catch(() => {});
    await store.removeKey(id);
  }

  return {
    list,
    signIn,
    disconnect,
    get,
    getUrl,
    send,
    profile,
    /** The client's state, for a sentence about what to set when it is missing. */
    clientStatus: () => {
      const found = client();
      return "missing" in found ? { missing: found.missing } : null;
    },
  };
}
export type GoogleAccounts = ReturnType<typeof createGoogleAccounts>;
