import * as React from "react";
import { Check } from "lucide-react";
import { Badge } from "@jai/ui/components/ui/badge";
import { Button } from "@jai/ui/components/ui/button";
import {
  CatalogNotices,
  PluginDetails,
  pluginStatus,
  ProviderConnection,
  useContextChoice,
} from "./Marketplace";
import { Action, Group, PublisherLabel, Row } from "./marketplace-controls";
import {
  catalogDescription,
  catalogGroup,
  catalogLabel,
  installedLabel,
  pluginReady,
  type InstalledPlugin,
  type ListedEntry,
} from "./marketplace-types";
import type { MarketplaceController } from "./useMarketplace";

/** `unknown`: JAI could not read what is installed, so it says neither done nor not done. */
type StepState = "done" | "todo" | "checking" | "unknown";

function Step({
  title,
  state,
  line,
  children,
}: {
  title: string;
  state: StepState;
  /** What the step says about itself; a done step shows only this. */
  line?: string;
  children?: React.ReactNode;
}) {
  return (
    <li>
      <Group
        title={title}
        aside={
          state === "done" ? (
            <Badge variant="secondary">
              <Check aria-hidden="true" /> Done
            </Badge>
          ) : state === "checking" ? null : (
            <Badge variant="outline">{state === "unknown" ? "Not checked" : "To do"}</Badge>
          )
        }
      >
        {line && <p className="py-2 text-[13px] text-muted-foreground">{line}</p>}
        {state === "todo" ? children : null}
      </Group>
    </li>
  );
}

/** The last step is one line and its button: it has no state of its own to report. */
function StartStep({
  number,
  ready,
  waiting,
  onNewChat,
}: {
  number: number;
  ready: boolean;
  waiting: string;
  onNewChat: () => void;
}) {
  return (
    <li>
      <Group title={`${number}. Start a chat`}>
        <div className="flex items-center justify-between gap-3 py-2">
          <p className="text-[13px] text-muted-foreground">
            {ready ? "Opens an empty chat." : waiting}
          </p>
          <Action primary={ready} disabled={!ready} onClick={onNewChat}>
            New Chat
          </Action>
        </div>
      </Group>
    </li>
  );
}

function Page({
  ready,
  error,
  children,
}: {
  ready: boolean;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="h-full w-full min-w-0 overflow-auto" data-setup-page>
      <div className="mx-auto flex max-w-[560px] flex-col gap-3 px-5 py-7">
        <header>
          <h2 className="text-[22px] leading-tight font-semibold" tabIndex={-1} data-market-heading>
            {ready ? "Ready to chat" : "Get ready to chat"}
          </h2>
          <p className="text-[13px] text-[var(--t-muted)]">
            {ready
              ? "Setup is complete. Start a new chat."
              : "Do these steps once. Then you can chat."}
          </p>
        </header>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}

/** A source run without the Marketplace: its plugins are built in, so only a provider is missing. */
export function SourceSetupPage({
  connected,
  error,
  onOpenProviders,
  onNewChat,
}: {
  connected: boolean;
  error?: string;
  onOpenProviders: (trigger: HTMLElement | null) => void;
  onNewChat: () => void;
}) {
  return (
    <Page ready={connected} error={error}>
      <ol className="flex list-none flex-col gap-3">
        <Step
          title="1. Connect a provider"
          state={connected ? "done" : "todo"}
          line={connected ? "A provider is connected." : "A provider gives JAI its AI models."}
        >
          <div className="flex justify-end py-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={(event) => onOpenProviders(event.currentTarget)}
            >
              Open Providers
            </Button>
          </div>
        </Step>
        <StartStep
          number={2}
          ready={connected}
          waiting="Finish step 1 first."
          onNewChat={onNewChat}
        />
      </ol>
    </Page>
  );
}

/** The main area when there is no chat: what a first chat needs, in order, each step with its own action. */
export function SetupPage({
  market,
  error,
  onBrowse,
  onNewChat,
}: {
  market: MarketplaceController;
  error?: string;
  onBrowse: (trigger: HTMLElement | null) => void;
  onNewChat: () => void;
}) {
  const [advanced, setAdvanced] = React.useState(false);
  const [manage, setManage] = React.useState<string | null>(null),
    [connect, setConnect] = React.useState<string | null>(null);
  const context = useContextChoice(market);
  // The installed list otherwise waits for the Marketplace to answer, which can take long offline.
  const { refreshInstalled, installedRead } = market;
  React.useEffect(() => {
    if (!installedRead) void refreshInstalled();
  }, [installedRead, refreshInstalled]);

  const installed = market.installed.lineages;
  const providers = installed.filter((plugin) => plugin.manifest.kinds.includes("provider"));
  const contexts = installed.filter((plugin) => plugin.manifest.kinds.includes("context"));
  const connected = Boolean(market.readiness?.modelsConnected);
  const contextOn = Boolean(market.readiness?.contextReady);
  const unreadable = market.installedError;
  const checking = !unreadable && (!market.settled || !market.installedRead);
  const ready = !unreadable && !checking && Boolean(market.readiness?.requiredReady);
  const disabled = market.phase !== null || Boolean(market.intent);
  const stateOf = (done: boolean): StepState =>
    unreadable ? "unknown" : checking ? "checking" : done ? "done" : "todo";
  const unreadLine = unreadable
    ? "JAI can’t tell until it reads your plugins."
    : checking
      ? "Checking your setup…"
      : undefined;
  const hasProvider = providers.length > 0 || connected;

  const catalogRows = (group: "provider" | "context", primary: boolean) =>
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
  const installedRow = (plugin: InstalledPlugin, description: string, action: React.ReactNode) => (
    <Row
      key={plugin.lineage}
      row={plugin.id}
      title={installedLabel(plugin)}
      description={description}
      badge={<PublisherLabel official={plugin.official} source={plugin.source} />}
    >
      {action}
    </Row>
  );
  const manageButton = (plugin: InstalledPlugin) => (
    <Action disabled={disabled} onClick={() => setManage(plugin.lineage)}>
      Manage
    </Action>
  );
  const offers = catalogRows("provider", false);
  const contextOffers = catalogRows("context", hasProvider && connected);
  const details = installed.find((plugin) => plugin.lineage === manage),
    connection = installed.find((plugin) => plugin.lineage === connect);

  return (
    <Page ready={ready} error={error}>
      <CatalogNotices market={market} />
      <ol className="flex list-none flex-col gap-3">
        <Step
          title="1. Install a provider"
          state={stateOf(hasProvider)}
          line={
            unreadLine ??
            (!hasProvider
              ? "A provider gives JAI its AI models."
              : providers.length === 1
                ? `${installedLabel(providers[0]!)} is installed.`
                : providers.length
                  ? `${providers.length} providers are installed.`
                  : "A provider is available.")
          }
        >
          {offers.length ? (
            offers
          ) : (
            <p className="py-2 text-xs text-muted-foreground">No providers available.</p>
          )}
        </Step>
        <Step
          title="2. Sign in or add your key"
          state={stateOf(connected)}
          line={
            unreadLine ??
            (connected
              ? "A provider is connected."
              : providers.length
                ? undefined
                : "Install a provider first.")
          }
        >
          {providers.map((plugin, index) =>
            installedRow(
              plugin,
              pluginReady(plugin) ? "Not connected" : pluginStatus(plugin),
              pluginReady(plugin) ? (
                <Action
                  primary={index === 0}
                  disabled={disabled}
                  onClick={() => setConnect(plugin.lineage)}
                >
                  Connect
                </Action>
              ) : (
                manageButton(plugin)
              ),
            ),
          )}
        </Step>
        <Step
          title="3. Install Context"
          state={stateOf(contextOn)}
          line={
            unreadLine ?? (contextOn ? "Context is on." : "Needed to chat. Packs include it too.")
          }
        >
          {context.error && (
            <p role="alert" className="py-1 text-sm text-destructive">
              Couldn’t select Context. Refresh and try again.
            </p>
          )}
          {contexts.map((plugin) =>
            installedRow(
              plugin,
              pluginReady(plugin) ? "Installed, not in use" : pluginStatus(plugin),
              pluginReady(plugin) ? (
                <Action
                  primary={connected}
                  disabled={disabled || context.busy}
                  onClick={() => context.use(plugin)}
                >
                  Use Context
                </Action>
              ) : (
                manageButton(plugin)
              ),
            ),
          )}
          {!contexts.length &&
            (contextOffers.length ? (
              contextOffers
            ) : (
              <p className="py-2 text-xs text-muted-foreground">
                Context is unavailable in the current catalogue.
              </p>
            ))}
        </Step>
        <StartStep
          number={4}
          ready={ready}
          waiting={unreadable ? "Retry the plugin list first." : "Finish steps 1–3 first."}
          onNewChat={onNewChat}
        />
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={(event) => onBrowse(event.currentTarget)}
        >
          Browse packs and plugins
        </Button>
        <Action disabled={disabled} onClick={() => market.reviewLocal("offline")}>
          Import Plugin…
        </Action>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setAdvanced((value) => !value)}
          aria-expanded={advanced}
        >
          Advanced
        </Button>
      </div>
      {advanced && (
        <div className="flex flex-wrap gap-2">
          <Action disabled={disabled} onClick={() => market.reviewLocal("archive")}>
            Import Local Plugin…
          </Action>
          <Action disabled={disabled} onClick={() => market.reviewLocal("folder")}>
            Import Folder…
          </Action>
          <Action disabled={disabled} onClick={() => market.reviewLocal("folder", true)}>
            Link Development Folder…
          </Action>
        </div>
      )}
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
            // A connected provider's Connect button goes with its step: focus must not be left on the page's body.
            market.restoreFocus();
          }}
        />
      )}
    </Page>
  );
}
