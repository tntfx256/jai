import type { ChatGPTAccounts } from "./chatgpt-accounts.ts";

/** Signs an account in through its CLI: Claude Code (claude.ts) or Antigravity CLI (antigravity.ts). */
interface CliSignIn {
  signIn(profile: string | undefined, signal: AbortSignal): Promise<void>;
}

export function createSubscriptionAuth({
  chatgptAccounts,
  claude,
  google,
  timeoutMs = 5 * 60_000,
}: {
  chatgptAccounts?: Pick<ChatGPTAccounts, "signIn">;
  claude?: CliSignIn;
  google?: CliSignIn;
  timeoutMs?: number;
}) {
  const pending = new Map<string, AbortController>();

  async function signIn(provider: string, profile?: string): Promise<void> {
    if (provider !== "codex" && provider !== "claude" && provider !== "antigravity")
      throw new Error("Unknown subscription provider");
    if (provider === "codex" && !chatgptAccounts)
      throw new Error("ChatGPT sign-in is unavailable.");
    if (provider === "claude" && !claude) throw new Error("Claude sign-in is unavailable.");
    if (provider === "antigravity" && !google) throw new Error("Google sign-in is unavailable.");
    const id = `${provider}:${profile ?? ""}`;
    if (pending.has(id)) throw new Error("This provider already has a sign-in in progress.");
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    pending.set(id, controller);
    try {
      if (provider === "claude") await claude!.signIn(profile, signal);
      else if (provider === "antigravity") await google!.signIn(profile, signal);
      else await chatgptAccounts!.signIn(profile, signal);
    } catch (error) {
      if (deadline.aborted || (error as Error).name === "TimeoutError")
        throw new Error("Sign-in timed out. Try again.");
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      pending.delete(id);
    }
  }

  return {
    signIn,
    cancelSignIns() {
      for (const controller of pending.values())
        controller.abort(new Error("Sign-in was cancelled."));
    },
  };
}
