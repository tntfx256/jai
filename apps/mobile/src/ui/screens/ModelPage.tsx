import * as React from "react";
import { matchesModelKey, modelKey, modelLabel } from "@jai/plugin-api/models";
import { Body, Group, Row, Screen, TabBar, TopBar, type Platform } from "@jai/phone-ui/parts";
import { ChoiceSheetBody } from "@jai/phone-ui/settings-parts";
import { navigation, useNavigation } from "../nav.ts";
import { errorText } from "../send.ts";
import { SheetHost } from "../sheet-host.tsx";
import { usePhone } from "../state.ts";
import { useSubscriptionRoutes } from "./SettingsTab.tsx";

type Key = "automaticQuick" | "automaticReasoning";
const ROWS: { key: Key; arg: string; title: string; hint: string }[] = [
  { key: "automaticQuick", arg: "quick", title: "Quick", hint: "Used for simple requests." },
  {
    key: "automaticReasoning",
    arg: "reasoning",
    title: "Reasoning",
    hint: "Used for analysis, debugging and complex requests.",
  },
];
const AUTOMATIC = "Automatic";

/** Model: which model Automatic uses for a quick request and for a reasoning one (the Mac's Settings > Automatic, in two rows). */
export function ModelPage({ platform }: { platform: Platform }) {
  const { bridge } = usePhone();
  const page = useNavigation();
  const routes = useSubscriptionRoutes() ?? [];
  const [saved, setSaved] = React.useState<Partial<Record<Key, string | null>>>({});
  const [error, setError] = React.useState<string>();
  React.useEffect(() => {
    let alive = true;
    void bridge
      .getSettings()
      .then((s) => alive && setSaved(s as unknown as typeof saved))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge]);
  const options = [
    { name: AUTOMATIC },
    ...routes.map((route) => ({ name: modelLabel(route), key: modelKey(route as never) })),
  ];
  const nameOf = (stored: string | null | undefined) =>
    stored
      ? (routes.find((route) => matchesModelKey(route as never, stored)) &&
          modelLabel(routes.find((route) => matchesModelKey(route as never, stored))!)) ||
        "Saved model"
      : AUTOMATIC;
  const open = ROWS.find((row) => row.arg === page.arg);
  const choose = async (name: string) => {
    if (!open) return;
    const picked = options.find((option) => option.name === name) as { key?: string } | undefined;
    setError(undefined);
    try {
      setSaved((await bridge.setSetting(open.key, picked?.key ?? null)) as unknown as typeof saved);
      await navigation.closeSheet();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <Screen>
      <TopBar platform={platform} title="Model" back="Settings" onBack={navigation.back} />
      <Body className="gap-1">
        <Group footer="Automatic checks tool and effort support, and uses reported quota when available.">
          {ROWS.map((row) => (
            <Row
              key={row.key}
              title={row.title}
              detail={`${nameOf(saved[row.key])} · ${row.hint}`}
              wired
              onClick={() => navigation.openSheet("choice", row.arg)}
            />
          ))}
        </Group>
      </Body>
      <TabBar platform={platform} active="settings" onSelect={navigation.openTab} />
      <SheetHost open={page.sheet === "choice" && Boolean(open)} label={open?.title ?? "Model"}>
        <ChoiceSheetBody
          title={open?.title ?? "Model"}
          selected={nameOf(open ? saved[open.key] : null)}
          options={options}
          onPick={(name) => void choose(name)}
        />
        {error && (
          <p role="alert" className="m-0 px-4 text-sm text-destructive">
            {error}
          </p>
        )}
      </SheetHost>
    </Screen>
  );
}
