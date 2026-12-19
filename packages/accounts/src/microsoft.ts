// Microsoft accounts (docs/planner-plan.md, part 1): Outlook and work or school accounts, any number of them, each signed in with a
// loopback PKCE sign-in on the user's own app registration ("Any Entra ID tenant + personal Microsoft accounts", the `common` authority,
// "Mobile and desktop applications"). It is a public client: no secret. Its id comes from JAI_MICROSOFT_CLIENT_ID or from the
// microsoft-oauth.json the packaged app carries. One sign-in asks for everything the Planner uses (SCOPES). A refresh token lasts 90
// days and is replaced on every use, so each refresh saves the new one before it hands out the access token. All network goes through
// an injected fetch and all time through an injected clock. Tokens are never logged or put in an error.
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
import type { AccountView, Blocks, SignInResult } from "./google.ts";
import { checkAbort, loopbackSignIn } from "./oauth-loopback.ts";
import { guardedFetch } from "./provider-request.ts";

/**
 * The permissions one sign-in asks for, in one place: who signed in, the offline access that gives a refresh token, and the Calendar,
 * To Do and Mail the Planner uses.
 */
export const MICROSOFT_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "User.Read",
  "Calendars.ReadWrite",
  "Tasks.ReadWrite",
  "Mail.ReadWrite",
] as const;

const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const GRAPH = "https://graph.microsoft.com/v1.0";

type Fetch = typeof globalThis.fetch;
export type MicrosoftClient = { clientId: string };
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The token store's id for a Microsoft account: the object id and tenant that name it, which an address change doesn't move. */
export const microsoftId = (objectId: string, tenant: string) =>
  `microsoft:${objectId.toLowerCase()}.${tenant.toLowerCase()}`;

export function microsoftBlocks(scope: string[]): Blocks {
  const has = (name: string) => scope.includes(name);
  return {
    calendar: has("calendars.readwrite"),
    tasks: has("tasks.readwrite"),
    mail: has("mail.readwrite"),
  };
}
/** The blocks of a Microsoft grant that are off, by name. Microsoft's own name for todos is To Do. */
export const microsoftMissing = (blocks: Blocks) =>
  [!blocks.calendar && "Calendar", !blocks.tasks && "To Do", !blocks.mail && "Mail"].filter(
    (name): name is string => Boolean(name),
  );

/** What a refusal on the redirect says. An organization that wants an admin's approval is told so; nothing is added. */
function refusal(error: string, description: string): Error {
  if (
    /AADSTS(90094|65001|90095|50105|700016|65002)|only an admin|admin (consent|approval)/i.test(
      description,
    )
  )
    return new Error("Your organization didn’t let JAI in: an admin must approve it first.");
  if (error === "access_denied" || /AADSTS65004|declined/i.test(description))
    return new Error("Microsoft didn’t give JAI access.");
  return new Error("Microsoft didn’t finish the sign-in. Start again.");
}

export interface MicrosoftAccountsOptions {
  client: () => MicrosoftClient | { missing: string };
  store: TokenStore;
  fetch?: Fetch;
  now?: () => number;
  openExternal?: (url: string) => Promise<unknown> | unknown;
  /** Tests only: how long a sign-in waits for the browser. */
  signInTimeoutMs?: number;
}

export function createMicrosoftAccounts({
  client,
  store,
  fetch: request = globalThis.fetch,
  now = Date.now,
  openExternal,
  signInTimeoutMs,
}: MicrosoftAccountsOptions) {
  const api = guardedFetch("microsoft", request);
  const configured = () => {
    const found = client();
    if ("missing" in found) throw new Error(found.missing);
    return found;
  };

  const sessions = createSessions({
    store,
    now,
    label: "Microsoft",
    fallbackScope: [],
    async refresh(saved, signal) {
      const { clientId } = configured();
      // No `scope`: the refresh gives back what the account was granted, whatever this build asks for.
      const { ok, body } = await tokenRequest(
        request,
        `${AUTHORITY}/token`,
        { grant_type: "refresh_token", client_id: clientId, refresh_token: saved.refreshToken },
        signal,
      );
      if (!ok || typeof body.access_token !== "string") {
        if (body.error === "invalid_grant" || body.error === "interaction_required")
          throw new AccountReconnectError("Microsoft");
        throw new Error("Microsoft didn’t give JAI a token. Try again later.");
      }
      return {
        accessToken: body.access_token,
        expiresIn: Number(body.expires_in),
        refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
      };
    },
  });

  async function list(): Promise<AccountView[]> {
    return (await sessions.list("microsoft:")).map(({ id, saved, state }) => {
      const blocks = microsoftBlocks(saved.scope);
      return {
        id,
        provider: "microsoft",
        address: saved.email,
        state,
        blocks,
        missing: microsoftMissing(blocks),
      };
    });
  }

  /** A current access token for the account (to be used through guardedFetch("microsoft")). */
  const accessToken = (id: string, signal?: AbortSignal) => sessions.accessToken(id, signal);

  /** A request as the account, on an address the request wrapper allows. `zone` asks for the times of events in that zone. */
  function send(
    id: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    {
      zone,
      prefer,
      ...options
    }: AccountRequest & {
      zone?: string;
      /** Other `Prefer` values (mail asks for immutable ids, and a body as text). */
      prefer?: string[];
    } = {},
  ) {
    const preferred = [...(zone ? [`outlook.timezone="${zone}"`] : []), ...(prefer ?? [])];
    const headers: Record<string, string> = preferred.length
      ? { prefer: preferred.join(", ") }
      : {};
    return sessions.send(api, id, method, url, { ...options, headers });
  }

  /** A GET as the account. */
  const get = (id: string, url: string, signal?: AbortSignal, zone?: string) =>
    send(id, "GET", url, { signal, zone });

  /**
   * Opens Microsoft's consent page in the browser and waits for its answer. The same account signed in again has its token replaced,
   * unless the new grant lacks a permission the old one had and the old token still works: then the old one stays.
   */
  async function signIn(signal?: AbortSignal): Promise<SignInResult> {
    checkAbort(signal);
    const { clientId } = configured();
    return loopbackSignIn<SignInResult>({
      name: "Microsoft",
      // The registration's redirect is http://localhost, and Microsoft takes any port on it. The server listens on 127.0.0.1.
      redirectHost: "localhost",
      trailingSlash: false,
      openExternal,
      signal,
      timeoutMs: signInTimeoutMs,
      authorizeUrl: ({ redirect, state, challenge }) => {
        const url = new URL(`${AUTHORITY}/authorize`);
        url.search = new URLSearchParams({
          client_id: clientId,
          response_type: "code",
          redirect_uri: redirect,
          response_mode: "query",
          scope: MICROSOFT_SCOPES.join(" "),
          // So another account can be picked, rather than the browser's signed-in one taken.
          prompt: "select_account",
          state,
          code_challenge_method: "S256",
          code_challenge: challenge,
        }).toString();
        return url.toString();
      },
      refused: refusal,
      async exchange({ code, verifier, redirect }) {
        const { ok, body } = await tokenRequest(
          request,
          `${AUTHORITY}/token`,
          {
            grant_type: "authorization_code",
            client_id: clientId,
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
            scope: MICROSOFT_SCOPES.join(" "),
          },
          signal,
        );
        if (!ok || typeof body.access_token !== "string")
          throw new Error("Microsoft didn’t give JAI a token. Start again.");
        if (typeof body.refresh_token !== "string")
          throw new Error("Microsoft didn’t let JAI stay connected. Start again.");
        const claims = idTokenClaims(body.id_token);
        const objectId = text(claims.oid) || text(claims.sub),
          tenant = text(claims.tid);
        if (!objectId || !tenant)
          throw new Error("Microsoft didn’t say which account this is. Start again.");
        let address = (text(claims.email) || text(claims.preferred_username)).trim().toLowerCase();
        if (!address) {
          const response = await api(`${GRAPH}/me`, {
            headers: { authorization: `Bearer ${body.access_token}` },
            signal,
          });
          const me = await responseJson(response);
          address = (text(me.mail) || text(me.userPrincipalName)).trim().toLowerCase();
        }
        if (!address) throw new Error("Microsoft didn’t say which account this is. Start again.");
        const granted = scopeNames(text(body.scope));
        const id = microsoftId(objectId, tenant);
        const next: Saved = { refreshToken: body.refresh_token, email: address, scope: granted };
        // A narrower grant never replaces a wider one while the wider one works.
        const wider = await sessions.keptSignIn(id, granted, undefined, signal);
        const kept = wider !== null;
        const blocks = microsoftBlocks(wider?.scope ?? granted);
        if (!kept) {
          await store.setKey(id, encode(next));
          sessions.adopt(id, next, body.access_token, Number(body.expires_in));
        }
        const lacked = kept
          ? microsoftMissing(microsoftBlocks(granted)).filter(
              (name) => !microsoftMissing(blocks).includes(name),
            )
          : [];
        return { id, address, kept, missing: microsoftMissing(blocks), lacked };
      },
    });
  }

  /**
   * Forgets the account here. Microsoft's v2 endpoint has no call that revokes one refresh token (signing the user out everywhere is a
   * different, broader thing), so the token isn't revoked: it stops being used, and expires. The account's own page lists JAI's
   * access, where it can be removed.
   */
  async function disconnect(id: string): Promise<void> {
    sessions.forget(id);
    await store.removeKey(id);
  }

  return {
    list,
    signIn,
    disconnect,
    accessToken,
    get,
    send,
    clientStatus: () => {
      const found = client();
      return "missing" in found ? { missing: found.missing } : null;
    },
  };
}
export type MicrosoftAccounts = ReturnType<typeof createMicrosoftAccounts>;
