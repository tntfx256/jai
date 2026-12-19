import * as React from "react";
import { pickerModelRoutes } from "@jai/plugin-api/models";
import { activeTheme } from "@tntfx/jai-theme";
import { Button } from "@jai/ui/components/ui/button";
import { CardContent, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import { ThemeSettings } from "@jai/ui/components/ui/theme-settings";
import { SettingsAloneScreen, type SettingsDetails } from "@jai/phone-ui/screens";
import { accountsSummary } from "@jai/phone-ui/accounts-parts";
import { ChoiceSheetBody, EraseSheetBody } from "@jai/phone-ui/settings-parts";
import type { Platform } from "@jai/phone-ui/parts";
import {
  appearance,
  eraseThemeAppearance,
  getThemeAppearance,
  saveThemeAppearance,
  setAppearance,
  subscribeThemeAppearance,
  type Appearance,
} from "../appearance.ts";
import { navigation, useNavigation } from "../nav.ts";
import { errorText } from "../send.ts";
import { SheetHost } from "../sheet-host.tsx";
import { usePhone, useView } from "../state.ts";
import { useAccounts } from "./AccountsPage.tsx";

/** The subscription models the phone can offer Quick and Reasoning (the same list the Mac's Settings uses). */
export function useSubscriptionRoutes() {
  const { bridge } = usePhone();
  const { model } = useView();
  const [routes, setRoutes] = React.useState<{ provider: string; model: string }[] | undefined>();
  React.useEffect(() => {
    let alive = true;
    void bridge
      .routes()
      .then((all) => {
        const list = (all as unknown as { billing?: string }[]).filter((r) => r.billing !== "key");
        if (alive) setRoutes(pickerModelRoutes(list as never) as never);
      })
      .catch(() => alive && setRoutes([]));
    return () => {
      alive = false;
    };
  }, [bridge, model]);
  return routes;
}

const INSTRUCTIONS = [
  { name: "JAI", tag: "jai@1", detail: "JAI’s own instructions" },
  { name: "None", tag: "none@1", detail: "Only what you write" },
];
const MEMORY = [
  { name: "On", tag: "learned@4", detail: "JAI remembers what you teach it" },
  { name: "Off", tag: "none@1", detail: "Nothing is recalled or saved" },
];
const APPEARANCE: { name: string; value: Appearance }[] = [
  { name: "System", value: "system" },
  { name: "Light", value: "light" },
  { name: "Dark", value: "dark" },
];
const nameOf = (value: Appearance) => APPEARANCE.find((a) => a.value === value)!.name;

type Settings = { instructions?: string | null; memory?: string | null };

/** How long "This phone is erased" is shown before the app starts again as new. */
export const ERASED_MS = 1500;
// A closed Core host is never asked to erase twice if local theme storage needs a separate retry.
let localErasePending = false;

/** Settings: the rows whose values are known, and the sheets behind them (Instructions, Memory, Appearance, Erase). */
export function SettingsTab({ platform }: { platform: Platform }) {
  const { bridge } = usePhone();
  const view = useView();
  const page = useNavigation();
  const [settings, setSettings] = React.useState<Settings>({});
  const [look, setLook] = React.useState<Appearance>(appearance());
  const themes = React.useSyncExternalStore(subscribeThemeAppearance, getThemeAppearance);
  const selectedTheme = activeTheme(themes.store);
  const [error, setError] = React.useState<string>();
  const [erase, setErase] = React.useState<"ask" | "running" | "done" | "refused" | "partial">(
    localErasePending ? "partial" : "ask",
  );
  const [eraseError, setEraseError] = React.useState<string>();
  const subscriptions = useSubscriptionRoutes();
  const { overview } = useAccounts();
  React.useEffect(() => {
    let alive = true;
    void bridge
      .getSettings()
      .then((next) => alive && setSettings(next as unknown as Settings))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge]);
  const save = async (key: "instructions" | "memory", value: string) => {
    setError(undefined);
    try {
      setSettings((await bridge.setSetting(key, value)) as unknown as Settings);
      await navigation.closeSheet();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const instructions = settings.instructions === "none@1" ? "None" : "JAI";
  const memory = settings.memory === "none@1" ? "Off" : "On";
  const hasModels = subscriptions === undefined || subscriptions.length > 0;
  const details: SettingsDetails = {
    mac: "No Mac. Linking comes in a later version.",
    accounts: overview ? accountsSummary(overview.accounts) : "",
    providers: view.model === "ready" ? "Ready" : view.model === "none" ? "No model yet" : "",
    model: hasModels ? "Automatic" : "Needs a ChatGPT sign-in",
    instructions,
    memory,
    appearance: selectedTheme ? `${selectedTheme.name} · ${nameOf(look)}` : nameOf(look),
  };
  if (!details.providers) delete details.providers;
  // Not drawn until the accounts are read: a row that says "Not connected" for a moment would be a claim.
  if (!details.accounts) delete details.accounts;
  // What a sheet showed (a refusal, an error) is gone when it closes, however it was dismissed; an erase that runs or is done stays.
  React.useEffect(() => {
    setError(undefined);
    if (page.sheet === undefined)
      setErase((state) =>
        state === "running" || state === "done" || state === "partial" ? state : "ask",
      );
    if (page.sheet === undefined && !localErasePending) setEraseError(undefined);
  }, [page.sheet, page.arg]);
  const doErase = async () => {
    setErase("running");
    setEraseError(undefined);
    if (!localErasePending) {
      try {
        await bridge.eraseAll();
        localErasePending = true;
      } catch (e) {
        const text = errorText(e);
        setErase(/reply is still running/.test(text) ? "refused" : "ask");
        if (!/reply is still running/.test(text)) setEraseError(text);
        return;
      }
    }
    try {
      eraseThemeAppearance();
    } catch {
      setErase("partial");
      return;
    }
    localErasePending = false;
    setErase("done");
    // The host is closed and local theme storage is cleared: only now is this a complete erase.
    setTimeout(() => location.reload(), ERASED_MS);
  };
  return (
    <>
      <SettingsAloneScreen
        platform={platform}
        details={details}
        actions={{
          providers: () => navigation.openPage("providers"),
          accounts: details.accounts ? () => navigation.openPage("accounts") : undefined,
          model: hasModels ? () => navigation.openPage("model") : undefined,
          instructions: () => navigation.openSheet("choice", "instructions"),
          memory: () => navigation.openSheet("choice", "memory"),
          appearance: () => navigation.openSheet("choice", "appearance"),
          erase: () => navigation.openSheet("erase"),
        }}
        onTab={navigation.openTab}
      />
      <SheetHost open={page.sheet === "choice" && page.arg === "instructions"} label="Instructions">
        <ChoiceSheetBody
          title="Instructions"
          selected={instructions}
          options={INSTRUCTIONS}
          onPick={(name) =>
            void save("instructions", INSTRUCTIONS.find((o) => o.name === name)!.tag)
          }
        />
        {error && (
          <p role="alert" className="m-0 px-4 text-sm text-destructive">
            {error}
          </p>
        )}
      </SheetHost>
      <SheetHost open={page.sheet === "choice" && page.arg === "memory"} label="Memory">
        <ChoiceSheetBody
          title="Memory"
          selected={memory}
          options={MEMORY}
          onPick={(name) => void save("memory", MEMORY.find((o) => o.name === name)!.tag)}
        />
        {error && (
          <p role="alert" className="m-0 px-4 text-sm text-destructive">
            {error}
          </p>
        )}
      </SheetHost>
      <SheetHost
        open={page.sheet === "choice" && page.arg === "appearance"}
        label="Appearance"
        cardClassName="max-h-[calc(100dvh_-_var(--kb,0px)_-_var(--safe-area-inset-top,env(safe-area-inset-top)))] overflow-auto"
      >
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-lg">Appearance</CardTitle>
          <Button
            variant="ghost"
            className="min-h-12 min-w-12"
            onClick={() => void navigation.closeSheet()}
          >
            Done
          </Button>
        </CardHeader>
        <ChoiceSheetBody
          title="Mode"
          selected={nameOf(look)}
          options={APPEARANCE}
          onPick={(name) => {
            const next = APPEARANCE.find((option) => option.name === name)?.value;
            if (next) {
              setAppearance(next);
              setLook(next);
            }
          }}
        />
        <CardContent>
          <ThemeSettings
            snapshot={themes}
            save={saveThemeAppearance}
            devicePicker
            touch
            formatError={errorText}
          />
        </CardContent>
      </SheetHost>
      <SheetHost open={page.sheet === "erase"} label="Erase all data">
        <EraseSheetBody
          state={erase}
          error={eraseError}
          onCancel={() => void navigation.closeSheet()}
          onErase={() => void doErase()}
        />
      </SheetHost>
    </>
  );
}
