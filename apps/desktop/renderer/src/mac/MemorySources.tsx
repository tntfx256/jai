import * as React from "react";
import { Switch } from "@jai/ui/components/ui/switch";
import type { DiscoverySettings } from "@jai/plugin-api/tools";
import type { InstalledPlugin, MarketplaceAPI } from "./marketplace-types";

export function MemorySources({
  plugin,
  api,
  revision,
}: {
  plugin: InstalledPlugin;
  api: MarketplaceAPI;
  revision: string;
}) {
  const [state, setState] = React.useState<DiscoverySettings | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const lookup = React.useCallback(async () => {
    if (!api.discoverySettings) return;
    setFailed(false);
    try {
      setState(await api.discoverySettings({ lineage: plugin.lineage, hash: plugin.hash }));
    } catch {
      setState(null);
      setFailed(true);
    }
  }, [api, plugin.lineage, plugin.hash, revision]);
  React.useEffect(() => {
    void lookup();
  }, [lookup]);
  const change = async (source: string, enabled: boolean) => {
    if (busy || !api.discoveryChange) return;
    setBusy(true);
    setFailed(false);
    try {
      setState(
        await api.discoveryChange({ lineage: plugin.lineage, hash: plugin.hash, source, enabled }),
      );
    } catch {
      await lookup();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  if (!api.discoverySettings || !api.discoveryChange) return null;
  return (
    <section className="space-y-2" aria-label="Memory sources">
      <h3 className="text-sm font-semibold">Search and read sources</h3>
      <p className="text-[13px] text-muted-foreground">
        Choose which tools Memory can use. Enabled search tools receive the search query. Read
        access allows Memory to read a matching search result.
      </p>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Couldn’t update Memory sources. Try again.
        </p>
      )}
      {state && !state.active && (
        <p className="text-sm text-muted-foreground">Choose this Memory plugin first.</p>
      )}
      {state?.active && !state.sources.length && (
        <p className="text-sm text-muted-foreground">
          Install a tool that provides search or read.
        </p>
      )}
      {state?.sources.map((source) => {
        const name = source.pluginId === "jai/web" ? "Web" : source.pluginId;
        const action = source.operation === "search" ? "Search" : "Read";
        const label = `${name} · ${action}`;
        return (
          <label
            key={source.id}
            className="flex min-h-[42px] items-center justify-between gap-3 py-1"
          >
            <div className="min-w-0">
              <span className="text-sm font-medium">{label}</span>
              <div className="text-[13px] text-muted-foreground">
                {source.pluginId === "jai/web" ? "Public web" : source.name}
              </div>
            </div>
            <Switch
              aria-label={label}
              checked={source.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => void change(source.id, enabled)}
            />
          </label>
        );
      })}
    </section>
  );
}
