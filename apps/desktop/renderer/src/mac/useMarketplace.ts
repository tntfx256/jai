import * as React from "react";
import type { CatalogEntry } from "@jai/plugin-api/marketplace";
import { catalogLabel } from "./marketplace-types";
import { cleanRenderer } from "./InstalledCapabilities";
import type {
  InstalledMarketplace,
  MarketplaceAPI,
  MarketplaceIntent,
  MarketplaceReadiness,
  MarketplaceReview,
} from "./marketplace-types";

const empty: InstalledMarketplace = { revision: "", lineages: [], packs: [] };
type ReviewRequest = {
  title: string;
  approveLabel: string;
  run: (current: () => boolean) => Promise<MarketplaceReview | null>;
  catalogKey?: Pick<CatalogEntry, "kind" | "id">;
  intent?: MarketplaceIntent;
  offline?: boolean;
};
export function useMarketplace(api: MarketplaceAPI | undefined, onChanged?: () => void) {
  const [enabled, setEnabled] = React.useState(cleanRenderer);
  const [readiness, setReadiness] = React.useState<MarketplaceReadiness | null>(null);
  const [setupOpen, setSetupOpen] = React.useState(false);
  const [installed, setInstalled] = React.useState(empty);
  const [catalog, setCatalog] = React.useState<CatalogEntry[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [catalogError, setCatalogError] = React.useState(false);
  const [installedError, setInstalledError] = React.useState(false);
  const [activity, setActivity] = React.useState<string[]>([]);
  const [request, setRequest] = React.useState<ReviewRequest | null>(null);
  const [review, setReview] = React.useState<MarketplaceReview | null>(null);
  const [phase, setPhase] = React.useState<"preparing" | "review" | "applying" | "error" | null>(
    null,
  );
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
        if (!ready.requiredReady) setSetupOpen(true);
        void refreshCatalog();
      })
      .catch((error: unknown) => {
        if (
          !live ||
          (error instanceof Error &&
            /No handler registered|Unknown IPC channel/i.test(error.message))
        )
          return;
        setEnabled(true);
        setInstalledError(true);
        setSetupOpen(true);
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
          setSetupOpen(true);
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
      } catch {
        if (generation === action.current) setPhase("error");
      }
    },
    [api, closeIntent],
  );
  const cancel = React.useCallback(async () => {
    if (!api || phase === "applying" || applying.current) return;
    action.current++;
    setPhase(null);
    setReview(null);
    setRequest(null);
    await api.cancel(review?.token).catch(() => {});
    await closeIntent(request?.intent ?? null);
    busy.current = false;
  }, [api, phase, review, request, closeIntent]);
  const approve = React.useCallback(async () => {
    if (!api || !review || !request || phase !== "review" || applying.current) return;
    applying.current = true;
    const generation = ++action.current;
    setPhase("applying");
    try {
      await api.approve(review.token);
      if (generation !== action.current) return;
      setActivity((previous) => [`${request.title} completed`, ...previous].slice(0, 50));
      setReview(null);
      setRequest(null);
      setPhase(null);
      busy.current = false;
      await closeIntent(request.intent ?? null);
      await refreshInstalled();
    } catch {
      if (generation === action.current) {
        setReview(null);
        setPhase("error");
        await refreshInstalled();
      }
    } finally {
      applying.current = false;
    }
  }, [api, review, request, phase, closeIntent, refreshInstalled]);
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
  const reviewCatalog = (entry: CatalogEntry, from?: MarketplaceIntent) =>
    void prepare({
      title:
        entry.kind === "pack" ? `Review ${catalogLabel(entry)}` : `Install ${catalogLabel(entry)}`,
      approveLabel: "Install",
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
  const reviewLocal = (mode: "archive" | "folder" | "offline", linked = false) =>
    void prepare({
      title: mode === "offline" ? "Review Marketplace import" : "Review imported local plugin",
      offline: mode === "offline",
      approveLabel: "Install",
      run: () => api!.local({ mode, linked }),
    });
  const lifecycle = (
    kind: "off" | "on" | "remove" | "remove-pack" | "rollback",
    target?: string,
  ) => {
    const title =
      kind === "off"
        ? "Turn off plugin"
        : kind === "on"
          ? "Turn on plugin"
          : kind === "rollback"
            ? "Roll back change"
            : kind === "remove-pack"
              ? "Remove pack"
              : "Remove plugin";
    void prepare({ title, approveLabel: title, run: () => api!.lifecycle({ kind, target }) });
  };
  return {
    api,
    enabled,
    readiness,
    setupOpen,
    setSetupOpen,
    installed,
    catalog,
    loading,
    catalogError,
    installedError,
    activity,
    refreshInstalled,
    refreshCatalog,
    request,
    review,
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
