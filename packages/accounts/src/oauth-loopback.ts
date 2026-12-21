// Google's and Microsoft's sign-ins on the shared loopback (@jai/account-auth/oauth-loopback): the code that comes back, checked, is
// exchanged by the caller. Nothing here sees a token.
import { loopbackRedirect } from "@jai/account-auth/oauth-loopback";

export { checkAbort } from "@jai/account-auth/oauth-loopback";

export type LoopbackSignIn<T> = {
  /** The provider's name in the sentences a person reads: "Google", "Microsoft". */
  name: string;
  /** The host the redirect names (Google's desktop client takes 127.0.0.1, Microsoft's registration takes localhost). The server listens on 127.0.0.1. */
  redirectHost: "127.0.0.1" | "localhost";
  /** Whether the redirect address ends in a slash. */
  trailingSlash: boolean;
  authorizeUrl(parts: { redirect: string; state: string; challenge: string }): string;
  /** Turns the code into what the sign-in returns. A thrown error is the sign-in's failure. */
  exchange(
    parts: { code: string; verifier: string; redirect: string; scope: string | null },
    signal?: AbortSignal,
  ): Promise<T>;
  /** The error a refusal on the redirect (`?error=…`) becomes. */
  refused(error: string, description: string): Error;
  openExternal?: (url: string) => Promise<unknown> | unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** Opens the consent page in the browser and waits for its answer on a loopback address, for at most five minutes. */
export function loopbackSignIn<T>(options: LoopbackSignIn<T>): Promise<T> {
  const { name } = options;
  return loopbackRedirect<T>({
    redirectHost: options.redirectHost,
    path: options.trailingSlash ? "/" : "",
    ignoreWithoutState: true,
    authorizeUrl: options.authorizeUrl,
    mismatch: `The ${name} sign-in didn't match. Start again.`,
    timedOut: `The ${name} sign-in timed out. Try again.`,
    donePage: () => `${name} connected. Return to JAI.`,
    failedPage: `${name} sign-in failed. Return to JAI.`,
    openExternal: options.openExternal,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    complete: async ({ query, verifier, redirect }, signal) => {
      if (query.has("error"))
        throw options.refused(query.get("error") ?? "", query.get("error_description") ?? "");
      const code = query.get("code");
      if (!code) throw new Error(`${name} didn't finish the sign-in. Start again.`);
      return options.exchange({ code, verifier, redirect, scope: query.get("scope") }, signal);
    },
  });
}
