import * as React from "react";
import { ChevronDown, LogIn, Plus, Trash2 } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { emailSources, type EmailTrigger } from "@jai/engine/schedule-email";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@jai/ui/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@jai/ui/components/ui/alert-dialog";
import { TooltipProvider } from "@jai/ui/components/ui/tooltip";
import { IconAction } from "./IconAction";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import { AccountDot, ColorMenu, type Tone } from "./Planner";
import { NO_PREFS, PlannerActionsContext } from "./PlannerCards";
import { RemindersSettings, type RemindersAPI } from "./Reminders";

/**
 * Settings > Accounts (docs/design/planner.md, docs/design/email-settings.md): an Outlook card and a Google card, each with any number
 * of accounts, added, signed back in and removed here with the same card as Settings > Providers. A schedule's editor only picks one.
 * The main process does the sign-ins (accounts.ts, google.ts, microsoft.ts).
 */

export type Provider = "google" | "microsoft";
export type AccountInfo = {
  id: string;
  provider: Provider;
  address: string;
  /** "reconnect": the provider dropped the sign-in. */
  state: "connected" | "reconnect";
  blocks: { calendar: boolean; tasks: boolean; mail: boolean };
  /** The blocks the sign-in lacked, by name. */
  missing: string[];
};
export type AccountsOverview = {
  accounts: AccountInfo[];
  /** Why a provider can't add anyone (its client isn't set), or null. */
  clients: Record<Provider, string | null>;
  /** The first Gmail sign-in, moved over: an email schedule with no account reads it. */
  legacy: string | null;
  /** The account new events, todos and drafts go to: each provider's, and which provider takes what names neither. */
  defaults?: {
    google: string | null;
    microsoft: string | null;
    provider: Provider | null;
    /** Who takes a provider's default when the current one is removed. */
    successor: Partial<Record<Provider, string>>;
  };
};
export type SignInDone = {
  id: string;
  address: string;
  kept: boolean;
  missing: string[];
  lacked: string[];
};

type ScheduleRow = {
  name: string;
  enabled?: boolean;
  trigger?: { kind?: string; account?: string; sources?: { account?: string }[] } | null;
};
export type AccountsAPI = {
  accounts: {
    list(): Promise<AccountsOverview>;
    connect(provider: Provider): Promise<SignInDone>;
    disconnect(id: string): Promise<void>;
    setDefault?(id: string): Promise<void>;
    setDefaultProvider?(provider: Provider): Promise<void>;
    onChange(callback: (event: { provider?: string }) => void): () => void;
  };
  schedules: {
    list(): Promise<{ schedules: ScheduleRow[] }>;
    onChange(callback: (event: { type: string }) => void): () => void;
  };
  /** Apple Reminders' card, where the app has its calls. */
  reminders?: RemindersAPI;
  permissions?: { open(id: "reminders"): Promise<unknown> };
};

/** The app's account calls, when it has them (an older preload or a test's fake may not). */
export function accountsAccess(api: object): AccountsAPI | undefined {
  const { accounts, schedules, reminders, permissions } = api as {
    accounts?: Partial<AccountsAPI["accounts"]>;
    schedules?: Partial<AccountsAPI["schedules"]>;
    reminders?: Partial<RemindersAPI>;
    permissions?: AccountsAPI["permissions"];
  };
  return typeof accounts?.list === "function" &&
    typeof accounts.connect === "function" &&
    typeof accounts.disconnect === "function" &&
    typeof accounts.onChange === "function" &&
    typeof schedules?.list === "function" &&
    typeof schedules.onChange === "function"
    ? {
        accounts: accounts as AccountsAPI["accounts"],
        schedules: schedules as AccountsAPI["schedules"],
        ...(typeof reminders?.overview === "function"
          ? { reminders: reminders as RemindersAPI, permissions }
          : {}),
      }
    : undefined;
}

const cards: { provider: Provider; title: string; brand: string; note: string }[] = [
  {
    provider: "microsoft",
    title: "Outlook",
    brand: "Microsoft",
    note: "No Outlook account. Add one for its calendar, To Do and mail.",
  },
  {
    provider: "google",
    title: "Google",
    brand: "Google",
    note: "No Google account. Add one for its calendar, tasks and mail.",
  },
];
export const signingIn = (brand: string) => `Finish signing in to ${brand} in your browser…`;
export const REMOVING = "Removing…";
export const READ_ONLY =
  "Schedules that start on an email read an account’s inbox. A chat can search and read mail, write drafts, and mark, move or trash messages. JAI never sends, replies to or forwards mail.";
/** What a failed sign-in says: a refusal in words, anything else as it came. */
export function signInFailed(error: unknown, brand = "Google"): string {
  const text = cleanIpcErrorMessage(error);
  return /access_denied|denied|cancel|didn.t give JAI access/i.test(text)
    ? `${brand} didn’t give JAI access. Nothing was added.`
    : `Nothing was added. ${text}`;
}
export const usedBy = (n: number) =>
  n ? `Used by ${n} schedule${n === 1 ? "" : "s"}` : "Not used by a schedule";
const names = (list: string[]) =>
  list.length > 3
    ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more`
    : new Intl.ListFormat("en", { type: "conjunction" }).format(list);
/**
 * The Remove confirmation's sentence: the schedules that stop, or that JAI stops reading the inbox; and for a default, who takes its
 * place.
 */
export const removeText = (schedules: string[], next?: { brand: string; address: string }) => {
  const stops = schedules.length
    ? `JAI signs it out. ${names(schedules)} ${schedules.length === 1 ? "stops" : "stop"} until you add it again.`
    : "JAI signs it out and stops using this account.";
  return next
    ? `${stops} New ${next.brand} events, todos and drafts then go to ${next.address}.`
    : stops;
};

const blockNames = (account: AccountInfo) =>
  [
    account.blocks.calendar && "Calendar",
    account.provider === "google"
      ? account.blocks.tasks && "Tasks"
      : account.blocks.tasks && "To Do",
    account.blocks.mail && "Mail",
  ].filter((name): name is string => Boolean(name));

/**
 * What a row says after its state: what JAI uses of the account, and what a grant without something leaves off. `waiting` is the
 * email schedules that read this account and are on.
 */
export function accountDetail(account: AccountInfo, uses: number, waiting: number) {
  const brand = account.provider === "google" ? "Google" : "Microsoft";
  const plural = (n: number) => `${n} schedule${n === 1 ? "" : "s"}`;
  if (account.state === "reconnect")
    return {
      state: "Signed out",
      detail: `${brand} stopped JAI’s access.${waiting ? ` ${plural(waiting)} wait${waiting === 1 ? "s" : ""}.` : ""}`,
      signIn: "Sign back in",
    };
  const have = blockNames(account);
  // The first Gmail sign-in, moved over, has Mail only.
  if (
    account.provider === "google" &&
    account.blocks.mail &&
    !account.blocks.calendar &&
    !account.blocks.tasks
  )
    return {
      state: "Connected",
      detail: "Mail only · sign in again to add Calendar and Tasks",
      signIn: "Sign in again",
    };
  if (account.missing.length) {
    const noMail = account.missing.includes("Mail");
    return {
      state: "Connected",
      detail: `${have.join(" · ") || "Nothing yet"} · no ${names(account.missing).replace(" and ", " or ")}${
        noMail && waiting ? `: ${plural(waiting)} wait${waiting === 1 ? "s" : ""}` : ""
      }`,
      signIn: "Sign in again",
    };
  }
  return {
    state: "Connected",
    detail: `${have.join(" · ")}${uses ? ` · used by ${plural(uses)}` : ""}`,
    signIn: undefined,
  };
}

type Picked = {
  id: string;
  address: string;
  text: string;
  tone: Tone;
  /** Mail only: it can take neither an event nor a todo. */
  disabled?: boolean;
};

/** A button naming the account picked, opening the others: each with its colour's dot. */
function AccountPick({
  label,
  options,
  value,
  text,
  heading,
  disabled,
  onPick,
}: {
  label: string;
  options: Picked[];
  value: string | null;
  /** What the button says of the one picked. */
  text: (picked: Picked) => string;
  heading?: string;
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const picked = options.find((o) => o.id === value);
  const items = (
    <DropdownMenuRadioGroup value={value ?? ""} onValueChange={(id) => onPick(String(id))}>
      {options.map((option) => (
        <DropdownMenuRadioItem
          key={option.id}
          value={option.id}
          disabled={option.disabled}
          closeOnClick
        >
          <AccountDot tone={option.tone} />
          <span className="truncate">{option.text}</span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="max-w-full min-w-0 shrink gap-1.5"
            disabled={disabled}
            aria-label={`${label}: ${picked ? text(picked) : "none"}`}
          />
        }
      >
        {picked && <AccountDot tone={picked.tone} />}
        <span className="truncate">{picked ? text(picked) : "Choose an account"}</span>
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto min-w-(--anchor-width)" align="end">
        {heading ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{heading}</DropdownMenuLabel>
            {items}
          </DropdownMenuGroup>
        ) : (
          items
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A sign-in outlives the section: the main process waits up to five minutes for the provider, and Settings may be closed or another
 * section opened meanwhile. It is kept here, so coming back shows it still waiting, or how it ended, and "+" can't start a second one.
 */
const signInState: {
  pending: Provider | null;
  error: { provider: Provider; text: string } | null;
  notice: { provider: Provider; text: string } | null;
} = { pending: null, error: null, notice: null };
const signInListeners = new Set<() => void>();
const signInChanged = () => {
  version++;
  signInListeners.forEach((listener) => listener());
};
let version = 0;
const useSignIn = () => {
  React.useSyncExternalStore(
    (listener) => {
      signInListeners.add(listener);
      return () => signInListeners.delete(listener);
    },
    () => version,
  );
  return signInState;
};
function startSignIn(api: AccountsAPI, provider: Provider) {
  if (signInState.pending) return;
  const brand = cards.find((c) => c.provider === provider)!.brand;
  signInState.error = null;
  signInState.notice = null;
  signInState.pending = provider;
  api.accounts
    .connect(provider)
    .then(
      (done) => {
        // A new grant that lacked something the account had left its sign-in as it was.
        if (done.kept)
          signInState.notice = {
            provider,
            text: `Nothing changed for ${done.address}: this sign-in lacked ${names(done.lacked).replace(" and ", " or ")}, which it has now. Sign in again and leave everything ticked.`,
          };
      },
      (e) => {
        signInState.error = { provider, text: signInFailed(e, brand) };
      },
    )
    .finally(() => {
      signInState.pending = null;
      signInChanged();
    });
  signInChanged();
}

export function AccountsSettings({ api }: { api?: AccountsAPI }) {
  const [overview, setOverview] = React.useState<AccountsOverview | "checking" | "unavailable">(
    "checking",
  );
  // The schedules, to say which accounts are used and which wait.
  const [schedules, setSchedules] = React.useState<
    { name: string; on: boolean; account: string }[]
  >([]);
  const [removing, setRemoving] = React.useState<Provider | null>(null);
  const [removeError, setRemoveError] = React.useState<{ provider: Provider; text: string } | null>(
    null,
  );
  // The account the confirmation names, kept while it is open even if a change clears its row.
  const [confirming, setConfirming] = React.useState<AccountInfo | null>(null);
  const sign = useSignIn();
  // The colours are the Planner's own setting, so one picked here is the calendars menu's too.
  const { prefs = NO_PREFS, setPrefs } = React.useContext(PlannerActionsContext);
  const toneOf = (address: string): Tone => prefs.accountTones[address] ?? "accent";
  const [coloring, setColoring] = React.useState<string>();
  const [pickError, setPickError] = React.useState<{ at: Provider | "either"; text: string }>();
  const rootRef = React.useRef<HTMLDivElement>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  // Where the keyboard goes once the button that started an action is gone: the card's "+".
  const focusNext = React.useRef<Provider | null>(null);

  const readSchedules = React.useCallback(
    async (legacy: string | null) => {
      if (!api) return;
      try {
        const { schedules } = await api.schedules.list();
        setSchedules(
          schedules
            .filter((s) => s.trigger?.kind === "email")
            // One for each mailbox a schedule reads, which is one for each source unless two read the same.
            .flatMap((s) =>
              [
                ...new Set(
                  emailSources(s.trigger as EmailTrigger).map((source) =>
                    String(source.account || legacy || "").toLowerCase(),
                  ),
                ),
              ].map((account) => ({ name: s.name, on: s.enabled !== false, account })),
            ),
        );
      } catch {
        setSchedules([]);
      }
    },
    [api],
  );
  const read = React.useCallback(async () => {
    if (!api) return setOverview("unavailable");
    try {
      const found = await api.accounts.list();
      setOverview(found);
      await readSchedules(found.legacy);
    } catch {
      setOverview("unavailable");
    }
  }, [api, readSchedules]);
  const legacy = typeof overview === "object" ? overview.legacy : null;
  React.useEffect(() => {
    void read();
    if (!api) return;
    // An account added or removed elsewhere (a schedule's banner, another window); a schedule made, changed or deleted.
    const offAccounts = api.accounts.onChange(() => void read());
    const offSchedules = api.schedules.onChange((event) => {
      if (event?.type !== "wake" && event?.type !== "accounts") void readSchedules(legacy);
    });
    return () => {
      offAccounts();
      offSchedules();
    };
  }, [api, read, readSchedules, legacy]);
  const focusAfter = React.useCallback(() => {
    requestAnimationFrame(() => {
      const provider = focusNext.current;
      focusNext.current = null;
      const root = rootRef.current;
      const active = document.activeElement;
      if (!provider || !root || (active && active !== document.body && !root.contains(active)))
        return;
      root
        .querySelector<HTMLElement>(`[data-account-card="${provider}"] [data-add-account]`)
        ?.focus();
    });
  }, []);
  // A sign-in that ended while this section was open, or before it opened again: read the accounts as they are now.
  const wasSigningIn = React.useRef(sign.pending);
  React.useEffect(() => {
    if (wasSigningIn.current && !sign.pending) void read().then(focusAfter);
    wasSigningIn.current = sign.pending;
  }, [sign.pending, read, focusAfter]);

  const signInHere = (event: React.MouseEvent<HTMLButtonElement>, provider: Provider) => {
    if (!api) return;
    triggerRef.current = event.currentTarget;
    setRemoveError(null);
    focusNext.current = provider;
    startSignIn(api, provider);
  };
  const remove = async () => {
    if (!api || !confirming) return;
    const account = confirming;
    setConfirming(null);
    setRemoving(account.provider);
    setRemoveError(null);
    focusNext.current = account.provider;
    try {
      await api.accounts.disconnect(account.id);
    } catch (e) {
      setRemoveError({
        provider: account.provider,
        text: `Couldn’t remove it. ${cleanIpcErrorMessage(e)}`,
      });
    } finally {
      await read();
      setRemoving(null);
      focusAfter();
    }
  };

  const pick = async (at: Provider | "either", run: () => Promise<void> | undefined) => {
    setPickError(undefined);
    try {
      await run();
    } catch (e) {
      setPickError({ at, text: cleanIpcErrorMessage(e) });
    }
    await read();
  };

  const loaded = typeof overview === "object" ? overview : null;
  const defaults = api?.accounts.setDefault ? loaded?.defaults : undefined;
  const brandOf = (provider: Provider) => cards.find((c) => c.provider === provider)!.title;
  const defaultOf = (provider: Provider) =>
    loaded?.accounts.find((a) => a.id === defaults?.[provider]);
  // Both connected: which one's default takes what names neither account nor provider.
  const either = cards.flatMap(({ provider }) => {
    const account = defaultOf(provider);
    return account
      ? [
          {
            id: provider,
            address: account.address,
            text: `${brandOf(provider)} · ${account.address}`,
            tone: toneOf(account.address),
          },
        ]
      : [];
  });
  const busy = Boolean(sign.pending) || removing !== null;
  // The email schedules that read a Google account; those that are on wait for it or stop without it.
  const usedOf = (account: AccountInfo) =>
    account.provider === "google"
      ? schedules.filter((s) => s.account === account.address.toLowerCase())
      : [];
  const waitingOn = (account: AccountInfo) => usedOf(account).filter((s) => s.on);
  return (
    <TooltipProvider delay={300}>
      <div ref={rootRef}>
        {either.length > 1 && (
          <article className="provider-card" aria-label="New items">
            <Card size="sm">
              <CardHeader>
                <CardTitle role="heading" aria-level={3}>
                  New events, todos and drafts
                </CardTitle>
                <CardDescription className="text-xs">
                  When you name no account and no provider
                </CardDescription>
              </CardHeader>
              <CardContent>
                <AccountPick
                  label="Account for new items"
                  heading="Each provider’s default"
                  options={either}
                  value={defaults?.provider ?? null}
                  text={(picked) => picked.text}
                  disabled={busy}
                  onPick={(provider) =>
                    void pick("either", () =>
                      api?.accounts.setDefaultProvider?.(provider as Provider),
                    )
                  }
                />
                {pickError?.at === "either" && (
                  <p role="alert" className="mt-2 text-xs text-destructive">
                    {pickError.text}
                  </p>
                )}
              </CardContent>
            </Card>
          </article>
        )}
        {cards.map(({ provider, title, brand, note }) => {
          const accounts = loaded?.accounts.filter((a) => a.provider === provider) ?? [];
          const noClient = !accounts.length && loaded?.clients[provider];
          const error =
            (sign.error?.provider === provider ? sign.error.text : "") ||
            (removeError?.provider === provider ? removeError.text : "");
          return (
            <article
              key={provider}
              className="provider-card"
              data-account-card={provider}
              aria-label={title}
            >
              <Card size="sm">
                <CardHeader>
                  <CardTitle role="heading" aria-level={3}>
                    {title}
                  </CardTitle>
                  <CardAction className="provider-actions">
                    <IconAction
                      data-add-account
                      label={`Add ${title} account`}
                      disabled={busy || !loaded || Boolean(loaded.clients[provider]) || !api}
                      focusableWhenDisabled
                      onClick={(event) => signInHere(event, provider)}
                    >
                      <Plus aria-hidden="true" />
                    </IconAction>
                  </CardAction>
                </CardHeader>
                <CardContent>
                  {accounts.length ? (
                    <div className="provider-accounts">
                      {accounts.map((account) => {
                        const { state, detail, signIn } = accountDetail(
                          account,
                          usedOf(account).length,
                          waitingOn(account).length,
                        );
                        const open = coloring === account.id;
                        return (
                          <React.Fragment key={account.id}>
                            <div className="provider-account">
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-xs"
                                className="self-start"
                                aria-label={`Colour for ${account.address}`}
                                aria-expanded={open}
                                title="Colour"
                                disabled={!setPrefs}
                                onClick={() => setColoring(open ? undefined : account.id)}
                              >
                                <AccountDot tone={toneOf(account.address)} className="size-3!" />
                              </Button>
                              <div className="min-w-0 flex-1">
                                <div className="provider-account-name">{account.address}</div>
                                <div className="text-xs text-muted-foreground" role="status">
                                  <span
                                    className={
                                      state === "Connected" ? "" : "text-[color:var(--t-orange)]"
                                    }
                                  >
                                    {state}
                                  </span>
                                  {detail ? ` · ${detail}` : ""}
                                </div>
                              </div>
                              <div className="provider-actions">
                                {signIn && (
                                  <IconAction
                                    label={`${signIn} ${account.address}`}
                                    disabled={busy}
                                    focusableWhenDisabled
                                    onClick={(event) => signInHere(event, provider)}
                                  >
                                    <LogIn aria-hidden="true" />
                                  </IconAction>
                                )}
                                <IconAction
                                  label={`Remove ${account.address}`}
                                  data-remove-account
                                  disabled={busy}
                                  focusableWhenDisabled
                                  onClick={(event) => {
                                    triggerRef.current = event.currentTarget;
                                    setConfirming(account);
                                  }}
                                >
                                  <Trash2 aria-hidden="true" />
                                </IconAction>
                              </div>
                            </div>
                            {open && (
                              <div className="[&_.pl-colors]:m-0 [&_.pl-colors]:mb-2 [&_.pl-colors]:ml-9 [&_.pl-colors]:w-fit">
                                <ColorMenu
                                  label={`Colour for ${account.address}`}
                                  tone={toneOf(account.address)}
                                  onPick={(tone) => {
                                    setColoring(undefined);
                                    setPrefs?.({
                                      ...prefs,
                                      accountTones: {
                                        ...prefs.accountTones,
                                        [account.address]: tone,
                                      },
                                    });
                                  }}
                                />
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="provider-detail" role="status">
                      {overview === "checking"
                        ? "Checking…"
                        : overview === "unavailable"
                          ? "Couldn’t check accounts. Open Settings again to retry."
                          : noClient || note}
                    </p>
                  )}
                  {sign.pending === provider && (
                    <p className="provider-detail" role="status">
                      {signingIn(brand)}
                    </p>
                  )}
                  {removing === provider && (
                    <p className="provider-detail" role="status">
                      {REMOVING}
                    </p>
                  )}
                  {sign.notice?.provider === provider && (
                    <p className="provider-detail" role="status">
                      {sign.notice.text}
                    </p>
                  )}
                  {error && (
                    <p role="alert" className="mt-2 text-sm break-words text-destructive">
                      {error}
                    </p>
                  )}
                </CardContent>
                {defaults && accounts.length > 1 && (
                  <CardFooter className="flex-col items-stretch gap-1 border-t border-border">
                    <div className="flex items-center justify-between gap-3">
                      <span className="shrink-0 text-[13px]">Default account</span>
                      <AccountPick
                        label={`Default ${title} account`}
                        options={accounts.map((a) => {
                          const mailOnly = !a.blocks.calendar && !a.blocks.tasks;
                          return {
                            id: a.id,
                            address: a.address,
                            text: mailOnly ? `${a.address} · mail only` : a.address,
                            tone: toneOf(a.address),
                            disabled: mailOnly,
                          };
                        })}
                        value={defaults[provider]}
                        text={(picked) => picked.address}
                        disabled={busy}
                        onPick={(id) => void pick(provider, () => api?.accounts.setDefault?.(id))}
                      />
                    </div>
                    {defaultOf(provider)?.state === "reconnect" && (
                      <p className="text-xs text-[color:var(--t-orange)]">
                        Signed out. New {title} items wait until you sign back in.
                      </p>
                    )}
                    {pickError?.at === provider && (
                      <p role="alert" className="text-xs text-destructive">
                        {pickError.text}
                      </p>
                    )}
                  </CardFooter>
                )}
              </Card>
            </article>
          );
        })}
        {api?.reminders && (
          <RemindersSettings
            api={api.reminders}
            onSystemSettings={() => void api.permissions?.open("reminders")}
          />
        )}
        <AlertDialog
          open={confirming !== null}
          onOpenChange={(open) => !open && setConfirming(null)}
        >
          <AlertDialogContent initialFocus={cancelRef} finalFocus={triggerRef}>
            <AlertDialogHeader>
              <AlertDialogTitle className="break-words">{`Remove ${confirming?.address}?`}</AlertDialogTitle>
              <AlertDialogDescription className="break-words">
                {removeText(
                  confirming ? waitingOn(confirming).map((s) => s.name) : [],
                  confirming &&
                    confirming.id === defaults?.[confirming.provider] &&
                    defaults.successor[confirming.provider]
                    ? {
                        brand: brandOf(confirming.provider),
                        address: defaults.successor[confirming.provider]!,
                      }
                    : undefined,
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel ref={cancelRef}>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={() => void remove()}>
                Remove
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      <p className="provider-detail">{READ_ONLY}</p>
    </TooltipProvider>
  );
}

/** Tests only: forget a sign-in a test left behind. */
export function resetSignInForTests() {
  signInState.pending = null;
  signInState.error = null;
  signInState.notice = null;
  signInChanged();
}
