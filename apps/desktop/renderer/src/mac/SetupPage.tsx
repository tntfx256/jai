import * as React from "react";
import { Check, RefreshCw } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { PluginDetails, pluginStatus, ProviderConnection, useSlotChoice } from "./Marketplace";
import { Action, PublisherLabel, Row } from "./marketplace-controls";
import {
  catalogDescription,
  catalogGroup,
  catalogLabel,
  installedDescription,
  installedLabel,
  needsInput,
  pluginReady,
  type InstalledPlugin,
  type ListedEntry,
  type ModelSetting,
} from "./marketplace-types";
import type { MarketplaceController } from "./useMarketplace";
import type { ProviderAccountSummary, ProviderStatusSummary } from "@jai/plugin-api/contracts";

/** The parts a harness is made of, in JAI's own words, with an example where the name alone does not say it. */
const PARTS: Record<string, { title: string; line: string; example?: string }> = {
  model: { title: "Model", line: "The brain. It thinks, and decides what to do next." },
  context: { title: "Context", line: "The desk. What the brain has in front of it right now." },
  tools: { title: "Tools", line: "The hands. They read files, search the web and run commands." },
  memory: {
    title: "Memory",
    line: "What to know. JAI saves facts you tell it and uses them in later work.",
    example: "“We use pnpm, not npm.”",
  },
  skills: {
    title: "Skills",
    line: "How to do a job. A skill is a file with the steps, and JAI follows them.",
    example: "“How we write release notes.”",
  },
};

/** A place for one kind of part: dashed while it is empty, solid once a part is in it. */
function Socket({
  part,
  optional = false,
  filled = false,
  ready = false,
  children,
}: {
  part: "model" | "context" | "tools" | "memory" | "skills";
  optional?: boolean;
  filled?: boolean;
  ready?: boolean;
  children: React.ReactNode;
}) {
  const id = React.useId();
  const Heading = optional ? "h4" : "h3";
  const { title, line, example } = PARTS[part]!;
  return (
    <section aria-labelledby={id} data-socket={part} data-filled={filled || undefined}>
      <div className="flex items-baseline gap-2">
        <Heading id={id} className="text-[15px] font-semibold">
          {title}
        </Heading>
        {!optional && <span className="text-xs text-muted-foreground">Needed</span>}
        {ready && (
          <span className="ml-auto flex items-center gap-1 text-xs font-semibold text-[var(--t-green)]">
            <Check size={13} aria-hidden="true" /> Ready
          </span>
        )}
      </div>
      <p className="mb-2 text-[13px] text-[var(--t-muted)]">
        {line}
        {example && <span className="block">For example: {example}</span>}
      </p>
      <div
        className={
          filled
            ? "divide-y divide-border rounded-xl border border-border bg-card px-3 py-1"
            : "divide-y divide-border rounded-xl border border-dashed border-[color-mix(in_srgb,var(--fg2)_70%,transparent)] px-3 py-1"
        }
      >
        {children}
      </div>
    </section>
  );
}

/** One line in a socket, with an optional button at its end. */
function Line({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex min-h-[42px] items-center justify-between gap-3 py-1">
      <p className="min-w-0 text-[13px] text-muted-foreground">{children}</p>
      {action}
    </div>
  );
}

function More({
  children,
  onClick,
}: {
  children: React.ReactNode;
  onClick: (trigger: HTMLElement) => void;
}) {
  return (
    <div className="flex min-h-[42px] items-center py-1">
      <Button
        type="button"
        size="sm"
        variant="link"
        className="px-0 text-[var(--link)]"
        onClick={(event) => onClick(event.currentTarget)}
      >
        {children}
      </Button>
    </div>
  );
}

function Page({
  ready,
  waiting,
  error,
  onStart,
  extras,
  children,
}: {
  ready: boolean;
  /** Beside Start while it can't be pressed. */
  waiting: string;
  error?: string;
  onStart: () => void;
  /** The parts JAI runs without, below Start. */
  extras: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="h-full w-full min-w-0 overflow-auto" data-setup-page>
      <div className="mx-auto flex max-w-[560px] flex-col gap-[22px] px-5 py-7">
        <header>
          <h2 className="text-[22px] leading-tight font-semibold" tabIndex={-1} data-market-heading>
            {ready ? "Your JAI is built" : "Build your JAI"}
          </h2>
          <p className="text-[13px] text-[var(--t-muted)]">
            {ready ? "Swap or add parts at any time." : "JAI is the board. You choose the parts."}
          </p>
        </header>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {children}
        <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
          <p className="text-[13px] text-muted-foreground">
            {ready ? "Everything it needs is in." : waiting}
          </p>
          <Action primary={ready} disabled={!ready} onClick={onStart}>
            Start
          </Action>
        </div>
        <div className="flex flex-col gap-[22px] border-t border-border pt-5">
          <header>
            <h3 className="text-[17px] leading-tight font-semibold">Make it better</h3>
            <p className="text-[13px] text-[var(--t-muted)]">
              JAI runs without these. Add them now or later.
            </p>
          </header>
          {extras}
        </div>
      </div>
    </div>
  );
}

/** A source run without the Marketplace: its plugins are built in, so only a model is missing. */
export function SourceSetupPage({
  connected,
  error,
  onOpenProviders,
  onStart,
}: {
  connected: boolean;
  error?: string;
  onOpenProviders: (trigger: HTMLElement | null) => void;
  onStart: () => void;
}) {
  return (
    <Page
      ready={connected}
      waiting="Needs a model."
      error={error}
      onStart={onStart}
      extras={(["tools", "memory", "skills"] as const).map((part) => (
        <Socket key={part} part={part} optional filled>
          <Line>Built into this version</Line>
        </Socket>
      ))}
    >
      <Socket part="model" filled={connected} ready={connected}>
        <Line
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={(event) => onOpenProviders(event.currentTarget)}
            >
              Open Providers
            </Button>
          }
        >
          {connected ? "Connected" : "None yet."}
        </Line>
      </Socket>
      <Socket part="context" filled ready>
        <Line>Built into this version</Line>
      </Socket>
    </Page>
  );
}

type Connection = { status: ProviderStatusSummary["status"]; account?: string };
/** Which model plugins are connected and with which account, read again whenever the installed list is. */
function useConnections(market: MarketplaceController, plugins: InstalledPlugin[]) {
  const [connections, setConnections] = React.useState<Record<string, Connection>>({});
  const { api, installed } = market;
  const lineages = plugins
    .filter(pluginReady)
    .map((plugin) => plugin.lineage)
    .join(" ");
  React.useEffect(() => {
    if (!api || !lineages) return;
    let live = true;
    for (const lineage of lineages.split(" ")) {
      const read = (kind: ModelSetting["kind"]) => api.modelSetting({ lineage, setting: { kind } });
      void Promise.allSettled([read("status"), read("listAccounts")]).then(([status, accounts]) => {
        if (!live) return;
        if (status.status !== "fulfilled" || !Array.isArray(status.value)) {
          // An older answer may no longer be true.
          setConnections((current) => {
            const next = { ...current };
            delete next[lineage];
            return next;
          });
          return;
        }
        const states = (status.value as ProviderStatusSummary[]).map((item) => item.status);
        const state =
          (["connected", "unavailable"] as const).find((item) => states.includes(item)) ??
          "signed-out";
        const list =
          accounts.status === "fulfilled" && Array.isArray(accounts.value)
            ? (accounts.value as ProviderAccountSummary[]).filter((item) => item.connected)
            : [];
        const used = list.find((item) => item.inUse) ?? list[0];
        setConnections((current) => ({
          ...current,
          [lineage]: { status: state, account: used?.email || used?.label || undefined },
        }));
      });
    }
    return () => {
      live = false;
    };
  }, [api, installed, lineages]);
  return connections;
}

/** The guide: what the main area has when there is no chat. Each part JAI is built from, and the way to put one in. */
export function SetupPage({
  market,
  error,
  onBrowse,
  onStart,
}: {
  market: MarketplaceController;
  error?: string;
  /** Opens the Marketplace on one kind of part. */
  onBrowse: (trigger: HTMLElement | null, only: "provider" | "tool") => void;
  onStart: () => void;
}) {
  const [manage, setManage] = React.useState<string | null>(null),
    [connect, setConnect] = React.useState<string | null>(null);
  const choice = useSlotChoice(market);
  // The installed list otherwise waits for the Marketplace to answer, which can take long offline.
  const { refreshInstalled, installedRead } = market;
  React.useEffect(() => {
    if (!installedRead) void refreshInstalled();
  }, [installedRead, refreshInstalled]);

  const installed = market.installed.lineages;
  const ofKind = (kind: InstalledPlugin["manifest"]["kinds"][number]) =>
    installed.filter((plugin) => plugin.manifest.kinds.includes(kind));
  const models = ofKind("provider"),
    contexts = ofKind("context"),
    tools = ofKind("tool");
  const connections = useConnections(market, models);
  const connected = Boolean(market.readiness?.modelsConnected);
  const inUse = (plugin: InstalledPlugin, kind: string) =>
    Boolean(
      market.readiness?.inUse?.some(
        (item) => item.kind === kind && item.lineage === plugin.lineage,
      ),
    );
  const contextOn = Boolean(market.readiness?.contextReady);
  const unreadable = market.installedError;
  const checking = !unreadable && (!market.settled || !market.installedRead);
  const known = !unreadable && !checking;
  const modelReady = known && connected,
    contextReady = known && contextOn;
  const ready = known && Boolean(market.readiness?.requiredReady);
  const disabled = market.phase !== null || Boolean(market.intent);

  const wait = (text: string) => (
    <div role="status" className="flex min-h-[42px] items-center gap-2 text-[13px]">
      <RefreshCw size={14} className="animate-spin" aria-hidden="true" />
      {text}
    </div>
  );
  type Offered = "provider" | "context" | "memory" | "skills";
  const offers = (group: Offered, primary: boolean) =>
    market.catalog
      .filter((entry: ListedEntry) => catalogGroup(entry) === group)
      .filter((entry) => !installed.some((plugin) => plugin.id === entry.id))
      .map((entry, index) => (
        <Row
          key={`${entry.id}:${entry.sha256}`}
          title={catalogLabel(entry)}
          description={
            entry.official
              ? catalogDescription(entry)
              : `${catalogDescription(entry)} · ${entry.publisher}`
          }
          badge={<PublisherLabel official={entry.official} />}
        >
          <Action
            primary={primary && index === 0}
            disabled={disabled}
            onClick={() => market.reviewCatalog(entry)}
          >
            Install
          </Action>
        </Row>
      ));
  const row = (plugin: InstalledPlugin, description: string, action?: React.ReactNode) => (
    <Row
      key={plugin.lineage}
      row={plugin.id}
      title={installedLabel(plugin)}
      description={pluginReady(plugin) && !needsInput(plugin) ? description : pluginStatus(plugin)}
      badge={<PublisherLabel official={plugin.official} source={plugin.source} />}
    >
      {pluginReady(plugin) && !needsInput(plugin) && action ? (
        action
      ) : (
        <Action disabled={disabled} onClick={() => setManage(plugin.lineage)}>
          Manage…
        </Action>
      )}
    </Row>
  );
  /** What an empty socket offers: the Marketplace's parts, or why it has none to show. `first` is the socket that explains it. */
  const empty = (group: Offered, first: boolean, primary: boolean) => {
    const rows = offers(group, primary);
    return (
      <>
        {market.catalogError &&
          (first ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-[200px] flex-1">
                <div className="text-sm font-medium">Can’t reach the Marketplace</div>
                <div className="text-[13px] text-muted-foreground">
                  Connect to the internet, or install a file you downloaded.
                </div>
              </div>
              <div className="flex gap-1.5">
                <Action disabled={disabled} onClick={() => market.reviewLocal("offline")}>
                  Install File…
                </Action>
                <Action
                  primary
                  onClick={() => void market.refreshCatalog(true).then(market.restoreFocus)}
                >
                  Try Again
                </Action>
              </div>
            </div>
          ) : (
            !rows.length && <Line>Needs the Marketplace too.</Line>
          ))}
        {rows}
        {!rows.length &&
          !market.catalogError &&
          (market.loading ? (
            wait("Looking in the Marketplace…")
          ) : (
            <Line>The Marketplace has none right now.</Line>
          ))}
      </>
    );
  };
  const failure = (title: string) => (
    <p role="alert" className="py-2 text-[13px] text-destructive">
      Couldn’t turn on {title}. Try again.
    </p>
  );
  const useButton = (
    plugin: InstalledPlugin,
    kind: "context" | "memory" | "skills",
    primary: boolean,
  ) => (
    <Action
      primary={primary}
      disabled={disabled || choice.busy}
      onClick={() => choice.use(plugin, kind)}
    >
      Use {PARTS[kind]!.title}
    </Action>
  );
  const unread = unreadable ? (
    <Line>JAI can’t tell until it reads your plugins.</Line>
  ) : checking ? (
    wait("Checking…")
  ) : null;

  const modelRow = (plugin: InstalledPlugin, index: number) => {
    const link = connections[plugin.lineage];
    const account = link?.account ?? "Connected";
    if (link?.status === "connected")
      // Signed in, and JAI still has no model to use: offline, or the plan's limit is reached.
      return row(plugin, connected ? account : `${account} · Can’t use its models right now`);
    // Offline, a key that was taken back, or a Keychain that stays locked: the plugin does not say which.
    if (link?.status === "unavailable")
      return row(plugin, "Not working right now. Check its connection.");
    // The plugin has not answered. With only one, a model that is there is its.
    if (connected && !link) return row(plugin, models.length === 1 ? "Connected" : "Installed");
    return row(
      plugin,
      "Installed. Connect it to use it.",
      <Action
        primary={!connected && index === 0}
        disabled={disabled}
        onClick={() => setConnect(plugin.lineage)}
      >
        Connect…
      </Action>,
    );
  };
  /** A model plugin that is in and signed in, or can't say: what is missing is not another model. */
  const unreached = models.some(
    (plugin) =>
      pluginReady(plugin) && (connections[plugin.lineage]?.status ?? "signed-out") !== "signed-out",
  );
  const needsModel = !models.length && !connected;
  const details = installed.find((plugin) => plugin.lineage === manage),
    connection = installed.find((plugin) => plugin.lineage === connect);

  return (
    <Page
      ready={ready}
      waiting={
        unreadable
          ? "Read your plugins first."
          : checking
            ? "Checking your parts…"
            : modelReady
              ? "Needs context."
              : unreached
                ? "Your model isn’t working right now."
                : contextReady
                  ? "Needs a model."
                  : "Needs a model and context."
      }
      error={error}
      onStart={onStart}
      extras={
        <>
          <Socket part="tools" optional filled={known && tools.length > 0}>
            {unread ??
              (tools.length ? (
                <>
                  {tools.map((plugin) => row(plugin, installedDescription(plugin)))}
                  <More onClick={(trigger) => onBrowse(trigger, "tool")}>Add Another Tool…</More>
                </>
              ) : (
                <Line
                  action={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={(event) => onBrowse(event.currentTarget, "tool")}
                    >
                      See Tools…
                    </Button>
                  }
                >
                  None yet.
                </Line>
              ))}
          </Socket>
          {(["memory", "skills"] as const).map((kind) => {
            const plugins = ofKind(kind);
            const on = plugins.some(
              (plugin) => pluginReady(plugin) && !needsInput(plugin) && inUse(plugin, kind),
            );
            const { title } = PARTS[kind]!;
            return (
              <Socket
                key={kind}
                part={kind}
                optional
                filled={known && plugins.length > 0}
                ready={known && on}
              >
                {choice.failed === kind && failure(title)}
                {unread ??
                  (plugins.length
                    ? plugins.map((plugin) =>
                        inUse(plugin, kind)
                          ? row(plugin, "On")
                          : row(plugin, "Installed, not in use", useButton(plugin, kind, !on)),
                      )
                    : empty(kind, false, false))}
              </Socket>
            );
          })}
        </>
      }
    >
      {unreadable && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm">
          Couldn’t read your plugins.
          <Action onClick={() => void market.refreshInstalled()}>Try Again</Action>
        </div>
      )}
      <Socket part="model" filled={known && !needsModel} ready={modelReady}>
        {unread ??
          (needsModel ? (
            <>
              {empty("provider", true, false)}
              {market.catalog.length > 0 && (
                <More onClick={(trigger) => onBrowse(trigger, "provider")}>See All Models…</More>
              )}
            </>
          ) : (
            <>
              {models.length ? models.map(modelRow) : <Line>Connected</Line>}
              <More onClick={(trigger) => onBrowse(trigger, "provider")}>Add Another Model…</More>
            </>
          ))}
      </Socket>
      <Socket
        part="context"
        filled={known && (contextOn || contexts.length > 0)}
        ready={contextReady}
      >
        {choice.failed === "context" && failure("Context")}
        {unread ??
          (contexts.length ? (
            contexts.map((plugin) =>
              contextOn
                ? // Which of several is in use, only the plugin's own page says.
                  row(
                    plugin,
                    contexts.length === 1 || inUse(plugin, "context") ? "On" : "Installed",
                  )
                : row(plugin, "Installed, not in use", useButton(plugin, "context", connected)),
            )
          ) : contextOn ? (
            <Line>On</Line>
          ) : (
            empty("context", !needsModel, connected)
          ))}
      </Socket>
      {details && (
        <PluginDetails
          plugin={details}
          market={market}
          onClose={() => setManage(null)}
          onConnect={() => setConnect(details.lineage)}
        />
      )}
      {connection && (
        <ProviderConnection
          plugin={connection}
          market={market}
          onClose={() => {
            setConnect(null);
            // A connected plugin's Connect button is gone: focus must not be left on the page's body.
            market.restoreFocus();
          }}
        />
      )}
    </Page>
  );
}
