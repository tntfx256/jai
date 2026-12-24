import * as React from "react";
import { RefreshCw, Search } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { Input } from "@jai/ui/components/ui/input";
import type { SlotKind } from "@jai/plugin-api/marketplace";
import type { ProviderAccountSummary, ProviderStatusSummary } from "@jai/plugin-api/contracts";
import {
  catalogDescription,
  catalogGroup,
  catalogLabel,
  installedDescription,
  installedLabel,
  pluginReady,
  type InstalledPlugin,
  type ListedEntry,
  type MarketplaceActivity,
  type ModelSetting,
} from "./marketplace-types";
import type { MarketplaceController } from "./useMarketplace";
import { MemorySources } from "./MemorySources";
import { DeveloperLog } from "./DeveloperLog";
import {
  AccessNotice,
  Action,
  Group,
  Manifest,
  Notice,
  PublisherLabel,
  Row,
} from "./marketplace-controls";
export { MarketplaceReviewDialog } from "./MarketplaceReview";

/** JAI's own words for each failure. A plugin's own error text is shown only in the developer log of a local plugin. */
const FAILURES: Record<NonNullable<InstalledPlugin["failure"]>, string> = {
  "start-failed": "It failed to start.",
  "start-timeout": "It did not start within 10 seconds.",
  stopped: "Its process stopped.",
  protocol: "It sent a message JAI could not read.",
  "call-failed": "A recent call failed or took too long.",
  "provider-review": "JAI has no developer review for this provider, so it does not load it.",
  "reserved-name":
    "Its name starts with “jai/”, and JAI can’t confirm that JAI signed it, so it does not run. If it came from the Marketplace, update JAI.",
  "not-accepted": "JAI could not load it.",
};
/** Making an installed Context, Memory or Skills the one in use. */
export function useSlotChoice(market: MarketplaceController) {
  const [busy, setBusy] = React.useState(false),
    [failed, setFailed] = React.useState<SlotKind | null>(null);
  const use = (plugin: InstalledPlugin, kind: SlotKind) => {
    const choices = plugin.manifest.choices.filter((choice) => choice.kind === kind);
    // JAI's own Memory and Skills list their versions oldest first. A Context lists its styles, its main one first.
    const choice = kind === "context" ? choices[0]! : choices.at(-1)!;
    setBusy(true);
    setFailed(null);
    void market
      .api!.choice({
        lineage: plugin.lineage,
        kind,
        tag: choice.tag,
        revision: market.readiness?.settingsRevision,
      })
      .then(market.refreshInstalled)
      .then(market.restoreFocus)
      .catch(() => setFailed(kind))
      .finally(() => setBusy(false));
  };
  return { busy, failed, use };
}
/** What can be wrong with the lists: the Marketplace not answering, or what is installed not being readable. */
function CatalogNotices({ market }: { market: MarketplaceController }) {
  return (
    <>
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
    </>
  );
}
/** The withdrawn and changed-folder notices already explain those two. */
function showsFailure(plugin: InstalledPlugin) {
  if (plugin.status === "revoked" || plugin.withdrawalReason || plugin.reapprovalRequired)
    return false;
  // A linked plugin is also marked changed when it is unavailable for another, recorded reason.
  return !(plugin.linkedChanged && plugin.failure === "start-failed");
}
export function pluginStatus(plugin: InstalledPlugin) {
  if (plugin.status === "revoked") return "Withdrawn by the Marketplace";
  if (plugin.linkedChanged) return "Linked plugin unavailable";
  if (plugin.reapprovalRequired) return "Approval required";
  if (plugin.desired === "off") return "Off";
  if (plugin.status === "ready") return plugin.failure ? "Active · A call failed" : "Active";
  if (plugin.status === "starting" || plugin.status === "stopping") return "Updating…";
  return "Unavailable";
}
function identity(plugin: InstalledPlugin) {
  return `${plugin.manifest.publisher} · ${plugin.id} · ${plugin.version}`;
}
const appeal = (
  <a className="text-[var(--link)] underline" href="mailto:jai@tntfx.io">
    Report or appeal
  </a>
);
const connectionFailed = "Couldn’t complete the connection. Try again.";
/** The sentence for a code from `connectionChange` in plugin-marketplace-ipc.ts. */
function connectionFailureText(code: string, provider: string) {
  if (code === "KEY_REJECTED") return `${provider} rejected this key. Check it and paste it again.`;
  if (code === "ACCESS_DENIED")
    return `${provider} denied access. Check the permissions of the key or account.`;
  if (code === "KEY_CREDITS") return `${provider} reports no credit left or a spending limit.`;
  if (code === "QUOTA_EXHAUSTED" || code === "RATE_LIMITED")
    return `${provider} has reached a usage limit. Try again later.`;
  if (code === "PERMISSION_DENIED") return "Permission was not given, so nothing changed.";
  if (code === "TEMPORARY")
    return `Couldn’t reach ${provider}. Check your connection and try again.`;
  return connectionFailed;
}
export function ProviderConnection({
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
    [error, setError] = React.useState("");
  const lineage = plugin.lineage;
  const keyField = React.useRef<HTMLInputElement>(null);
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
    else setError(connectionFailed);
    if (statusResult.status === "fulfilled" && Array.isArray(statusResult.value))
      setStatuses(statusResult.value as ProviderStatusSummary[]);
    else setError(connectionFailed);
    if (accountResult.status === "fulfilled" && Array.isArray(accountResult.value))
      setAccounts(accountResult.value as ProviderAccountSummary[]);
  }, [invoke]);
  React.useEffect(() => {
    void load();
  }, [load]);
  const act = async (kind: ModelSetting["kind"], accountId?: string) => {
    if (busy && kind !== "cancelSignIn") return;
    setError("");
    setBusy(kind);
    const secret = kind === "saveKey" ? key.trim() : undefined;
    if (kind === "saveKey") setKey("");
    try {
      const result = await invoke({ kind, accountId, ...(secret ? { key: secret } : {}) });
      await load();
      await market.refreshInstalled();
      if (result && typeof result === "object" && "failed" in result)
        setError(connectionFailureText(String(result.failed), installedLabel(plugin)));
    } catch {
      setError(connectionFailed);
    } finally {
      setBusy(null);
    }
  };
  const keyProvider = connectionMode === "key";
  const signInProvider = connectionMode === "sign-in";
  const connected = statuses.some((item) => item.status === "connected");
  // The field appears once the provider says it takes a key, after the dialog has placed its first focus.
  // And again after a change, which disabled the field and dropped its focus: a refused key is pasted again at once.
  React.useEffect(() => {
    if (keyProvider && !busy) keyField.current?.focus();
  }, [keyProvider, busy]);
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
            {error}
          </p>
        )}
        {keyProvider ? (
          <>
            <label className="space-y-1 text-sm">
              <span>API key</span>
              <Input
                ref={keyField}
                type="password"
                autoComplete="off"
                aria-label={`${installedLabel(plugin)} API key`}
                placeholder="Paste your API key"
                value={key}
                onChange={(event) => setKey(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.repeat && !busy && key.trim())
                    void act("saveKey");
                }}
                disabled={Boolean(busy)}
              />
            </label>
            <Action disabled={Boolean(busy)} onClick={() => void act("removeKey")}>
              Remove Key
            </Action>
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

export function PluginDetails({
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
  const update = market.installed.updates.find(
    (item) => item.kind === "plugin" && item.lineage === plugin.lineage && item.badge,
  );
  const shared = plugin.owners.includes("user") && plugin.owners.length > 1;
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
            {pluginStatus(plugin)} · {identity(plugin)}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-auto">
          <AccessNotice />
          <Manifest
            manifest={plugin.manifest}
            hash={plugin.hash}
            source={plugin.source}
            official={plugin.official}
          />
          <Row
            title="Owners"
            description={plugin.ownerLabels.map((owner) => owner.label).join(", ") || "None"}
          />
          {plugin.withdrawalReason && (
            <Notice title="Withdrawn by the Marketplace" warning>
              {plugin.withdrawalReason}
              <p className="mt-1">The plugin is disabled and its data is kept.</p>
              {appeal}
            </Notice>
          )}
          {plugin.linkedChanged && (
            <Notice title="Linked plugin unavailable" warning>
              Review the current folder before running it again.
            </Notice>
          )}
          {showsFailure(plugin) && plugin.failure && (
            <Notice title={plugin.status === "ready" ? "A call failed" : "Not working"} warning>
              {FAILURES[plugin.failure]}
              {plugin.status === "quarantined" && " Restart JAI to try again."}
            </Notice>
          )}
          {plugin.reapprovalRequired && !plugin.withdrawalReason && (
            <Notice title="Approval required">Review the package before enabling it again.</Notice>
          )}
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
          {plugin.source !== "marketplace" && market.api && (
            <DeveloperLog plugin={plugin} api={market.api} />
          )}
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
          {update && (
            <Action
              onClick={() => {
                onClose();
                market.reviewCatalog(update.entry, undefined, true);
              }}
            >
              Review Update
            </Action>
          )}
          {plugin.linkedChanged && (
            <Action
              onClick={() => {
                onClose();
                market.lifecycle("refresh-link", plugin.lineage);
              }}
            >
              Review Changes
            </Action>
          )}
          {plugin.reapprovalRequired && !plugin.withdrawalReason && !plugin.linkedChanged && (
            <Action
              onClick={() => {
                onClose();
                market.lifecycle("reapprove", plugin.lineage);
              }}
            >
              Review Approval
            </Action>
          )}
          {plugin.status !== "revoked" && !plugin.reapprovalRequired && !plugin.linkedChanged && (
            <Action
              onClick={() => {
                onClose();
                market.lifecycle(plugin.desired === "off" ? "on" : "off", plugin.lineage);
              }}
            >
              {plugin.desired === "off" ? "Turn On" : "Turn Off"}
            </Action>
          )}
          {shared && (
            <Action
              onClick={() => {
                onClose();
                market.lifecycle("remove-direct", plugin.lineage);
              }}
            >
              Remove My Copy
            </Action>
          )}
          <Action
            onClick={() => {
              onClose();
              market.lifecycle("remove", plugin.lineage);
            }}
          >
            {shared ? "Remove From All Packs…" : "Remove"}
          </Action>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MarketplacePanel({
  market,
  initialTab = "installed",
  only,
}: {
  market: MarketplaceController;
  initialTab?: "installed" | "catalog";
  /** The one kind of part the Marketplace shows, until the person asks for all of them. */
  only?: "provider" | "tool";
}) {
  const [query, setQuery] = React.useState(""),
    [tab, setTab] = React.useState<"installed" | "catalog" | "activity">(initialTab);
  const [manage, setManage] = React.useState<string | null>(null),
    [connect, setConnect] = React.useState<string | null>(null);
  const context = useSlotChoice(market);
  const [advanced, setAdvanced] = React.useState(false);
  const [activityDetail, setActivityDetail] = React.useState<MarketplaceActivity | null>(null);
  const [shown, setShown] = React.useState(only);
  const search = React.useRef<HTMLInputElement>(null);
  const catalog = market.catalog.filter(
    (entry) =>
      (!shown || catalogGroup(entry) === shown) &&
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
  const contextReady = market.readiness?.contextReady ?? false;
  const disabled = market.phase !== null || Boolean(market.intent);
  const catalogRow = (entry: ListedEntry) => {
    const already =
      entry.kind === "plugin"
        ? market.installed.lineages.find(
            (plugin) =>
              plugin.id === entry.id &&
              plugin.hash === entry.sha256 &&
              plugin.source === "marketplace",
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
    const existing =
      entry.kind === "plugin"
        ? market.installed.lineages.find((plugin) => plugin.id === entry.id)
        : market.installed.packs.find((pack) => pack.pack.id === entry.id);
    const update = market.installed.updates.find(
      (item) =>
        item.entry.kind === entry.kind &&
        item.entry.id === entry.id &&
        item.entry.sha256 === entry.sha256 &&
        item.badge,
    );
    const localReplacement = existing && "source" in existing && existing.source !== "marketplace";
    if (existing && !update && !localReplacement) return null;
    return (
      <Row
        key={`${entry.id}:${entry.version}:${entry.sha256}`}
        title={catalogLabel(entry)}
        description={`${catalogDescription(entry)} · ${entry.publisher} · ${entry.version} · ${Math.ceil(entry.size / 1024)} KB`}
        badge={<PublisherLabel official={entry.official} />}
      >
        <Action
          disabled={disabled}
          onClick={() => market.reviewCatalog(entry, undefined, Boolean(update))}
        >
          {localReplacement
            ? "Review Replacement"
            : update
              ? "Review Update"
              : entry.kind === "pack"
                ? "Review Pack"
                : "Install"}
        </Action>
      </Row>
    );
  };
  const installedRow = (plugin: InstalledPlugin) => (
    <Row
      key={plugin.lineage}
      row={plugin.id}
      title={installedLabel(plugin)}
      description={`${pluginStatus(plugin)} · ${installedDescription(plugin)} · ${plugin.manifest.publisher}${plugin.metadataStale ? " · Metadata out of date" : ""}${market.installed.updates.some((item) => item.kind === "plugin" && item.lineage === plugin.lineage && item.badge) ? " · Update available" : ""}`}
      badge={<PublisherLabel official={plugin.official} source={plugin.source} />}
    >
      {plugin.manifest.kinds.includes("provider") && pluginReady(plugin) && (
        <Action disabled={disabled} onClick={() => setConnect(plugin.lineage)}>
          Connect
        </Action>
      )}
      {!contextReady &&
        pluginReady(plugin) &&
        plugin.manifest.choices.some((choice) => choice.kind === "context") && (
          <Action
            primary
            disabled={disabled || context.busy}
            onClick={() => context.use(plugin, "context")}
          >
            Use Context
          </Action>
        )}
      <Action disabled={disabled} onClick={() => setManage(plugin.lineage)}>
        Manage
      </Action>
    </Row>
  );
  const packs = market.installed.packs.map(
    ({ key, pack, status, official, withdrawalReason, manual, provenance }) => {
      const update = market.installed.updates.find(
        (item) => item.kind === "pack" && item.lineage === key && item.badge,
      );
      return (
        <Row
          key={key}
          row={pack.id}
          title={pack.label}
          badge={<PublisherLabel official={official} source={pack.source} />}
          description={
            <>
              {pack.members.length} plugins ·{" "}
              {status === "changed"
                ? "Changed by you"
                : status === "withdrawn"
                  ? "Withdrawn by the Marketplace"
                  : "Installed"}
              {update ? " · Update available" : ""}
              {provenance.map((item) => (
                <span key={item.label} className="block">
                  {item.label} · Changed by you · {item.actual} (pack chose {item.chosen})
                </span>
              ))}
              {manual.length > 0 && !provenance.length && (
                <span className="block">Your changes are kept.</span>
              )}
              {withdrawalReason && (
                <span className="block">
                  {withdrawalReason} · {appeal}
                </span>
              )}
            </>
          }
        >
          {update && (
            <Action
              disabled={disabled}
              onClick={() => market.reviewCatalog(update.entry, undefined, true)}
            >
              Review Update
            </Action>
          )}
          <Action disabled={disabled} onClick={() => market.lifecycle("remove-pack", key)}>
            Remove Pack
          </Action>
        </Row>
      );
    },
  );
  const details = market.installed.lineages.find((plugin) => plugin.lineage === manage),
    connection = market.installed.lineages.find((plugin) => plugin.lineage === connect);
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Providers, tools and everything else JAI can do.
      </p>
      <nav aria-label="Plugins view" className="flex gap-1">
        {(["installed", "catalog", "activity"] as const).map((item) => (
          <Button
            key={item}
            type="button"
            size="sm"
            variant={item === tab ? "secondary" : "ghost"}
            aria-current={item === tab ? "page" : undefined}
            onClick={() => {
              setTab(item);
              if (item === "activity") void market.refreshInstalled();
            }}
          >
            {item === "catalog" ? "Marketplace" : item === "installed" ? "Installed" : "Activity"}
          </Button>
        ))}
      </nav>
      {tab !== "activity" && (
        <div className="flex items-center gap-2">
          <Search size={16} className="shrink-0 text-muted-foreground" />
          <Input
            ref={search}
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
      <CatalogNotices market={market} />
      {context.failed && (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t select Context. Refresh and try again.
        </p>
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
      {tab === "installed" ? (
        <>
          <Group title="Installed plugins">
            {installed.map(installedRow)}
            {!installed.length && (
              <p className="py-2 text-xs text-muted-foreground">No installed plugins.</p>
            )}
          </Group>
          {packs.length > 0 && <Group title="Packs">{packs}</Group>}
          {market.installed.retained.length > 0 && (
            <Group title="Retained plugin data">
              {market.installed.retained.map((item) => (
                <Row
                  key={item.lineage}
                  title={item.id}
                  description="Private data kept for a future reinstall"
                >
                  {item.local && (
                    <Action
                      disabled={disabled}
                      onClick={() => market.reviewLocal("archive", false, item.lineage)}
                    >
                      Reimport Local Plugin…
                    </Action>
                  )}
                  {item.local && (
                    <Action
                      disabled={disabled}
                      onClick={() => market.reviewLocal("folder", false, item.lineage)}
                    >
                      Reimport Folder…
                    </Action>
                  )}
                  <Action
                    disabled={disabled}
                    onClick={() => market.lifecycle("delete-data", item.lineage)}
                  >
                    Delete Data…
                  </Action>
                </Row>
              ))}
            </Group>
          )}
        </>
      ) : tab === "catalog" ? (
        <Group
          title={shown === "provider" ? "Models" : shown === "tool" ? "Tools" : "Marketplace"}
          aside={
            shown && (
              <Action
                onClick={() => {
                  setShown(undefined);
                  // The button goes with its press.
                  search.current?.focus();
                }}
              >
                Show All
              </Action>
            )
          }
        >
          {catalog.map(catalogRow)}
          {!catalog.length && (
            <p className="py-2 text-xs text-muted-foreground">No matching packages.</p>
          )}
        </Group>
      ) : (
        <Group title="Activity">
          {market.installed.activity.length ? (
            market.installed.activity
              .filter((item) =>
                `${item.label} ${item.action} ${item.detail ?? ""}`
                  .toLowerCase()
                  .includes(query.trim().toLowerCase()),
              )
              .map((item) => (
                <Row
                  key={item.id}
                  title={item.label}
                  description={`${new Date(item.at).toLocaleString()} · ${item.action}`}
                >
                  {item.detail && <Action onClick={() => setActivityDetail(item)}>Details</Action>}
                </Row>
              ))
          ) : (
            <p className="py-2 text-xs text-muted-foreground">
              Plugin installs and permission decisions will appear here.
            </p>
          )}
          <Row
            title="Previous change"
            description={
              market.installed.rollbackAvailable
                ? "The previous version is available until successful use."
                : (market.installed.rollbackReason ?? "No previous version is available.")
            }
          >
            <Action
              disabled={disabled || !market.installed.rollbackAvailable}
              onClick={() => market.lifecycle("rollback")}
            >
              Go Back
            </Action>
          </Row>
        </Group>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Action disabled={disabled} onClick={() => market.reviewLocal("offline")}>
          Import Plugin…
        </Action>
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
      {activityDetail && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setActivityDetail(null);
          }}
        >
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{activityDetail.label} · Activity</DialogTitle>
              <DialogDescription>
                {new Date(activityDetail.at).toLocaleString()} · {activityDetail.action}
              </DialogDescription>
            </DialogHeader>
            <p className="text-sm whitespace-pre-wrap">{activityDetail.detail}</p>
            <DialogFooter>
              <Action onClick={() => setActivityDetail(null)}>Close</Action>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
