import * as React from "react";
import type { CatalogEntry } from "@jai/plugin-api/marketplace";
import type { Route } from "@jai/plugin-api/contracts";
import { modelKey } from "@jai/plugin-api/models";
import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import { pluginReady } from "./marketplace-types";
import type { MarketplaceController } from "./useMarketplace";

/** The clean renderer is built without optional Router implementation code. Source previews keep their original composition. */
declare const __JAI_CLEAN_SLATE_RENDERER__: boolean;
export const cleanRenderer =
  typeof __JAI_CLEAN_SLATE_RENDERER__ !== "undefined" && __JAI_CLEAN_SLATE_RENDERER__;
export interface InstalledCapabilities {
  installed: boolean;
  planner: boolean;
  router: boolean;
  requiredReady: boolean;
  modelsConnected: boolean;
  contextReady: boolean;
  openMarketplace?: () => void;
}
const preview: InstalledCapabilities = {
  installed: false,
  planner: true,
  router: true,
  requiredReady: true,
  modelsConnected: true,
  contextReady: true,
};
export const InstalledCapabilitiesContext = React.createContext(preview);
export const useInstalledCapabilities = () => React.useContext(InstalledCapabilitiesContext);
export function useMarketplaceCapabilities(
  market: MarketplaceController,
  routerTag?: string | null,
): InstalledCapabilities {
  const active = market.installed.lineages.filter(pluginReady);
  const planner =
    !market.installedError && active.some((plugin) => plugin.manifest.kinds.includes("organizer"));
  const router =
    !market.installedError &&
    !!routerTag &&
    routerTag !== "none@1" &&
    active.some((plugin) =>
      plugin.manifest.choices.some(
        (choice) => choice.kind === "router" && choice.tag === routerTag,
      ),
    );
  const installed = market.enabled || cleanRenderer;
  const modelsConnected = !!market.readiness?.modelsConnected;
  const contextReady = !!market.readiness?.contextReady;
  const requiredReady = !!market.readiness?.requiredReady && !market.installedError;
  return React.useMemo(
    () =>
      installed
        ? {
            installed,
            planner,
            router,
            requiredReady,
            modelsConnected,
            contextReady,
            openMarketplace: () => market.setSetupOpen(true),
          }
        : preview,
    [installed, planner, router, requiredReady, modelsConnected, contextReady, market.setSetupOpen],
  );
}
/** A model label and its possible efforts are display facts. The installed Router, if any, makes the actual routing decision. */
export function singleModel<
  R extends Pick<Route, "provider" | "model"> &
    Partial<
      Pick<Route, "billing" | "managedSession" | "chatPickOnly" | "userTurnOnly" | "exhausted">
    >,
>(routes: readonly R[]): R | undefined {
  const eligible = routes.filter(
    (route) =>
      route.billing !== "key" &&
      !route.chatPickOnly &&
      !route.managedSession &&
      !route.userTurnOnly &&
      !route.exhausted,
  );
  if (!eligible.length || new Set(eligible.map((route) => modelKey(route))).size !== 1)
    return undefined;
  return eligible[0];
}
export function installedEffortDisplay(routes: Route[], requested: string | undefined) {
  const effortLevels = availableEfforts(routes);
  return {
    effortLevels,
    effort: resolveEffort(effortLevels, requested as Parameters<typeof resolveEffort>[1]),
  };
}
export type MarketplaceChange = { catalog?: CatalogEntry[] };
