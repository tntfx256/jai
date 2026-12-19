import * as React from "react";
import {
  AccountSheetBody,
  AccountsPageScreen,
  disconnectText,
  hasOf,
  providerName,
  type AccountItem,
} from "@jai/phone-ui/accounts-parts";
import type { Platform } from "@jai/phone-ui/parts";
import { ConfirmSheetBody, SignInFailed, SigningIn } from "@jai/phone-ui/settings-parts";
import type { PhoneBridge } from "../../host/bridge.ts";
import { navigation, useNavigation } from "../nav.ts";
import { errorText } from "../send.ts";
import { SheetHost } from "../sheet-host.tsx";
import { usePhone } from "../state.ts";

type Overview = Awaited<ReturnType<PhoneBridge["accounts"]["list"]>>;
type Provider = "google" | "microsoft";

/** The accounts as the page and Settings read them: the overview, again whenever the host says an account changed. */
export function useAccounts() {
  const { bridge, client } = usePhone();
  const [overview, setOverview] = React.useState<Overview>();
  const read = React.useCallback(
    () =>
      bridge.accounts
        .list()
        .then((next) => setOverview(next))
        .catch(() => {}),
    [bridge],
  );
  React.useEffect(() => {
    let alive = true;
    const again = () => alive && void read();
    again();
    const off = client.onChange((change) => change.kind === "accounts" && again());
    return () => {
      alive = false;
      off();
    };
  }, [client, read]);
  return { overview, read };
}

/** An account as the page's parts draw it. */
export function itemOf(account: Overview["accounts"][number], overview: Overview): AccountItem {
  return {
    id: account.id,
    provider: account.provider,
    address: account.address,
    state: account.state,
    has: hasOf(account.blocks),
    isDefault: overview.defaults[account.provider] === account.id,
    // An account with Mail only cannot be a default (the host refuses it): the sheet does not offer it.
    canDefault: account.blocks.calendar || account.blocks.tasks,
  };
}

const isCancel = (text: string) => /aborted|cancelled/i.test(text);
const SIGN_IN_OPEN = /sign-in is already open/;
const NOTHING_SAVED = "Nothing was saved.";

/** Google and Microsoft: the accounts signed in on this phone, Add, and what a tap on an account does (default, sign in again, disconnect). */
export function AccountsPage({ platform }: { platform: Platform }) {
  const { bridge } = usePhone();
  const page = useNavigation();
  const { overview, read } = useAccounts();
  const [signing, setSigning] = React.useState<Provider>();
  // Read by the guard, not the state: two taps before React has drawn the first one's sign-in share one closure.
  const signingNow = React.useRef(false);
  const [failed, setFailed] = React.useState<{ provider: Provider; text: string }>();
  const [sheetError, setSheetError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  // A call that ends after its sheet has closed (or another has opened) must not write into the next one.
  const sheetNo = React.useRef(0);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  React.useEffect(() => {
    sheetNo.current++;
    setSheetError(undefined);
    setBusy(false);
  }, [page.sheet, page.arg]);

  const signIn = async (provider: Provider) => {
    if (signingNow.current) return;
    signingNow.current = true;
    setFailed(undefined);
    setSigning(provider);
    try {
      await bridge.accounts.connect(provider);
    } catch (e) {
      const text = errorText(e);
      // Cancel is the person's own: it is not a failure. A sign-in the page lost track of (it was left and come back to) is ended, so
      // the next tap starts a new one.
      if (SIGN_IN_OPEN.test(text)) void bridge.cancelSignIn(provider).catch(() => {});
      if (alive.current && !isCancel(text)) setFailed({ provider, text });
    } finally {
      signingNow.current = false;
      if (alive.current) setSigning(undefined);
      await read();
    }
  };

  const accounts = overview?.accounts ?? [];
  const items = overview ? accounts.map((account) => itemOf(account, overview)) : [];
  const open = page.sheet === "account" ? items.find((a) => a.id === page.arg) : undefined;
  const closing = React.useRef<AccountItem | undefined>(undefined);
  if (open) closing.current = open;
  const shown = open ?? closing.current;
  const [confirmAction, confirmId] = [(page.arg ?? "").split(":")[0], (page.arg ?? "").slice(11)];
  const disconnecting =
    page.sheet === "confirm" ? items.find((a) => a.id === confirmId) : undefined;
  const lastDisconnecting = React.useRef<AccountItem | undefined>(undefined);
  if (disconnecting) lastDisconnecting.current = disconnecting;
  const target = disconnecting ?? lastDisconnecting.current;

  const act = async (run: () => Promise<unknown>, close = true) => {
    const mine = sheetNo.current;
    if (busy) return;
    setBusy(true);
    setSheetError(undefined);
    try {
      await run();
      if (close) await navigation.closeSheet();
      await read();
    } catch (e) {
      if (mine !== sheetNo.current) return;
      setSheetError(errorText(e));
      setBusy(false);
    }
  };

  const notice = signing ? (
    <SigningIn
      provider={providerName(signing)}
      onCancel={() => void bridge.cancelSignIn(signing).catch(() => {})}
    />
  ) : failed ? (
    <SignInFailed title={`${providerName(failed.provider)} didn’t sign in`}>
      {failed.text} {NOTHING_SAVED}
    </SignInFailed>
  ) : undefined;

  return (
    <>
      <AccountsPageScreen
        platform={platform}
        accounts={items}
        notice={notice}
        notSetUp={(["google", "microsoft"] as const).filter((p) => overview?.clients[p])}
        onAccount={(id) => navigation.openSheet("account", id)}
        onAdd={(provider) => void signIn(provider)}
        onBack={navigation.back}
        onTab={navigation.openTab}
      />
      <SheetHost open={page.sheet === "account"} label="Account">
        {shown && (
          <>
            <AccountSheetBody
              account={shown}
              onDefault={() => void act(() => bridge.accounts.setDefault(shown.id))}
              onReconnect={() => void navigation.closeSheet().then(() => signIn(shown.provider))}
              onDisconnect={() =>
                void navigation
                  .closeSheet()
                  .then(() => navigation.openSheet("confirm", `disconnect:${shown.id}`))
              }
            />
            {sheetError && (
              <p role="alert" className="m-0 px-4 text-sm text-destructive">
                {sheetError}
              </p>
            )}
          </>
        )}
      </SheetHost>
      <SheetHost open={page.sheet === "confirm" && confirmAction === "disconnect"} label="Confirm">
        {target && (
          <ConfirmSheetBody
            title={`Disconnect ${target.address}?`}
            text={disconnectText(target.provider)}
            confirm="Disconnect"
            error={sheetError}
            busy={busy}
            onCancel={() => void navigation.closeSheet()}
            onConfirm={() => void act(() => bridge.accounts.disconnect(target.id))}
          />
        )}
      </SheetHost>
    </>
  );
}
