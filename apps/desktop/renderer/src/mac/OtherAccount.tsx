import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";

/** A connected ChatGPT account, as the chat offers it (never its credentials). */
export type ChatGPTAccountChoice = {
  id: string;
  name: string;
  connected: boolean;
  inUse: boolean;
};

export type AccountChoiceAPI = {
  chatgptAccounts?(): Promise<ChatGPTAccountChoice[]>;
  useChatGPTAccount?(profileId: string, chatId?: string, replyId?: string): Promise<void>;
};

/**
 * Under a reply that ended on the ChatGPT account in use (its limit or its sign-in): another connected account, and the reply sent
 * again on it. It changes the account for the whole app, which only the user does (docs/design/chatgpt-account.md).
 */
export function OtherAccount({
  chatId,
  replyId,
  ended,
}: {
  chatId: string;
  replyId: string;
  /** The account the reply ended on. */
  ended: string;
}) {
  const [accounts, setAccounts] = React.useState<ChatGPTAccountChoice[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  // Counted up after a pick: the accounts are read again, so an offer that is over goes and a button is never left disabled.
  const [picks, setPicks] = React.useState(0);
  React.useEffect(() => {
    let live = true;
    window.jai.chatgptAccounts?.().then(
      (found) => live && setAccounts(found),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [replyId, picks]);
  // Once another account is in use this offer is over, whoever made the change.
  if (!accounts.some((account) => account.inUse && account.name === ended)) return null;
  const others = accounts.filter((account) => !account.inUse && account.connected);
  const use = async (profileId: string) => {
    setBusy(true);
    setError("");
    try {
      await window.jai.useChatGPTAccount?.(profileId, chatId, replyId);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
      setPicks((count) => count + 1);
    }
  };
  return (
    <>
      {others.map((account) => (
        <Button
          key={account.id}
          size="xs"
          variant="outline"
          className="self-start"
          disabled={busy}
          onClick={() => void use(account.id)}
        >
          Use {account.name} and send again
        </Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
