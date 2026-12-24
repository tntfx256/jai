import * as React from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@jai/ui/components/ui/dialog";
import { TooltipProvider } from "@jai/ui/components/ui/tooltip";
import { MarketplacePanel } from "./Marketplace";
import {
  PluginSearchField,
  PluginsPaneProvider,
  usePluginsPaneState,
  type PluginsPaneInitial,
} from "./PluginsPane";
import {
  PluginsSettings,
  ProviderCard,
  useProviderStatuses,
  type ProviderSettingsAPI,
} from "./SettingsDialog";
import type { MarketplaceController } from "./useMarketplace";

export type PluginsView = "providers" | "plugins";

/**
 * Providers and every other plugin, in a dialog of their own (the JAI menu's Plugins…). With the Marketplace it is the Marketplace
 * panel; a source run without one keeps the provider cards and the plugin choices, as two views.
 */
export function PluginsDialog({
  open,
  onClose,
  api,
  marketplace,
  onProvidersChanged,
  finalFocus,
  container,
  preview = false,
  initialView,
  initialTab,
  only,
  initialPlugins,
}: {
  open: boolean;
  onClose: () => void;
  api: ProviderSettingsAPI;
  marketplace?: MarketplaceController;
  onProvidersChanged?: () => void;
  finalFocus?: React.RefObject<HTMLElement | null>;
  container?: HTMLElement | null;
  preview?: boolean;
  /** Without the Marketplace: the view it opens on. */
  initialView?: PluginsView;
  /** With the Marketplace: the tab it opens on. */
  initialTab?: "installed" | "catalog";
  /** The one kind of part its Marketplace opens on. */
  only?: "provider" | "tool";
  /** Design boards only: a search typed and rows opened, as if the person had. */
  initialPlugins?: PluginsPaneInitial;
}) {
  const [view, setView] = React.useState<PluginsView>(initialView ?? "providers");
  React.useEffect(() => {
    if (open && initialView) setView(initialView);
  }, [open, initialView]);
  // The search and the rows the person opened live here, not in the pane: they stay while the dialog is open, whichever view
  // is shown, and are dropped when it closes. Nothing is saved.
  const plugins = usePluginsPaneState(initialPlugins);
  const { reset: resetPlugins, query: pluginQuery, setQuery: setPluginQuery } = plugins;
  React.useEffect(() => {
    if (!open) resetPlugins();
  }, [open, resetPlugins]);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const navRef = React.useRef<HTMLElement>(null);
  const searching = !marketplace && view === "plugins";
  const { statuses, loading, error, refresh } = useProviderStatuses(api, open && !marketplace);

  return (
    <PluginsPaneProvider value={plugins}>
      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          if (next) return;
          // Escape clears the search first; a second Escape closes the dialog.
          if (details.reason === "escape-key" && searching && pluginQuery) {
            details.cancel();
            setPluginQuery("");
            return;
          }
          onClose();
        }}
        modal={!preview}
      >
        <DialogContent
          container={container}
          finalFocus={preview ? false : finalFocus}
          // Opening doesn't focus the search, the first thing in the dialog to take focus: a view's own button does.
          initialFocus={preview ? false : () => navRef.current?.querySelector("button") ?? true}
          className="settings-window app-settings-window settings-sized flex flex-col gap-0 overflow-hidden p-0"
          aria-describedby={undefined}
          onKeyDown={(event) => {
            // ⌘F finds in the view that has a search; the app has no other ⌘F.
            if (
              searching &&
              event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              event.key.toLowerCase() === "f"
            ) {
              event.preventDefault();
              searchRef.current?.focus();
              searchRef.current?.select();
            }
          }}
        >
          <DialogHeader className="settings-toolbar">
            <DialogTitle tabIndex={-1} data-market-heading>
              Plugins
            </DialogTitle>
            {searching && <PluginSearchField inputRef={searchRef} />}
            {!marketplace && view === "providers" && (
              <Button
                size="icon-sm"
                variant="ghost"
                title="Refresh status"
                aria-label="Refresh provider status"
                disabled={loading}
                onClick={() => void refresh().then(() => onProvidersChanged?.())}
              >
                <RefreshCw aria-hidden="true" />
              </Button>
            )}
          </DialogHeader>
          <section className="settings-surface mx-3 mb-3 min-h-0 flex-1" aria-label="Plugins">
            <div className="settings-pane">
              {marketplace ? (
                // Mounted only while the dialog is open, so it opens on the tab asked for.
                open ? (
                  <MarketplacePanel market={marketplace} initialTab={initialTab} only={only} />
                ) : null
              ) : (
                <>
                  <nav ref={navRef} aria-label="Plugins view" className="mb-3 flex gap-1">
                    {(["providers", "plugins"] as const).map((item) => (
                      <Button
                        key={item}
                        type="button"
                        size="sm"
                        variant={item === view ? "secondary" : "ghost"}
                        aria-current={item === view ? "page" : undefined}
                        onClick={() => setView(item)}
                      >
                        {item === "providers" ? "Providers" : "Other plugins"}
                      </Button>
                    ))}
                  </nav>
                  {view === "providers" ? (
                    <TooltipProvider delay={300}>
                      {error && (
                        <p role="alert" className="py-1 text-sm text-destructive">
                          {error}
                        </p>
                      )}
                      {statuses.ids.map((id) => (
                        <ProviderCard
                          key={id}
                          id={id}
                          providers={statuses.all.filter((provider) => provider.id === id)}
                          api={api}
                          onChange={async () => {
                            onProvidersChanged?.();
                            await refresh();
                          }}
                        />
                      ))}
                    </TooltipProvider>
                  ) : // Read again each time the dialog opens, so are the instructions and AGENTS.md.
                  open ? (
                    <PluginsSettings api={api} />
                  ) : null}
                </>
              )}
            </div>
          </section>
        </DialogContent>
      </Dialog>
    </PluginsPaneProvider>
  );
}
