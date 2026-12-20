import * as React from "react";
import { Check, Package, RefreshCw, Search } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { Input } from "@jai/ui/components/ui/input";
import type { CatalogEntry, JaiPluginManifest } from "@jai/plugin-api/marketplace";
import type { ProviderAccountSummary, ProviderStatusSummary } from "@jai/plugin-api/contracts";
import {
  catalogDescription,
  catalogGroup,
  catalogLabel,
  installedLabel,
  pluginReady,
  type InstalledPlugin,
  type ModelSetting,
} from "./marketplace-types";
import type { MarketplaceController } from "./useMarketplace";
import { MemorySources } from "./MemorySources";

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[42px] items-center justify-between gap-3 py-1">
      <div className="min-w-0">
        <div className="text-sm font-medium break-words">{title}</div>
        <div className="mt-0.5 text-[13px] break-words text-muted-foreground">{description}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{children}</div>
    </div>
  );
}
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="gap-0 px-3 pt-3 pb-0">
        <CardTitle className="text-[15px] font-semibold">{title}</CardTitle>
      </CardHeader>
      <CardContent className="divide-y divide-border px-3 py-1">{children}</CardContent>
    </Card>
  );
}
function Action({
  children,
  onClick,
  disabled = false,
  primary = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={primary ? "default" : "outline"}
      className={
        primary ? "bg-[var(--link)] text-[var(--on)] hover:bg-[var(--t-accent)]" : undefined
      }
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
function status(plugin: InstalledPlugin) {
  if (plugin.status === "revoked") return "Revoked";
  if (plugin.desired === "off") return "Off";
  if (plugin.status === "ready") return "Active";
  if (plugin.status === "starting" || plugin.status === "stopping") return "Updating…";
  return "Unavailable";
}
function identity(plugin: InstalledPlugin) {
  return `${plugin.manifest.publisher} · ${plugin.id} · ${plugin.version}`;
}
function Manifest({
  manifest,
  hash,
  source,
}: {
  manifest: JaiPluginManifest;
  hash?: string;
  source?: string;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Package size={18} aria-hidden="true" />
        <div className="min-w-0">
          <div className="font-medium">{manifest.label}</div>
          <div className="text-xs break-words text-muted-foreground">
            {manifest.publisher} · {manifest.id} · {manifest.version}
            {source ? ` · ${source}` : ""}
          </div>
          <div className="text-xs text-muted-foreground">Unverified publisher</div>
        </div>
      </div>
      <p className="text-xs">{manifest.line}</p>
      <Group title="Declared access">
        <Row
          title="Operations"
          description={
            manifest.operations.length
              ? manifest.operations
                  .map((operation) => `${operation.id} (${operation.effect}, ${operation.default})`)
                  .join(" · ")
              : "None"
          }
        />
        <Row title="Network" description={manifest.hosts.join(", ") || "None"} />
        <Row title="Programs" description={manifest.programs.join(", ") || "None"} />
        <Row
          title="Settings"
          description={
            manifest.settings.map((setting) => `${setting.id} (${setting.type})`).join(", ") ||
            "None"
          }
        />
        <Row
          title="Choices"
          description={
            manifest.choices.map((choice) => `${choice.kind} · ${choice.tag}`).join(", ") || "None"
          }
        />
        {hash && (
          <Row title="Package SHA-256" description={<span className="break-all">{hash}</span>} />
        )}
      </Group>
    </div>
  );
}
function AccessNotice() {
  return (
    <div className="rounded-md bg-muted p-3 text-xs">
      <strong>Runs with your access</strong>
      <p className="mt-1 text-muted-foreground">
        Plugin code can read or change files and use the network with your Mac account. JAI does not
        sandbox plugins. The declarations describe access through JAI. The Marketplace checks
        package signatures and authorized publisher keys, rather than verifying real-world identity
        or auditing code.
      </p>
    </div>
  );
}

export function MarketplaceReviewDialog({ market }: { market: MarketplaceController }) {
  const { phase, request, review } = market;
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={phase !== null}
      onOpenChange={(open) => {
        if (!open && phase !== "applying") void market.cancel();
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] max-w-xl flex-col gap-3 overflow-hidden"
        initialFocus={cancelRef}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {phase === "applying" ? "Applying changes…" : (request?.title ?? "Marketplace")}
          </DialogTitle>
          <DialogDescription>
            {request?.intent
              ? "Opened from Marketplace. Review the exact package before installation."
              : request?.offline
                ? "Choose the downloaded archives and their signed Marketplace files together."
                : "Review the requested changes before continuing."}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-auto">
          {phase === "preparing" && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <RefreshCw className="size-4 animate-spin" />
              Checking package and current trust…
            </p>
          )}
          {phase === "applying" && (
            <p role="status" className="flex items-center gap-2 text-sm">
              <RefreshCw className="size-4 animate-spin" />
              Applying verified changes…
            </p>
          )}
          {phase === "error" && (
            <p role="alert" className="text-sm text-destructive">
              {request?.offline
                ? "The Marketplace files couldn’t be verified. Select the archives, current signed catalog, delegation, revocations and matching signatures together. For a pack, include every pinned member archive and proof."
                : "The change couldn’t be completed. Check for updates and review it again."}
            </p>
          )}
          {review && (
            <>
              <AccessNotice />
              {review.plugins.map((plugin) => (
                <div key={plugin.lineage} className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {!plugin.current
                      ? "Remove"
                      : plugin.desired === "off"
                        ? "Turn off"
                        : plugin.previous
                          ? "Change"
                          : "Install"}
                  </p>
                  <Manifest
                    manifest={plugin.current ?? plugin.previous!}
                    source={plugin.source}
                    hash={plugin.hash}
                  />
                </div>
              ))}
              {review.packs.length > 0 && (
                <Group title="Packs">
                  {review.packs.map(({ key, pack, status }) => (
                    <Row
                      key={key}
                      title={pack.label}
                      description={`${pack.members.length} plugins · ${status}`}
                    />
                  ))}
                </Group>
              )}
              {review.changes.length > 0 && (
                <Group title="Settings changes">
                  {review.changes.map((change) => (
                    <Row
                      key={change.key}
                      title={change.key}
                      description={`${change.before == null ? "None" : String(change.before)} → ${change.after == null ? "None" : String(change.after)}`}
                    />
                  ))}
                </Group>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          {phase !== "applying" && (
            <Button
              ref={cancelRef}
              size="sm"
              variant="outline"
              onClick={() => void market.cancel()}
            >
              Cancel
            </Button>
          )}
          {phase === "review" && (
            <Action primary onClick={() => void market.approve()}>
              {request?.approveLabel ?? "Confirm"}
            </Action>
          )}
          {phase === "error" && (
            <Action primary onClick={market.retry}>
              Review Again
            </Action>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProviderConnection({
  plugin,
  market,
  onClose,
}: {
  plugin: InstalledPlugin;
  market: MarketplaceController;
  onClose: () => void;
}) {
  const [connectionMode, setConnectionMode] = React.useState<"key" | "sign-in" | "external" | null>(
    null,
  );
  const [statuses, setStatuses] = React.useState<ProviderStatusSummary[]>([]),
    [accounts, setAccounts] = React.useState<ProviderAccountSummary[]>([]);
  const [key, setKey] = React.useState(""),
    [busy, setBusy] = React.useState<string | null>(null),
    [error, setError] = React.useState(false);
  const lineage = plugin.lineage;
  const invoke = React.useCallback(
    (setting: ModelSetting) => market.api!.modelSetting({ lineage, setting }),
    [market.api, lineage],
  );
  const load = React.useCallback(async () => {
    const [modeResult, statusResult, accountResult] = await Promise.allSettled([
      invoke({ kind: "connection" }),
      invoke({ kind: "status" }),
      invoke({ kind: "listAccounts" }),
    ]);
    if (
      modeResult.status === "fulfilled" &&
      modeResult.value &&
      typeof modeResult.value === "object" &&
      "mode" in modeResult.value &&
      (modeResult.value.mode === "key" ||
        modeResult.value.mode === "sign-in" ||
        modeResult.value.mode === "external")
    )
      setConnectionMode(modeResult.value.mode);
    else setError(true);
    if (statusResult.status === "fulfilled" && Array.isArray(statusResult.value))
      setStatuses(statusResult.value as ProviderStatusSummary[]);
    else setError(true);
    if (accountResult.status === "fulfilled" && Array.isArray(accountResult.value))
      setAccounts(accountResult.value as ProviderAccountSummary[]);
  }, [invoke]);
  React.useEffect(() => {
    void load();
  }, [load]);
  const act = async (kind: ModelSetting["kind"], accountId?: string) => {
    if (busy && kind !== "cancelSignIn") return;
    setError(false);
    setBusy(kind);
    const secret = kind === "saveKey" ? key.trim() : undefined;
    if (kind === "saveKey") setKey("");
    try {
      await invoke({ kind, accountId, ...(secret ? { key: secret } : {}) });
      await load();
      await market.refreshInstalled();
    } catch {
      setError(true);
    } finally {
      setBusy(null);
    }
  };
  const keyProvider = connectionMode === "key";
  const signInProvider = connectionMode === "sign-in";
  const connected = statuses.some((item) => item.status === "connected");
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {connected ? "Manage" : "Connect"} {installedLabel(plugin)}
          </DialogTitle>
          <DialogDescription>{connected ? "Connected" : "Not connected"}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            Couldn’t complete the connection. Try again.
          </p>
        )}
        {keyProvider ? (
          <>
            <label className="space-y-1 text-sm">
              <span>API key</span>
              <Input
                type="password"
                autoComplete="off"
                aria-label={`${installedLabel(plugin)} API key`}
                placeholder="Paste your API key"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                disabled={Boolean(busy)}
              />
            </label>
            {connected && (
              <Action disabled={Boolean(busy)} onClick={() => void act("removeKey")}>
                Remove Key
              </Action>
            )}
          </>
        ) : (
          <div className="space-y-2">
            {accounts.map((account) => (
              <Row
                key={account.id}
                title={account.label || account.email || "Account"}
                description={account.connected ? "Connected" : "Not connected"}
              >
                {account.connected && !account.inUse && signInProvider && (
                  <Action
                    disabled={Boolean(busy)}
                    onClick={() => void act("useAccount", account.id)}
                  >
                    Use
                  </Action>
                )}
                {account.canSignOut && (
                  <Action disabled={Boolean(busy)} onClick={() => void act("signOut", account.id)}>
                    Sign Out
                  </Action>
                )}
                {account.signInAvailable && (
                  <Action disabled={Boolean(busy)} onClick={() => void act("signIn", account.id)}>
                    Sign In
                  </Action>
                )}
              </Row>
            ))}
            {signInProvider && !accounts.length && (
              <Action primary disabled={Boolean(busy)} onClick={() => void act("signIn")}>
                Sign In
              </Action>
            )}
            {connectionMode === "external" && (
              <p className="text-xs text-muted-foreground">
                Connect in the installed provider’s supported sign-in mode, then refresh.
              </p>
            )}
          </div>
        )}
        {busy && (
          <p role="status" className="text-xs text-muted-foreground">
            {busy === "signIn" ? "Waiting for sign-in…" : "Updating connection…"}
          </p>
        )}
        <DialogFooter>
          {busy === "signIn" ? (
            <Action onClick={() => void act("cancelSignIn")}>Cancel Sign In</Action>
          ) : (
            <Action disabled={Boolean(busy)} onClick={onClose}>
              Close
            </Action>
          )}
          {keyProvider && (
            <Action
              primary
              disabled={Boolean(busy) || !key.trim()}
              onClick={() => void act("saveKey")}
            >
              Connect
            </Action>
          )}
          {!keyProvider && !busy && (
            <Action onClick={() => void load().then(market.refreshInstalled)}>Refresh</Action>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ToolSecret({
  plugin,
  setting,
  market,
}: {
  plugin: InstalledPlugin;
  setting: string;
  market: MarketplaceController;
}) {
  const [value, setValue] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState("");
  const save = async (next: string | null) => {
    if (busy) return;
    setBusy(true);
    setValue("");
    setStatus("");
    try {
      await market.api!.toolSetting({ lineage: plugin.lineage, key: setting, value: next });
      setStatus(next === null ? "Key removed" : "Key saved");
      await market.refreshInstalled();
    } catch {
      setStatus("Couldn’t update the key. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <label className="text-sm">
        {setting} key
        <Input
          aria-label={`${setting} key`}
          type="password"
          autoComplete="off"
          placeholder="Paste a new key"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={busy}
        />
      </label>
      <div className="flex gap-2">
        <Action disabled={busy || !value.trim()} onClick={() => void save(value.trim())}>
          Save Key
        </Action>
        <Action disabled={busy} onClick={() => void save(null)}>
          Remove Key
        </Action>
      </div>
      {status && (
        <p role="status" className="text-xs">
          {status}
        </p>
      )}
    </div>
  );
}

function PluginDetails({
  plugin,
  market,
  onClose,
  onConnect,
}: {
  plugin: InstalledPlugin;
  market: MarketplaceController;
  onClose: () => void;
  onConnect: () => void;
}) {
  const [error, setError] = React.useState(false),
    [choosing, setChoosing] = React.useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="flex max-h-[85vh] max-w-xl flex-col gap-3 overflow-hidden">
        <DialogHeader>
          <DialogTitle>{installedLabel(plugin)}</DialogTitle>
          <DialogDescription>
            {status(plugin)} · {identity(plugin)}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-auto">
          <AccessNotice />
          <Manifest manifest={plugin.manifest} hash={plugin.hash} source={plugin.source} />
          {plugin.metadataStale && (
            <p role="status" className="text-sm">
              Marketplace metadata is out of date. Refresh before installing an update.
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              Couldn’t change this choice. Refresh and try again.
            </p>
          )}
          {pluginReady(plugin) &&
            plugin.id === "jai/web" &&
            plugin.manifest.settings
              .filter((setting) => setting.type === "secret")
              .map((setting) => (
                <ToolSecret key={setting.id} plugin={plugin} setting={setting.id} market={market} />
              ))}
          {pluginReady(plugin) && plugin.manifest.kinds.includes("memory") && market.api && (
            <MemorySources
              plugin={plugin}
              api={market.api}
              revision={`${market.installed.revision}:${market.readiness?.settingsRevision ?? ""}`}
            />
          )}
          {pluginReady(plugin) &&
            plugin.manifest.choices.map((choice) => (
              <Row key={choice.kind + choice.tag} title={choice.kind} description={choice.tag}>
                <Action
                  disabled={choosing}
                  onClick={() => {
                    setChoosing(true);
                    setError(false);
                    void market
                      .api!.choice({
                        lineage: plugin.lineage,
                        kind: choice.kind,
                        tag: choice.tag,
                        revision: market.readiness?.settingsRevision,
                      })
                      .then(market.refreshInstalled)
                      .catch(() => setError(true))
                      .finally(() => setChoosing(false));
                  }}
                >
                  Use
                </Action>
              </Row>
            ))}
        </div>
        <DialogFooter>
          {plugin.manifest.kinds.includes("provider") && pluginReady(plugin) && (
            <Action
              onClick={() => {
                onClose();
                onConnect();
              }}
            >
              Connect / Manage
            </Action>
          )}
          {plugin.status !== "revoked" && (
            <Action
              onClick={() => {
                onClose();
                market.lifecycle(plugin.desired === "off" ? "on" : "off", plugin.lineage);
              }}
            >
              {plugin.desired === "off" ? "Turn On" : "Turn Off"}
            </Action>
          )}
          <Action
            onClick={() => {
              onClose();
              market.lifecycle("remove", plugin.lineage);
            }}
          >
            Remove
          </Action>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MarketplacePanel({
  market,
  setup = false,
  providersOnly = false,
}: {
  market: MarketplaceController;
  setup?: boolean;
  providersOnly?: boolean;
}) {
  const [query, setQuery] = React.useState(""),
    [tab, setTab] = React.useState<"installed" | "catalog" | "activity">("installed");
  const [manage, setManage] = React.useState<string | null>(null),
    [connect, setConnect] = React.useState<string | null>(null);
  const [selectingContext, setSelectingContext] = React.useState(false),
    [contextError, setContextError] = React.useState(false);
  const [advanced, setAdvanced] = React.useState(false),
    [browse, setBrowse] = React.useState(false);
  const catalog = market.catalog.filter((entry) =>
    [catalogLabel(entry), entry.id, catalogDescription(entry), entry.publisher]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const installed = market.installed.lineages.filter((plugin) =>
    [installedLabel(plugin), plugin.id, plugin.manifest.publisher]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const installedProviders = installed.filter((plugin) =>
    plugin.manifest.kinds.includes("provider"),
  );
  const installedContext = installed.filter((plugin) => plugin.manifest.kinds.includes("context"));
  const connected = market.readiness?.modelsConnected ?? false,
    context = market.readiness?.contextReady ?? false;
  const disabled = market.phase !== null || Boolean(market.intent);
  const catalogRow = (entry: CatalogEntry) => {
    const already =
      entry.kind === "plugin"
        ? market.installed.lineages.find(
            (plugin) => plugin.id === entry.id && plugin.hash === entry.sha256,
          )
        : undefined;
    if (already) return null;
    const pack =
      entry.kind === "pack"
        ? market.installed.packs.find(
            (item) => item.pack.id === entry.id && item.pack.version === entry.version,
          )
        : undefined;
    if (pack) return null;
    const update =
      entry.kind === "plugin" && market.installed.lineages.some((plugin) => plugin.id === entry.id);
    return (
      <Row
        key={`${entry.id}:${entry.version}:${entry.sha256}`}
        title={catalogLabel(entry)}
        description={`${catalogDescription(entry)} · ${entry.publisher} · ${entry.version} · Unverified publisher · ${Math.ceil(entry.size / 1024)} KB`}
      >
        <Action
          disabled={disabled}
          primary={setup && catalogGroup(entry) === "context" && connected && !context}
          onClick={() => market.reviewCatalog(entry)}
        >
          {update ? "Review Update" : entry.kind === "pack" ? "Review Pack" : "Install"}
        </Action>
      </Row>
    );
  };
  const installedRow = (plugin: InstalledPlugin) => (
    <Row
      key={plugin.lineage}
      title={installedLabel(plugin)}
      description={`${status(plugin)} · ${identity(plugin)}${plugin.metadataStale ? " · Metadata out of date" : ""}`}
    >
      {plugin.manifest.kinds.includes("provider") && pluginReady(plugin) && (
        <Action disabled={disabled} onClick={() => setConnect(plugin.lineage)}>
          Connect
        </Action>
      )}
      {setup &&
        !context &&
        pluginReady(plugin) &&
        plugin.manifest.choices.some((choice) => choice.kind === "context") && (
          <Action
            primary
            disabled={disabled || selectingContext}
            onClick={() => {
              const choice = plugin.manifest.choices.find((choice) => choice.kind === "context")!;
              setSelectingContext(true);
              setContextError(false);
              void market
                .api!.choice({
                  lineage: plugin.lineage,
                  kind: choice.kind,
                  tag: choice.tag,
                  revision: market.readiness?.settingsRevision,
                })
                .then(market.refreshInstalled)
                .catch(() => setContextError(true))
                .finally(() => setSelectingContext(false));
            }}
          >
            Use Context
          </Action>
        )}
      <Action disabled={disabled} onClick={() => setManage(plugin.lineage)}>
        Manage
      </Action>
    </Row>
  );
  const packs = market.installed.packs.map(({ key, pack, status }) => (
    <Row key={key} title={pack.label} description={`${pack.members.length} plugins · ${status}`}>
      <Action disabled={disabled} onClick={() => market.lifecycle("remove-pack", key)}>
        Remove Pack
      </Action>
    </Row>
  ));
  const details = market.installed.lineages.find((plugin) => plugin.lineage === manage),
    connection = market.installed.lineages.find((plugin) => plugin.lineage === connect);
  return (
    <div className="space-y-3">
      {setup ? (
        <>
          <header>
            <h2 className="text-[22px] leading-tight font-semibold">
              {!connected ? "Connect a provider" : !context ? "Install Context" : "Ready to chat"}
            </h2>
            <p className="text-[13px] text-muted-foreground">
              {!connected
                ? "Install a provider from Marketplace, then sign in or add a key to access its models."
                : !context
                  ? "Context is required for chat. Install it on its own, or choose a pack that includes it."
                  : "Choose any optional plugins or packs, then start chatting."}
            </p>
          </header>
        </>
      ) : (
        <>
          <header>
            <h2 className="text-[22px] leading-tight font-semibold">
              {providersOnly ? "Providers" : "Plugins"}
            </h2>
            <p className="text-xs text-muted-foreground">
              {providersOnly ? "Connect the providers you use." : "Manage what JAI can do."}
            </p>
          </header>
          {!providersOnly && (
            <nav aria-label="Plugins view" className="flex gap-1">
              {(["installed", "catalog", "activity"] as const).map((item) => (
                <Button
                  key={item}
                  type="button"
                  size="sm"
                  variant={item === tab ? "secondary" : "ghost"}
                  aria-current={item === tab ? "page" : undefined}
                  onClick={() => setTab(item)}
                >
                  {item === "catalog"
                    ? "Marketplace"
                    : item === "installed"
                      ? "Installed"
                      : "Activity"}
                </Button>
              ))}
            </nav>
          )}
        </>
      )}
      {(setup || providersOnly || tab !== "activity") && (
        <div className="flex items-center gap-2">
          <Search size={16} className="shrink-0 text-muted-foreground" />
          <Input
            aria-label="Search Marketplace"
            placeholder="Search plugins and packs"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Action
            disabled={market.loading || market.phase !== null}
            onClick={() => void market.refreshCatalog(true)}
          >
            Refresh
          </Action>
        </div>
      )}
      {market.loading && (
        <p role="status" className="flex items-center gap-2 text-sm">
          <RefreshCw className="size-4 animate-spin" />
          Checking the Marketplace…
        </p>
      )}
      {market.catalogError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md bg-muted p-3 text-sm"
        >
          <div>
            <strong>Can’t reach the Marketplace</strong>
            <p className="text-xs text-muted-foreground">
              Retry when connected, or import a downloaded plugin archive.
            </p>
          </div>
          <Action onClick={() => void market.refreshCatalog(true)}>Retry</Action>
        </div>
      )}
      {market.installedError && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm">
          Couldn’t read installed plugins.
          <Action onClick={() => void market.refreshInstalled()}>Retry</Action>
        </div>
      )}
      {market.intent && (
        <Group title="Opened from Marketplace">
          <Row title={market.intent.id} description="Review the exact package before installation.">
            <Action
              disabled={market.phase !== null}
              onClick={() => void market.closeIntent(market.intent)}
            >
              Cancel
            </Action>
            <Action
              primary
              disabled={
                market.phase !== null ||
                !market.catalog.some(
                  (entry) => entry.id === market.intent!.id && entry.kind === market.intent!.kind,
                )
              }
              onClick={() => {
                const entry = market.catalog.find(
                  (entry) => entry.id === market.intent!.id && entry.kind === market.intent!.kind,
                );
                if (entry) market.reviewCatalog(entry, market.intent!);
              }}
            >
              Review
            </Action>
          </Row>
        </Group>
      )}
      {setup || providersOnly ? (
        <>
          <Group title="Models · providers">
            {installedProviders.map(installedRow)}
            {catalog.filter((entry) => catalogGroup(entry) === "provider").map(catalogRow)}
            {!installedProviders.length &&
              !catalog.some((entry) => catalogGroup(entry) === "provider") && (
                <p className="py-2 text-xs text-muted-foreground">No providers available.</p>
              )}
          </Group>
          {!providersOnly && (
            <>
              <Group title="Required to chat">
                {contextError && (
                  <p role="alert" className="text-sm text-destructive">
                    Couldn’t select Context. Refresh and try again.
                  </p>
                )}
                {installedContext.map(installedRow)}
                {catalog.filter((entry) => catalogGroup(entry) === "context").map(catalogRow)}
                {!installedContext.length &&
                  !catalog.some((entry) => catalogGroup(entry) === "context") && (
                    <p className="py-2 text-xs text-muted-foreground">
                      Context is unavailable in the current catalogue.
                    </p>
                  )}
              </Group>
              <Group title="Optional packs">
                {packs}
                {catalog.filter((entry) => catalogGroup(entry) === "pack").map(catalogRow)}
                <Row title="More plugins" description="Explore individual Marketplace plugins">
                  <Action onClick={() => setBrowse((value) => !value)}>
                    {browse ? "Hide" : "Browse"}
                  </Action>
                </Row>
              </Group>
              {browse || connected ? (
                <Group title="Individual plugins">
                  {catalog.filter((entry) => catalogGroup(entry) === "plugin").map(catalogRow)}
                  {installed
                    .filter(
                      (plugin) =>
                        !plugin.manifest.kinds.includes("provider") &&
                        !plugin.manifest.kinds.includes("context"),
                    )
                    .map(installedRow)}
                </Group>
              ) : null}
            </>
          )}
        </>
      ) : tab === "installed" ? (
        <>
          <Group title="Installed plugins">
            {installed.map(installedRow)}
            {!installed.length && (
              <p className="py-2 text-xs text-muted-foreground">No installed plugins.</p>
            )}
          </Group>
          {packs.length > 0 && <Group title="Packs">{packs}</Group>}
        </>
      ) : tab === "catalog" ? (
        <Group title="Marketplace">
          {catalog.map(catalogRow)}
          {!catalog.length && (
            <p className="py-2 text-xs text-muted-foreground">No matching packages.</p>
          )}
        </Group>
      ) : (
        <Group title="Activity">
          {market.activity.length ? (
            market.activity.map((item, index) => (
              <Row key={index} title={item} description="This session" />
            ))
          ) : (
            <p className="py-2 text-xs text-muted-foreground">
              No Marketplace activity in this session.
            </p>
          )}
          <Row
            title="Previous change"
            description="Review whether the last change can be rolled back."
          >
            <Action disabled={disabled} onClick={() => market.lifecycle("rollback")}>
              Review Rollback
            </Action>
          </Row>
        </Group>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!setup && (
          <Action disabled={disabled} onClick={() => market.reviewLocal("offline")}>
            Import Plugin…
          </Action>
        )}
        <Button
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
      )}{" "}
      {connection && (
        <ProviderConnection plugin={connection} market={market} onClose={() => setConnect(null)} />
      )}
    </div>
  );
}

export function MarketplaceSetup({ market }: { market: MarketplaceController }) {
  return (
    <Dialog
      open={market.setupOpen}
      onOpenChange={(open) => {
        if (!open && !market.intent) market.setSetupOpen(false);
      }}
    >
      <DialogContent
        className="settings-window flex flex-col gap-0 overflow-hidden p-0"
        style={{
          width: "min(740px, calc(100% - 2rem))",
          height: "min(780px, calc(100% - 2rem))",
          maxWidth: "none",
        }}
        showCloseButton={false}
      >
        <DialogHeader className="settings-toolbar items-center">
          <DialogTitle className="text-[15px]">Marketplace</DialogTitle>
        </DialogHeader>
        <ul
          aria-label="Requirements to start chatting"
          className="mx-3 mb-3 flex flex-wrap gap-3 text-[13px] text-muted-foreground"
        >
          <li className="flex items-center gap-1">
            {market.readiness?.modelsConnected && <Check size={14} />}Provider ·{" "}
            {market.readiness?.modelsConnected ? "Connected" : "Not connected"}
          </li>
          <li className="flex items-center gap-1">
            {market.readiness?.contextReady && <Check size={14} />}Context ·{" "}
            {market.readiness?.contextReady ? "Active" : "Not installed"}
          </li>
        </ul>
        <main className="settings-surface mx-3 min-h-0 flex-1">
          <div className="settings-pane">
            <MarketplacePanel setup market={market} />
          </div>
        </main>
        <DialogFooter className="m-3 flex flex-row flex-wrap justify-end gap-2">
          <Action
            disabled={market.phase !== null || Boolean(market.intent)}
            onClick={() => market.reviewLocal("offline")}
          >
            Import Plugin…
          </Action>
          <div className="flex-1" />
          <Action
            disabled={market.phase !== null || Boolean(market.intent)}
            onClick={() => market.setSetupOpen(false)}
          >
            Open Chats
          </Action>
          <Action
            primary
            disabled={
              !market.readiness?.requiredReady || market.phase !== null || Boolean(market.intent)
            }
            onClick={() => market.setSetupOpen(false)}
          >
            Start Chatting
          </Action>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
