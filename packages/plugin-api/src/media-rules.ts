/**
 * The media limits and route capability checks, apart from media.ts so the renderer can import them: nothing here touches Node.
 */
import type { Route } from "./contracts.ts";

/** Reconciled defaults for multimodal user attachments and active context media budgets. */
export const MEDIA_LIMITS = {
  maxAttachmentsPerMessage: 10,
  maxImageBytes: 5 * 1024 * 1024,
  maxImageDimension: 2048,
  maxPdfBytes: 15 * 1024 * 1024,
  hardMaxPdfPages: 250,
  maxTextBytes: 512 * 1024,
  maxMessageRawBytes: 18 * 1024 * 1024,
  maxActiveRawBytes: 18 * 1024 * 1024,
  pdfTokensPerPage: 3000,
  pdfBytesPerEstimatedPage: 50 * 1024,
} as const;

export const DEFAULT_CONTEXT_WINDOW = 32_000;
export const SOFT_BUDGET_TRIGGER = 0.65;
export const ACTIVE_MEDIA_SOFT_SHARE = 0.4;

export interface MediaCapabilities {
  images: boolean;
  imageFormats: Set<string>;
  pdf: boolean;
}

export interface RouteSupportOptions {
  canConvertGif?: boolean;
  effort?: string;
}

/** Active media token ceiling derived from contextWindow (40% of the 65% soft budget, unclamped across 200k/1M windows). */
export function maxActiveMediaTokens(contextWindow?: number): number {
  const effectiveWindow =
    typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  return Math.floor(effectiveWindow * SOFT_BUDGET_TRIGGER * ACTIVE_MEDIA_SOFT_SHARE);
}

/** Maximum admissible PDF pages for a route's contextWindow. */
export function maxPdfPagesForWindow(contextWindow?: number): number {
  return Math.min(
    MEDIA_LIMITS.hardMaxPdfPages,
    Math.floor(maxActiveMediaTokens(contextWindow) / MEDIA_LIMITS.pdfTokensPerPage),
  );
}

/** Resolves effective media capabilities for a route (per-effort variant when available, else family/route level). */
export function resolveRouteCapabilities(
  route: Pick<
    Route,
    "effort" | "supportsImages" | "supportedImageFormats" | "supportsPdf" | "effortCapabilities"
  >,
  effort?: string,
): Pick<Route, "supportsImages" | "supportedImageFormats" | "supportsPdf"> {
  const key = effort ?? route.effort;
  const variant = key ? route.effortCapabilities?.[key] : undefined;
  return variant ?? route;
}

/** Strict capability check: supportsImages/supportsPdf must be === true; checks supportedImageFormats when set. */
export function routeSupports(
  route:
    | Pick<
        Route,
        "effort" | "supportsImages" | "supportedImageFormats" | "supportsPdf" | "effortCapabilities"
      >
    | null
    | undefined,
  needs: MediaCapabilities,
  options?: RouteSupportOptions,
): boolean {
  if (!route) return false;
  const cap = resolveRouteCapabilities(route, options?.effort);
  if (needs.pdf && cap.supportsPdf !== true) return false;
  if (needs.images) {
    if (cap.supportsImages !== true) return false;
    if (needs.imageFormats.size > 0 && Array.isArray(cap.supportedImageFormats)) {
      const supported = new Set(cap.supportedImageFormats.map((f) => f.toLowerCase()));
      for (const format of needs.imageFormats) {
        const lower = format.toLowerCase();
        if (supported.has(lower)) continue;
        if (lower === "image/gif" && options?.canConvertGif && supported.has("image/png")) continue;
        return false;
      }
    }
  }
  return true;
}
