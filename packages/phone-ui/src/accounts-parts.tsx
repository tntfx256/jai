import type { ReactNode } from "react";
import { Check, Plus } from "lucide-react";
import { CardContent, CardDescription, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import { ItemGroup } from "@jai/ui/components/ui/item";
import { Body, Group, Row, Screen, TabBar, TopBar, type Platform, type Tab } from "./parts";

// Google and Microsoft accounts on the phone (docs/design/phone-app.md, "P5"): the calendar, to-dos and mail of each account the person signed in
// to. Each part takes its data as props; the boards pass fixed values.

export type AccountItem = {
  id: string;
  provider: "google" | "microsoft";
  address: string;
  /** `reconnect`: the phone cannot read it until the person signs in again. */
  state: "connected" | "reconnect";
  /** What this account gives JAI: "Calendar, to-dos, mail". */
  has: string;
  /** The default account of its provider: where new events and to-dos go. */
  isDefault?: boolean;
  /** False for an account with Mail only, which can never be the default. */
  canDefault?: boolean;
};

const PROVIDER = { google: "Google", microsoft: "Outlook" } as const;
export const providerName = (provider: AccountItem["provider"]) => PROVIDER[provider];

/** What an account gives JAI, from the blocks of its grant: "Calendar, to-dos, mail". */
export function hasOf(blocks: { calendar: boolean; tasks: boolean; mail: boolean }): string {
  const names = [
    blocks.calendar && "calendar",
    blocks.tasks && "to-dos",
    blocks.mail && "mail",
  ].filter(Boolean) as string[];
  return names.length ? names.join(", ").replace(/^./, (c) => c.toUpperCase()) : "Nothing";
}

/** The Settings row's value: how many accounts, and how many need to be connected again. */
export function accountsSummary(accounts: { state: string }[]): string {
  if (!accounts.length) return "Not connected";
  const again = accounts.filter((a) => a.state === "reconnect").length;
  return [
    `${accounts.length} account${accounts.length === 1 ? "" : "s"}`,
    again ? `${again} to connect again` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** What Disconnect says it does: what leaves the phone, and what the provider keeps or is asked to end. */
export function disconnectText(provider: AccountItem["provider"]): string {
  return provider === "google"
    ? "Its calendar, to-dos and mail leave this phone, and Google is asked to end JAI’s access. If that fails, remove JAI in your Google account."
    : "Its calendar, to-dos and mail leave this phone. Microsoft keeps its record of the sign-in: remove JAI in your Microsoft account.";
}

/** The detail line of an account's row. */
export function accountDetail(account: AccountItem): string {
  if (account.state === "reconnect") return "Needs you to connect again";
  return [PROVIDER[account.provider], account.has, account.isDefault ? "Default" : null]
    .filter(Boolean)
    .join(" · ");
}

/** The accounts page: the signed-in accounts, then Add (off, with its reason, when the build has no client id for a provider). */
export function AccountsPageScreen({
  platform,
  accounts,
  notice,
  notSetUp = [],
  onAccount,
  onAdd,
  onBack,
  onTab,
  overlay,
}: {
  platform: Platform;
  accounts: AccountItem[];
  /** A sign-in in progress, or one that did not finish (the boards draw both). */
  notice?: ReactNode;
  /** Providers this build has no client id for. */
  notSetUp?: ("google" | "microsoft")[];
  onAccount?: (id: string) => void;
  onAdd?: (provider: "google" | "microsoft") => void;
  onBack?: () => void;
  onTab?: (tab: Tab) => void;
  overlay?: ReactNode;
}) {
  const byProvider = (provider: AccountItem["provider"]) =>
    accounts.filter((a) => a.provider === provider);
  const add = (provider: "google" | "microsoft") => (
    <Row
      icon={<Plus className="size-5" />}
      title={`Add ${PROVIDER[provider]} account`}
      detail={notSetUp.includes(provider) ? "Not set up in this build" : undefined}
      chevron={false}
      wired
      onClick={notSetUp.includes(provider) ? undefined : () => onAdd?.(provider)}
    />
  );
  return (
    <Screen>
      <TopBar platform={platform} title="Google and Microsoft" back="Settings" onBack={onBack} />
      <Body className="gap-1">
        {notice && <div className="px-4 pb-2">{notice}</div>}
        {(["google", "microsoft"] as const).map((provider) =>
          byProvider(provider).length ? (
            <Group key={provider} title={PROVIDER[provider]}>
              {byProvider(provider).map((account) => (
                <Row
                  key={account.id}
                  title={account.address}
                  detail={accountDetail(account)}
                  wired
                  onClick={() => onAccount?.(account.id)}
                />
              ))}
            </Group>
          ) : null,
        )}
        <Group
          title="Add"
          footer="Signed in on this phone. A sign-in is never copied from the Mac."
        >
          {add("google")}
          {add("microsoft")}
        </Group>
      </Body>
      <TabBar platform={platform} active="settings" onSelect={onTab} />
      {overlay}
    </Screen>
  );
}

/** What an account's row opens: make it the default, sign in again, or disconnect. */
export function AccountSheetBody({
  account,
  onDefault,
  onReconnect,
  onDisconnect,
}: {
  account: AccountItem;
  onDefault?: () => void;
  onReconnect?: () => void;
  onDisconnect?: () => void;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">{account.address}</CardTitle>
        <CardDescription>{accountDetail(account)}</CardDescription>
      </CardHeader>
      <CardContent>
        <ItemGroup className="gap-0 divide-y divide-border" aria-label="Account">
          {account.state === "reconnect" && (
            <Row title="Connect again" chevron={false} wired onClick={onReconnect} />
          )}
          {account.state === "connected" && !account.isDefault && account.canDefault !== false && (
            <Row
              icon={<Check className="size-5" />}
              title={`Make default for ${PROVIDER[account.provider]}`}
              chevron={false}
              wired
              onClick={onDefault}
            />
          )}
          <Row title="Disconnect" chevron={false} destructive wired onClick={onDisconnect} />
        </ItemGroup>
      </CardContent>
    </>
  );
}
