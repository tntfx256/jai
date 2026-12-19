import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@jai/ui/components/ui/card";
import { Switch } from "@jai/ui/components/ui/switch";

/**
 * Settings > Accounts' Apple Reminders card (docs/reminders-plan.md): this Mac's reminder lists, which JAI only reads. The card draws
 * what it is given, so the app and the design boards show the same one.
 */

export type ReminderList = { id: string; name: string; account: string; on: boolean };
export type RemindersCardState =
  | "checking"
  | "off"
  | "asking"
  | "connected"
  | "denied"
  | "restricted"
  | "unavailable"
  | "source"
  | "failed";

const SAYS: Record<Exclude<RemindersCardState, "connected">, string> = {
  checking: "Checking…",
  off: "Not connected.",
  asking: "Answer macOS to let JAI read your reminders…",
  denied: "macOS access is off.",
  restricted: "This Mac doesn’t let apps read Reminders.",
  unavailable: "Needs macOS 14 or later.",
  source: "Not available in a run from source.",
  failed: "Couldn’t read Reminders.",
};
/** macOS has no read-only grant, and the grant covers everything JAI starts. */
export const REMINDERS_ACCESS =
  "macOS gives full access: commands JAI’s agents run can read and change reminders too.";
export const REMINDERS_KEPT = "Disconnected. macOS kept the access: remove it in System Settings.";

export function RemindersCard({
  state,
  lists = [],
  kept,
  onConnect,
  onDisconnect,
  onList,
  onSystemSettings,
  onRetry,
}: {
  state: RemindersCardState;
  /** Filled when connected. */
  lists?: ReminderList[];
  /** Disconnected, but the grant couldn't be taken back. */
  kept?: boolean;
  onConnect?: () => void;
  onDisconnect?: () => void;
  onList?: (id: string, on: boolean) => void;
  onSystemSettings?: () => void;
  onRetry?: () => void;
}) {
  const accounts = [...new Set(lists.map((list) => list.account))];
  return (
    <article className="provider-card" aria-label="Apple Reminders">
      <Card size="sm">
        <CardHeader>
          <CardTitle role="heading" aria-level={3}>
            Apple Reminders
          </CardTitle>
          <CardDescription className="text-xs">On this Mac · JAI only reads them</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {state !== "connected" ? (
            <p className="provider-detail" role="status">
              {kept ? REMINDERS_KEPT : SAYS[state]}
            </p>
          ) : lists.length === 0 ? (
            <p className="provider-detail" role="status">
              No reminder lists.
            </p>
          ) : (
            accounts.map((account) => (
              <div key={account} role="group" aria-label={account}>
                <div className="text-xs text-muted-foreground">{account}</div>
                {lists
                  .filter((list) => list.account === account)
                  .map((list) => (
                    <div key={list.id} className="flex items-center justify-between gap-3 py-1">
                      <span className="min-w-0 truncate text-sm">{list.name}</span>
                      <Switch
                        size="sm"
                        aria-label={`Show ${list.name}, ${account}`}
                        checked={list.on}
                        onCheckedChange={(on) => onList?.(list.id, on)}
                      />
                    </div>
                  ))}
              </div>
            ))
          )}
          {(state === "off" || state === "asking") && (
            <p className="text-xs text-muted-foreground">{REMINDERS_ACCESS}</p>
          )}
        </CardContent>
        {(state === "off" || state === "asking") && !kept && (
          <CardFooter className="justify-end">
            <Button size="sm" disabled={state === "asking"} onClick={onConnect}>
              Connect
            </Button>
          </CardFooter>
        )}
        {(state === "denied" || kept) && (
          <CardFooter className="justify-end gap-2">
            {kept && (
              <Button size="sm" variant="ghost" onClick={onConnect}>
                Connect
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={onSystemSettings}>
              Open System Settings…
            </Button>
          </CardFooter>
        )}
        {state === "failed" && (
          <CardFooter className="justify-end">
            <Button size="sm" variant="outline" onClick={onRetry}>
              Try Again
            </Button>
          </CardFooter>
        )}
        {state === "connected" && (
          <CardFooter className="justify-between gap-3 border-t border-border">
            <span className="text-xs text-muted-foreground">{REMINDERS_ACCESS}</span>
            <Button size="sm" variant="outline" className="shrink-0" onClick={onDisconnect}>
              Disconnect
            </Button>
          </CardFooter>
        )}
      </Card>
    </article>
  );
}

export type RemindersAPI = {
  overview(): Promise<{
    state: Exclude<RemindersCardState, "checking" | "asking">;
    lists: ReminderList[];
  }>;
  connect(): Promise<Awaited<ReturnType<RemindersAPI["overview"]>>>;
  disconnect(): Promise<{ revoked: boolean }>;
  setList(id: string, on: boolean): Promise<Awaited<ReturnType<RemindersAPI["overview"]>>>;
};

/** The card in the app: what the main process says (reminders.ts), read when the section opens and when the window comes back. */
export function RemindersSettings({
  api,
  onSystemSettings,
}: {
  api: RemindersAPI;
  onSystemSettings?: () => void;
}) {
  const [shown, setShown] = React.useState<{ state: RemindersCardState; lists: ReminderList[] }>({
    state: "checking",
    lists: [],
  });
  const [kept, setKept] = React.useState(false);
  // Only the latest answer is shown.
  const latest = React.useRef(0);
  const show = React.useCallback(async (call: () => ReturnType<RemindersAPI["overview"]>) => {
    const turn = ++latest.current;
    try {
      const answer = await call();
      if (turn === latest.current) setShown(answer);
    } catch {
      if (turn === latest.current) setShown({ state: "failed", lists: [] });
    }
  }, []);
  const read = React.useCallback(() => show(() => api.overview()), [api, show]);
  const asking = React.useRef(false);
  React.useEffect(() => {
    void read();
    // While macOS asks, a read would replace connect()'s answer with the one from before it.
    const onFocus = () => {
      if (!asking.current) void read();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [read]);
  return (
    <RemindersCard
      state={shown.state}
      lists={shown.lists}
      kept={kept && shown.state === "off"}
      onConnect={() => {
        setKept(false);
        setShown({ state: "asking", lists: [] });
        asking.current = true;
        void show(() => api.connect()).finally(() => (asking.current = false));
      }}
      onDisconnect={() => {
        void api
          .disconnect()
          .then(({ revoked }) => setKept(!revoked))
          .finally(read);
      }}
      onList={(id, on) => void show(() => api.setList(id, on))}
      onSystemSettings={onSystemSettings}
      onRetry={() => void read()}
    />
  );
}
