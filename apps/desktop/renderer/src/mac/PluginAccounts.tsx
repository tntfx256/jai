import * as React from "react";
import { Action, Row } from "./marketplace-controls";
import { WrittenBy } from "./PluginSettings";
import type { InstalledPlugin, MarketplaceAPI } from "./marketplace-types";

type Account = { id: string; label: string; inUse: boolean };
const isAccounts = (value: unknown): value is Account[] => Array.isArray(value);

/** The accounts of a plugin that has a sign-in. The plugin names them, and JAI opens the browser and removes the keys. */
export function PluginAccounts({
  plugin,
  account,
  onChanged,
}: {
  plugin: InstalledPlugin;
  account: NonNullable<MarketplaceAPI["account"]>;
  onChanged: () => Promise<unknown>;
}) {
  const { lineage } = plugin;
  const { title, help, needed } = plugin.manifest.signIn!;
  const [accounts, setAccounts] = React.useState<Account[]>();
  const [busy, setBusy] = React.useState<"signIn" | "other" | null>(null);
  const [status, setStatus] = React.useState<{ text: string; failed?: boolean }>();
  const heading = React.useId();
  const section = React.useRef<HTMLElement>(null);
  const read = React.useCallback(async () => {
    try {
      const next = await account({ lineage, kind: "list" });
      if (isAccounts(next)) setAccounts(next);
      return true;
    } catch {
      setStatus({ text: "Couldn’t read the accounts.", failed: true });
      return false;
    }
  }, [account, lineage]);
  React.useEffect(() => void read(), [read]);
  const waiting = busy === "signIn";
  // Closing the page gives up a sign-in that is still open: nobody would see how it ends.
  const open = React.useRef(false);
  open.current = waiting;
  React.useEffect(
    () => () => {
      if (open.current) void account({ lineage, kind: "cancel" }).catch(() => {});
    },
    [account, lineage],
  );
  // The pressed button can be gone or off by now, and then the keyboard has no place.
  React.useEffect(() => {
    if (status && !busy && document.activeElement === document.body) section.current?.focus();
  }, [status, busy]);
  const run = async (kind: "signIn" | "other", work: () => Promise<string>, failed: string) => {
    if (busy) return;
    setBusy(kind);
    setStatus(undefined);
    try {
      const text = await work();
      const seen = await read();
      setStatus(
        seen
          ? { text }
          : { text: `${text.replace(/\.$/, "")}. Couldn’t read the accounts.`, failed: true },
      );
    } catch {
      setStatus({ text: failed, failed: true });
      await account({ lineage, kind: "list" }).then(
        (next) => isAccounts(next) && setAccounts(next),
        () => {},
      );
    } finally {
      setBusy(null);
      await onChanged();
    }
  };
  const signIn = (id: string | null) =>
    void run(
      "signIn",
      async () => {
        const answer = (await account({ lineage, kind: "signIn", id })) as {
          signedIn: boolean;
          busy?: boolean;
        };
        if (answer.busy) return "Another plugin’s sign-in is open. Finish or cancel it first.";
        return answer.signedIn ? "Signed in" : "Not signed in";
      },
      "Couldn’t sign in. Try again.",
    );
  return (
    <section ref={section} tabIndex={-1} aria-labelledby={heading} className="outline-none">
      <h3 id={heading} className="text-sm font-semibold">
        {title}{" "}
        {needed && accounts?.length === 0 && (
          <span className="ml-2 text-xs font-normal text-muted-foreground">Needed</span>
        )}
      </h3>
      <WrittenBy plugin={plugin} />
      {help && <p className="text-[13px] break-words text-muted-foreground">{help}</p>}
      <div className="divide-y divide-border">
        {accounts?.map(({ id, label, inUse }) => (
          <Row key={id} title={label} description={inUse ? "In use" : "Signed in"}>
            {!inUse && (
              <Action
                label={`Use ${label}`}
                disabled={busy !== null}
                onClick={() =>
                  void run(
                    "other",
                    async () => {
                      await account({ lineage, kind: "use", id });
                      return `Using ${label}`;
                    },
                    "Couldn’t switch the account. Try again.",
                  )
                }
              >
                Use
              </Action>
            )}
            {inUse && (
              <Action
                label={`Sign In Again: ${label}`}
                disabled={busy !== null}
                onClick={() => signIn(id)}
              >
                Sign In Again
              </Action>
            )}
            <Action
              label={`Sign Out ${label}`}
              disabled={busy !== null}
              onClick={() =>
                void run(
                  "other",
                  async () => {
                    const answer = (await account({ lineage, kind: "signOut", id })) as {
                      told: boolean;
                    };
                    return answer.told
                      ? "Signed out"
                      : "Signed out in JAI. The plugin couldn’t finish, so remove its access on the service’s own page too.";
                  },
                  "Couldn’t sign out. Try again.",
                )
              }
            >
              Sign Out
            </Action>
          </Row>
        ))}
      </div>
      <div className="flex items-center gap-2 py-2">
        <Action disabled={busy !== null || !accounts} onClick={() => signIn(null)}>
          {accounts?.length ? "Add Account…" : "Sign In…"}
        </Action>
        {waiting && (
          <Action onClick={() => void account({ lineage, kind: "cancel" }).catch(() => {})}>
            Cancel
          </Action>
        )}
        {!accounts && status?.failed && (
          <Action
            onClick={() => {
              setStatus(undefined);
              void read();
            }}
          >
            Try Again
          </Action>
        )}
        <span
          role={status?.failed ? "alert" : "status"}
          className={status?.failed ? "text-xs text-destructive" : "text-xs"}
        >
          {waiting ? "Finish in the browser." : status?.text}
        </span>
      </div>
    </section>
  );
}
