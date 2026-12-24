import * as React from "react";
import type { CatalogEntry } from "@jai/plugin-api/marketplace";
import { catalogLabel } from "./marketplace-types";
import { cleanRenderer } from "./InstalledCapabilities";
import type {
  InstalledMarketplace,
  ListedEntry,
  MarketplaceAPI,
  MarketplaceIntent,
  MarketplaceLifecycle,
  MarketplaceReadiness,
  MarketplaceReview,
} from "./marketplace-types";

const empty: InstalledMarketplace = {
  revision: 0,
  lineages: [],
  packs: [],
  updates: [],
  activity: [],
  retained: [],
  rollbackAvailable: false,
  rollbackReason: null,
};
type ReviewRequest = {
  title: string;
  approveLabel: string;
  run: (current: () => boolean) => Promise<MarketplaceReview | null>;
  catalogKey?: Pick<CatalogEntry, "kind" | "id">;
  intent?: MarketplaceIntent;
  offline?: boolean;
  lifecycleKind?: MarketplaceLifecycle;
};

/** Translate known store errors without displaying arbitrary plugin output or local paths. */
export function reviewFailure(error: unknown): string | null {
  const full = error instanceof Error ? error.message : "";
  // The host writes this sentence from a validated plugin ID and choice tag. Only Electron's own words may come before it.
  const unusable =
    /^(?:Error invoking remote method '[^']*': (?:Error: )?)?(JAI cannot use this plugin: .*)/s;
  const sentence = unusable.exec(full)?.[1];
  if (sentence) return sentence;
  // Words in quotes come from the package.
  const message = full.replace(/"[^"]*"/g, "");
  if (/incompatible|API range/i.test(message))
    return "This package is incompatible with the installed JAI version.";
  if (/publisher changed|continuity|publisher signature/i.test(message))
    return "The publisher change could not be verified. Choose a package with valid signing proof.";
  if (/revoked|withdrawn/i.test(message))
    return "The Marketplace withdrew a required package. It cannot be installed or restored.";
  if (/linked source|linked folder|folder.*changed/i.test(message))
    return "The linked files changed. Review their latest version before continuing.";
  if (/rollback|pending update|migration backup|migration.*changed/i.test(message))
    return "The previous version cannot be restored with the current data or settings. Finish the pending update or turn off its affected plugins.";
  if (/metadata expired|trust changed/i.test(message))
    return "Marketplace metadata has changed or expired. Refresh and review again.";
  return null;
}
/** The button that opened a review is often gone once it is applied. If focus was left on the page's body, or on a dialog's own box,
 * it goes to the changed package's row, else to the Marketplace heading. Focus on anything else stays where it is. */
function keepFocus(ids: string[]) {
  if (typeof document === "undefined") return;
  const held = document.activeElement;
  if (held && held !== document.body && held.getAttribute("data-slot") !== "dialog-content") return;
  const rows = ids.map((id) => `[data-row="${CSS.escape(id)}"] button:not(:disabled)`);
  // Inside the dialog on top, if there is one: the same rows can also be on the page behind it.
  const scope =
    [...document.querySelectorAll('[data-slot="dialog-content"]:not([data-closed])')].at(-1) ??
    document;
  for (const selector of [...rows, "[data-market-heading]"]) {
    const target = scope.querySelector<HTMLElement>(selector);
    if (target) return target.focus();
  }
}
export function useMarketplace(api: MarketplaceAPI | undefined, onChanged?: () => void) {
  const [enabled, setEnabled] = React.useState(cleanRenderer);
  const [readiness, setReadiness] = React.useState<MarketplaceReadiness | null>(null);
  // True once readiness has answered, either way: before that the setup page would guess.
  const [settled, setSettled] = React.useState(() => !api || typeof api.readiness !== "function");
  const [installed, setInstalled] = React.useState(empty);
  const [catalog, setCatalog] = React.useState<ListedEntry[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [catalogError, setCatalogError] = React.useState(false);
  const [installedError, setInstalledError] = React.useState(false);
  const [request, setRequest] = React.useState<ReviewRequest | null>(null);
  const [review, setReview] = React.useState<MarketplaceReview | null>(null);
  const [reviewError, setReviewError] = React.useState<string | null>(null);
  const [phase, setPhase] = React.useState<"preparing" | "review" | "applying" | "error" | null>(
    null,
  );
  // Read by the focus return, which runs after the render that opened or closed a review.
  const reviewing = React.useRef(phase !== null);
  reviewing.current = phase !== null;
  const [intent, setIntent] = React.useState<MarketplaceIntent | null>(null);
  const action = React.useRef(0),
    busy = React.useRef(false),
    applying = React.useRef(false),
    catalogLoad = React.useRef(0),
    installedLoad = React.useRef(0);
  const callback = React.useRef(onChanged);
  callback.current = onChanged;
  const refreshInstalled = React.useCallback(async () => {
    if (!api) return;
    const generation = ++installedLoad.current;
    try {
      const next = await api.list();
      if (generation !== installedLoad.current) return;
      setInstalled(next);
      const ready = await api.readiness();
      if (generation !== installedLoad.current) return;
      setReadiness(ready);
      setInstalledError(false);
      callback.current?.();
    } catch {
      if (generation === installedLoad.current) setInstalledError(true);
    }
  }, [api]);
  const refreshCatalog = React.useCallback(
    async (manual = false) => {
      if (!api) return;
      const generation = ++catalogLoad.current;
      setLoading(true);
      setCatalogError(false);
      try {
        const result = await api.refresh(manual);
        if (generation !== catalogLoad.current) return;
        setCatalog(result.catalog);
        setCatalogError(Boolean(result.indexError));
      } catch {
        if (generation === catalogLoad.current) setCatalogError(true);
      } finally {
        if (generation === catalogLoad.current) setLoading(false);
      }
      await refreshInstalled();
    },
    [api, refreshInstalled],
  );
  React.useEffect(() => {
    if (!api || typeof api.readiness !== "function") return;
    let live = true;
    // Preview hosts have no installed marketplace readiness handler. Keep their existing settings UI.
    void api
      .readiness()
      .then((ready) => {
        if (!live) return;
        setEnabled(true);
        setReadiness(ready);
        setSettled(true);
        void refreshCatalog();
      })
      .catch((error: unknown) => {
        if (live) setSettled(true);
        if (
          !live ||
          (error instanceof Error &&
            /No handler registered|Unknown IPC channel/i.test(error.message))
        )
          return;
        setEnabled(true);
        setInstalledError(true);
        void refreshCatalog();
      });
    return () => {
      live = false;
    };
  }, [api, refreshCatalog]);
  React.useEffect(() => {
    if (!enabled || typeof api?.onChange !== "function") return;
    return api.onChange((update) => {
      if (Array.isArray(update?.catalog)) setCatalog(update.catalog);
      void refreshInstalled();
    });
  }, [api, enabled, refreshInstalled]);
  React.useEffect(() => {
    if (!enabled || !api) return;
    let live = true,
      reading = false;
    const check = async () => {
      if (reading || busy.current || intent) return;
      reading = true;
      try {
        const next = await api.intent();
        if (live && next) {
          setIntent(next);
        }
      } catch {
      } finally {
        reading = false;
      }
    };
    void check();
    const interval = setInterval(check, 2000);
    return () => {
      live = false;
      clearInterval(interval);
    };
  }, [api, enabled, intent]);
  const closeIntent = React.useCallback(
    async (value: MarketplaceIntent | null) => {
      if (!value || !api) return;
      try {
        await api.intentClosed(value.requestId);
      } catch {}
      setIntent((current) => (current?.requestId === value.requestId ? null : current));
    },
    [api],
  );
  const prepare = React.useCallback(
    async (next: ReviewRequest) => {
      if (!api || busy.current) return;
      busy.current = true;
      const generation = ++action.current;
      setRequest(next);
      setReview(null);
      setReviewError(null);
      setPhase("preparing");
      try {
        const result = await next.run(() => generation === action.current);
        if (generation !== action.current) {
          if (result) await api.cancel(result.token).catch(() => {});
          return;
        }
        if (result) {
          setReview(result);
          setPhase("review");
        } else {
          busy.current = false;
          setRequest(null);
          setPhase(null);
          await closeIntent(next.intent ?? null);
        }
      } catch (error) {
        if (generation === action.current) {
          setReviewError(reviewFailure(error));
          setPhase("error");
        }
      }
    },
    [api, closeIntent],
  );
  // The packages of the review that is closing: where focus goes if the dialog cannot give it back.
  const focusOn = React.useRef<string[]>([]);
  const noteFocus = (ids: (string | undefined)[]) => {
    focusOn.current = ids.filter((id): id is string => Boolean(id));
  };
  /** Called when the review has finished closing and when the installed list has changed, whichever is last. The dialog returns focus
   * itself in a task of its own, so this waits for one. */
  const restoreFocus = React.useCallback(() => {
    setTimeout(() => {
      // A second review (delete the data too) may have opened meanwhile: its focus is its own.
      if (!reviewing.current) keepFocus(focusOn.current);
    }, 0);
  }, []);
  const cancel = React.useCallback(async () => {
    if (!api || phase === "applying" || applying.current) return;
    noteFocus([request?.catalogKey?.id, ...(review?.plugins.map((plugin) => plugin.id) ?? [])]);
    action.current++;
    setPhase(null);
    setReview(null);
    setRequest(null);
    await api.cancel(review?.token).catch(() => {});
    await closeIntent(request?.intent ?? null);
    busy.current = false;
    // A review opened by a link had its button on a row that is gone now.
    restoreFocus();
  }, [api, phase, review, request, closeIntent, restoreFocus]);
  const approve = React.useCallback(
    async (deleteAfter?: string) => {
      if (!api || !review || !request || phase !== "review" || applying.current) return;
      applying.current = true;
      noteFocus([request.catalogKey?.id, ...review.plugins.map((plugin) => plugin.id)]);
      const generation = ++action.current;
      let followup: string | undefined;
      setPhase("applying");
      try {
        await api.approve(review.token);
        if (generation !== action.current) return;
        if (
          request.lifecycleKind === "remove" &&
          review.plugins.some((plugin) => plugin.lineage === deleteAfter && !plugin.current)
        )
          followup = deleteAfter;
        setReview(null);
        setRequest(null);
        setPhase(null);
        busy.current = false;
        await closeIntent(request.intent ?? null);
        await refreshInstalled();
        if (!followup) restoreFocus();
      } catch (error) {
        if (generation === action.current) {
          setReview(null);
          setReviewError(reviewFailure(error));
          setPhase("error");
          await refreshInstalled();
        }
      } finally {
        applying.current = false;
        // Removal keeps data by default. Even after choosing deletion, a second exact host review
        // and separate approval are required before any data is deleted.
        if (followup) {
          const target = followup;
          await prepare({
            title: "Delete private plugin data?",
            approveLabel: "Delete Data",
            lifecycleKind: "delete-data",
            run: () => api.lifecycle({ kind: "delete-data", target }),
          });
        }
      }
    },
    [api, review, request, phase, closeIntent, refreshInstalled, prepare, restoreFocus],
  );
  const retry = () => {
    if (!request || !api || applying.current) return;
    busy.current = false;
    const key = request.catalogKey;
    if (!key) {
      void prepare(request);
      return;
    }
    void prepare({
      ...request,
      run: async (current) => {
        const refreshed = await api.refresh(true);
        if (!current()) return null;
        setCatalog(refreshed.catalog);
        setCatalogError(Boolean(refreshed.indexError));
        const entry = refreshed.catalog.find(
          (candidate) => candidate.id === key.id && candidate.kind === key.kind,
        );
        if (!entry) throw new Error("Catalogue entry is unavailable");
        return api.prepare({
          kind: entry.kind,
          id: entry.id,
          version: entry.version,
          sha256: entry.sha256,
        });
      },
    });
  };
  const reviewCatalog = (entry: CatalogEntry, from?: MarketplaceIntent, update = false) =>
    void prepare({
      title: update
        ? `Update ${catalogLabel(entry)}`
        : entry.kind === "pack"
          ? `Review ${catalogLabel(entry)}`
          : `Install ${catalogLabel(entry)}`,
      approveLabel: update ? "Update" : "Install",
      intent: from,
      catalogKey: { kind: entry.kind, id: entry.id },
      run: () =>
        api!.prepare({
          kind: entry.kind,
          id: entry.id,
          version: entry.version,
          sha256: entry.sha256,
        }),
    });
  const reviewLocal = (
    mode: "archive" | "folder" | "offline",
    linked = false,
    reuseLineage?: string,
  ) =>
    void prepare({
      title: mode === "offline" ? "Review Marketplace import" : "Review imported local plugin",
      offline: mode === "offline",
      approveLabel: "Install",
      run: () => api!.local({ mode, linked, ...(reuseLineage ? { reuseLineage } : {}) }),
    });
  const lifecycle = (kind: MarketplaceLifecycle, target?: string) => {
    const labels: Record<MarketplaceLifecycle, [string, string]> = {
      off: ["Turn off plugin?", "Turn Off"],
      on: ["Turn on plugin?", "Turn On"],
      rollback: ["Go back to previous version?", "Go Back"],
      "remove-pack": ["Remove pack?", "Remove Pack"],
      "remove-direct": ["Remove your separate installation?", "Remove My Copy"],
      remove: ["Remove plugin?", "Remove"],
      "delete-data": ["Delete private plugin data?", "Delete Data"],
      reapprove: ["Review plugin approval", "Approve"],
      "refresh-link": ["Linked plugin changed", "Approve Changes"],
    };
    const [title, approveLabel] = labels[kind];
    void prepare({
      title,
      approveLabel,
      lifecycleKind: kind,
      run: () => api!.lifecycle({ kind, target }),
    });
  };
  return {
    restoreFocus,
    api,
    enabled,
    readiness,
    settled,
    installed,
    catalog,
    loading,
    catalogError,
    installedError,
    /** False until the installed list has been read once. */
    installedRead: installed !== empty,
    refreshInstalled,
    refreshCatalog,
    request,
    review,
    reviewError,
    phase,
    intent,
    closeIntent,
    reviewCatalog,
    reviewLocal,
    lifecycle,
    cancel,
    approve,
    retry,
  };
}
export type MarketplaceController = ReturnType<typeof useMarketplace>;
