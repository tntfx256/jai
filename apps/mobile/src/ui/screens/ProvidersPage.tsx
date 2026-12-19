import * as React from "react";
import { Loader2, LogIn } from "lucide-react";
import { Body, Group, Screen, TabBar, TopBar, type Platform } from "@jai/phone-ui/parts";
import {
  ConfirmSheetBody,
  KeySheetBody,
  ProviderRow,
  RowAction,
  SignInFailed,
  SigningIn,
  type ProviderState,
} from "@jai/phone-ui/settings-parts";
import { navigation, useNavigation } from "../nav.ts";
import { errorText } from "../send.ts";
import { SheetHost } from "../sheet-host.tsx";
import { usePhone, useView } from "../state.ts";

type Status = {
  id: string;
  status: string;
  detail?: string;
  email?: string;
  account?: string;
  profileId?: string;
  needsConsent?: boolean;
};
type Reading =
  | { phase: "checking" }
  | { phase: "ready"; statuses: Status[]; tavily: "set" | "missing" | "unreadable" };

const LABELS: Record<string, string> = { openrouter: "OpenRouter", orcarouter: "OrcaRouter" };
const label = (provider: string) => (provider === "tavily" ? "Tavily" : LABELS[provider]);
const SIGNED_OUT_TEXT = "Nothing was saved. Try again.";

/** The key rows and what they say: a key that is kept, one that is not, one the keychain could not read. */
function keyRow(
  name: string,
  provider: string,
  stored: "set" | "missing" | "unreadable" | "unavailable" | "checking",
  detail: string | undefined,
  open: (provider: string) => void,
  remove: (provider: string) => void,
) {
  const state: ProviderState =
    stored === "set"
      ? "Key saved"
      : stored === "missing"
        ? "No key"
        : stored === "checking"
          ? "Checking…"
          : "Unavailable";
  return (
    <ProviderRow
      key={provider}
      name={name}
      state={state}
      detail={stored === "unreadable" ? "The keychain could not be read" : detail}
      action={
        stored === "set" ? (
          <>
            <RowAction onClick={() => open(provider)}>Replace</RowAction>
            <RowAction destructive onClick={() => remove(provider)}>
              Remove
            </RowAction>
          </>
        ) : stored === "missing" ? (
          <RowAction onClick={() => open(provider)}>Add key</RowAction>
        ) : undefined
      }
    />
  );
}

/** Providers: ChatGPT is signed in here, keys are typed here, Claude needs a Mac, and web search has its key. */
export function ProvidersPage({ platform }: { platform: Platform }) {
  const { bridge } = usePhone();
  const { recheckModel } = useView();
  const page = useNavigation();
  const [reading, setReading] = React.useState<Reading>({ phase: "checking" });
  const [signing, setSigning] = React.useState(false);
  const [failed, setFailed] = React.useState<string>();
  const [value, setValue] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [keyError, setKeyError] = React.useState<string>();
  const [confirmError, setConfirmError] = React.useState<string>();
  const [confirming, setConfirming] = React.useState(false);
  // A call that ends after its sheet has closed (or another has opened) must not write into the next one.
  const sheetNo = React.useRef(0);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const read = React.useCallback(async () => {
    const [statuses, plugins] = await Promise.all([
      bridge.providerStatus().catch(() => [] as Status[]),
      bridge.toolPlugins().catch(() => []),
    ]);
    const tavily = (
      plugins as {
        choices: { settings: { id: string; state: "set" | "missing" | "unreadable" }[] }[];
      }[]
    )
      .flatMap((family) => family.choices)
      .flatMap((choice) => choice.settings)
      .find((setting) => setting.id === "tavily")?.state;
    if (alive.current)
      setReading({
        phase: "ready",
        statuses: statuses as unknown as Status[],
        tavily: tavily ?? "missing",
      });
  }, [bridge]);
  React.useEffect(() => void read(), [read]);
  // What the sheets were showing is gone when they close.
  React.useEffect(() => {
    sheetNo.current++;
    setValue("");
    setSaving(false);
    setKeyError(undefined);
    setConfirmError(undefined);
    setConfirming(false);
  }, [page.sheet, page.arg]);
  const changed = async () => {
    await read();
    recheckModel();
  };

  const signIn = async (profileId?: string) => {
    setFailed(undefined);
    setSigning(true);
    try {
      await bridge.signInProvider("codex", profileId);
    } catch (e) {
      const text = errorText(e);
      // Cancel is the person's own: it is not a failure. A sign-in the page lost track of (it was left and come back to) is ended, so
      // the next tap starts a new one.
      if (/sign-in is already open/.test(text)) void bridge.cancelSignIn("codex").catch(() => {});
      if (alive.current && !/cancelled/i.test(text)) setFailed(text);
    } finally {
      if (alive.current) setSigning(false);
      await changed();
    }
  };
  const saveKey = async () => {
    const provider = page.arg ?? "";
    const mine = sheetNo.current;
    setSaving(true);
    setKeyError(undefined);
    try {
      if (provider === "tavily") await bridge.saveToolSecret("tavily", value);
      else await bridge.saveProviderKey(provider, value);
      await navigation.closeSheet();
      await changed();
    } catch (e) {
      if (mine !== sheetNo.current) return;
      setKeyError(errorText(e));
      setSaving(false);
    }
  };
  const confirm = async () => {
    const [action, subject] = (page.arg ?? "").split(":");
    const mine = sheetNo.current;
    if (confirming) return;
    setConfirming(true);
    setConfirmError(undefined);
    try {
      if (action === "signout") await bridge.signOutProviderAccount("codex", subject);
      else if (subject === "tavily") await bridge.removeToolSecret("tavily");
      else await bridge.removeProviderKey(subject);
      await navigation.closeSheet();
      await changed();
    } catch (e) {
      if (mine !== sheetNo.current) return;
      setConfirmError(errorText(e));
      setConfirming(false);
    }
  };

  const checking = reading.phase === "checking";
  const statuses = reading.phase === "ready" ? reading.statuses : [];
  const codex = statuses.find((row) => row.id === "codex");
  const stored = (id: string) =>
    checking
      ? ("checking" as const)
      : (() => {
          const row = statuses.find((s) => s.id === id);
          if (!row || row.status === "unavailable") return "unavailable" as const;
          return row.status === "connected" ? ("set" as const) : ("missing" as const);
        })();
  const openKey = (provider: string) => navigation.openSheet("key", provider);
  const removeKey = (provider: string) => navigation.openSheet("confirm", `remove:${provider}`);

  const chatgpt = (() => {
    if (checking) return <ProviderRow name="ChatGPT" state="Checking…" />;
    if (!codex || codex.status === "unavailable")
      return <ProviderRow name="ChatGPT" state="Unavailable" detail={codex?.detail} />;
    if (codex.needsConsent)
      return (
        <ProviderRow
          name="ChatGPT"
          state="Needs consent"
          detail="Allow JAI to use this plan"
          action={
            <RowAction disabled={signing} onClick={() => void signIn(codex.profileId)}>
              Continue with ChatGPT
            </RowAction>
          }
        />
      );
    if (codex.status === "connected")
      return (
        <ProviderRow
          name="ChatGPT"
          state="Connected"
          detail={codex.email ?? codex.account}
          action={
            codex.profileId ? (
              <RowAction
                destructive
                onClick={() => navigation.openSheet("confirm", `signout:${codex.profileId}`)}
              >
                Sign out
              </RowAction>
            ) : undefined
          }
        />
      );
    return (
      <ProviderRow
        name="ChatGPT"
        state="Not signed in"
        detail="Eligible requests use your ChatGPT plan"
        action={
          <RowAction disabled={signing} onClick={() => void signIn(codex.profileId)}>
            <LogIn /> Continue with ChatGPT
          </RowAction>
        }
      />
    );
  })();

  const sheetProvider = page.sheet === "key" ? (page.arg ?? "") : "";
  const [confirmAction, confirmSubject] = (page.arg ?? "").split(":");
  return (
    <Screen>
      <TopBar platform={platform} title="Providers" back="Settings" onBack={navigation.back} />
      <Body className="gap-1">
        {signing && (
          <div className="px-4 pb-2">
            <SigningIn onCancel={() => void bridge.cancelSignIn("codex").catch(() => {})} />
          </div>
        )}
        {failed && (
          <div className="px-4 pb-2">
            <SignInFailed title="ChatGPT didn’t sign in">
              {failed} {SIGNED_OUT_TEXT}
            </SignInFailed>
          </div>
        )}
        <Group title="Plans" footer="Signed in on this phone. A sign-in is never copied.">
          {chatgpt}
          <ProviderRow name="Claude" state="Not signed in" detail="Needs a Mac" />
        </Group>
        <Group title="Keys" footer="Typed on this phone. They stay in the keychain.">
          {keyRow("OpenRouter", "openrouter", stored("openrouter"), undefined, openKey, removeKey)}
          {keyRow("OrcaRouter", "orcarouter", stored("orcarouter"), undefined, openKey, removeKey)}
        </Group>
        <Group title="Web search" footer="Search and page reading use this key.">
          {keyRow(
            "Tavily",
            "tavily",
            checking ? "checking" : reading.phase === "ready" ? reading.tavily : "missing",
            undefined,
            openKey,
            removeKey,
          )}
        </Group>
        {signing && <Loader2 className="sr-only" aria-hidden />}
      </Body>
      <TabBar platform={platform} active="settings" onSelect={navigation.openTab} />
      <SheetHost open={page.sheet === "key"} label={`${label(sheetProvider) ?? "Provider"} key`}>
        <KeySheetBody
          provider={label(sheetProvider) ?? "Provider"}
          value={value}
          onChange={(next) => {
            setValue(next);
            setKeyError(undefined);
          }}
          state={saving ? "saving" : keyError ? "refused" : "empty"}
          message={keyError}
          note={
            sheetProvider === "tavily"
              ? "Paste a key. It is saved as typed and used the first time you search."
              : undefined
          }
          onCancel={() => void navigation.closeSheet()}
          onSave={() => void saveKey()}
        />
      </SheetHost>
      <SheetHost open={page.sheet === "confirm"} label="Confirm">
        {confirmAction === "signout" ? (
          <ConfirmSheetBody
            title="Sign out of ChatGPT?"
            text="This phone stops using your plan. Your chats stay."
            confirm="Sign out"
            error={confirmError}
            busy={confirming}
            onCancel={() => void navigation.closeSheet()}
            onConfirm={() => void confirm()}
          />
        ) : (
          <ConfirmSheetBody
            title={`Remove the ${label(confirmSubject ?? "") ?? ""} key?`}
            text="It is deleted from this phone. Chats that used it stay."
            confirm="Remove"
            error={confirmError}
            busy={confirming}
            onCancel={() => void navigation.closeSheet()}
            onConfirm={() => void confirm()}
          />
        )}
      </SheetHost>
    </Screen>
  );
}
