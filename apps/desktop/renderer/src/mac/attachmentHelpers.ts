import type { AttachmentSummary, Route, RouteCooldown } from "@jai/plugin-api/contracts";
import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import {
  MEDIA_LIMITS,
  maxPdfPagesForWindow,
  resolveRouteCapabilities,
  routeSupports,
  type MediaCapabilities,
} from "@jai/plugin-api/media-rules";
import type {
  CompatibilityWarning,
  ComposerAttachment,
  TranscriptAttachment,
} from "./AttachmentUI";

/** Maximum file size accepted from client paste/drop before handing off to main-process ingest. */
export const CLIENT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export {
  MEDIA_LIMITS as CLIENT_MEDIA_LIMITS,
  maxActiveMediaTokens,
  maxPdfPagesForWindow,
  resolveRouteCapabilities,
  routeSupports as routeSupportsMedia,
} from "@jai/plugin-api/media-rules";
export type { MediaCapabilities } from "@jai/plugin-api/media-rules";

function effectiveRouteEffort(
  route: Pick<Route, "effort" | "defaultEffort" | "supportsImages" | "supportsPdf"> & {
    efforts?: readonly string[];
  },
  effort?: string,
): string | undefined {
  if (route.efforts?.length) {
    return resolveEffort(availableEfforts([route]), effort ?? route.effort, route.defaultEffort);
  }
  return effort ?? route.effort ?? route.defaultEffort;
}

export function attachmentsKey(attachments?: readonly { id: string }[]): string {
  return attachments?.length ? attachments.map((item) => item.id).join(",") : "";
}

export function shouldResetSendGuard(
  prev: { chatId?: string; draft: string; attachmentsKey: string },
  next: { chatId?: string; draft: string; attachmentsKey: string; canSend: boolean },
): boolean {
  return (
    !next.canSend ||
    prev.chatId !== next.chatId ||
    prev.draft !== next.draft ||
    prev.attachmentsKey !== next.attachmentsKey
  );
}

type ClipboardItemLike = { kind?: string; getAsFile?: () => File | null };

export function extractClipboardFiles(
  clipboardData:
    | {
        items?: ArrayLike<ClipboardItemLike> | Iterable<ClipboardItemLike>;
        files?: ArrayLike<File> | Iterable<File>;
      }
    | null
    | undefined,
): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === "file") {
        const file = item.getAsFile?.();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length && clipboardData.files) {
    for (const file of Array.from(clipboardData.files)) {
      if (file) files.push(file);
    }
  }
  return files;
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const TEXT_LABEL_BY_EXT: Record<string, string> = {
  ts: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  jsonl: "JSONL",
  md: "Markdown",
  markdown: "Markdown",
  py: "Python",
  rs: "Rust",
  go: "Go",
  swift: "Swift",
  css: "CSS",
  scss: "SCSS",
  html: "HTML",
  htm: "HTML",
  svg: "SVG",
  yml: "YAML",
  yaml: "YAML",
  toml: "TOML",
  xml: "XML",
  csv: "CSV",
  tsv: "TSV",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  sql: "SQL",
};

function textTypeLabel(filename: string, mimeType: string): string {
  const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  if (ext && Object.hasOwn(TEXT_LABEL_BY_EXT, ext)) {
    return TEXT_LABEL_BY_EXT[ext];
  }
  if (mimeType === "image/svg+xml") return "SVG";
  if (mimeType === "application/json") return "JSON";
  if (mimeType === "text/markdown") return "Markdown";
  return "Plain text";
}

/**
 * A picture of the screen is an image named by the time it was taken ("Screen 14.02.png", from screen-capture.ts `screenFileName`; the
 * engine renames it .jpg if it had to bring a very busy picture down to its size limit): the composer shows it wide and whole, with
 * "Screen · 14:02" under it (docs/design/fullscreen-overlay.md). Any other attachment is not one.
 */
export function screenPicture(
  filename: string,
  kind?: string,
): { name: string; label: string } | undefined {
  const time =
    kind === "image" || kind === undefined
      ? /^Screen (\d\d)\.(\d\d)\.(?:png|jpe?g)$/.exec(filename)
      : null;
  return time
    ? { name: `Screen ${time[1]}:${time[2]}`, label: `Screen · ${time[1]}:${time[2]}` }
    : undefined;
}

export function toComposerAttachment(
  att: AttachmentSummary,
  thumbnailUrl?: string,
): ComposerAttachment {
  const screen = screenPicture(att.filename, att.kind);
  let meta: string | undefined;
  if (att.kind === "image" && att.width && att.height) {
    meta = `${att.width}×${att.height}`;
  } else if (att.kind === "pdf" && att.pageCount != null) {
    meta = `${att.pageCount} ${att.pageCount === 1 ? "page" : "pages"}`;
  } else if (att.kind === "text") {
    meta = textTypeLabel(att.filename, att.mimeType);
  }

  return {
    id: att.id,
    kind: att.kind,
    name: screen?.name ?? att.filename,
    sizeLabel: formatAttachmentBytes(att.byteSize),
    ...(meta ? { meta } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    status: att.status,
    ...(att.error ? { error: att.error } : {}),
    ...(screen ? { source: "screen" as const, label: screen.label } : {}),
  };
}

export function toTranscriptAttachment(
  att: AttachmentSummary,
  thumbnailUrl?: string,
): TranscriptAttachment {
  const dimensions =
    att.kind === "image" && att.width && att.height ? `${att.width}×${att.height}` : undefined;
  let meta: string | undefined;
  if (att.kind === "pdf" && att.pageCount != null) {
    meta = `${att.pageCount} ${att.pageCount === 1 ? "page" : "pages"}`;
  } else if (att.kind === "text") {
    meta = textTypeLabel(att.filename, att.mimeType);
  }

  return {
    id: att.id,
    kind: att.kind,
    name: screenPicture(att.filename, att.kind)?.name ?? att.filename,
    sizeLabel: formatAttachmentBytes(att.byteSize),
    ...(meta ? { meta } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(att.kind === "pdf" && att.pageCount != null ? { pageCount: att.pageCount } : {}),
  };
}

export function mediaNeedsFromSummaries(
  attachments: readonly Pick<AttachmentSummary, "kind" | "mimeType">[],
): MediaCapabilities {
  let images = false;
  const imageFormats = new Set<string>();
  let pdf = false;
  for (const att of attachments) {
    if (att.kind === "image") {
      images = true;
      if (att.mimeType) imageFormats.add(att.mimeType.toLowerCase());
    } else if (att.kind === "pdf") {
      pdf = true;
    }
  }
  return { images, imageFormats, pdf };
}

export function totalPdfPagesFromSummaries(
  attachments: readonly Pick<AttachmentSummary, "kind" | "pageCount" | "byteSize">[],
): number {
  let total = 0;
  for (const att of attachments) {
    if (att.kind !== "pdf") continue;
    total +=
      att.pageCount ??
      Math.max(1, Math.ceil((att.byteSize ?? 0) / MEDIA_LIMITS.pdfBytesPerEstimatedPage));
  }
  return total;
}

function pdfFitsRoute(
  route: Pick<Route, "contextWindow" | "supportsTools">,
  turnPdfPages: number,
): boolean {
  if (turnPdfPages <= 0) return true;
  if (route.supportsTools !== false) return true;
  return turnPdfPages <= maxPdfPagesForWindow(route.contextWindow);
}

export function pinnedCompatibilityWarning({
  pinnedRoutes,
  modelDisplayName,
  turnNeeds,
  turnPdfPages,
  onSwitchToAutomatic,
  automaticCandidates,
  cooldowns,
  effort,
}: {
  pinnedRoutes: readonly Route[];
  modelDisplayName: string;
  turnNeeds: MediaCapabilities;
  turnPdfPages: number;
  onSwitchToAutomatic?: () => void;
  automaticCandidates?: readonly Route[];
  cooldowns?: readonly RouteCooldown[];
  effort?: string;
}): CompatibilityWarning | null {
  if ((!turnNeeds.images && !turnNeeds.pdf) || pinnedRoutes.length === 0) return null;

  const automaticEligible = (
    r: Pick<
      Route,
      | "effort"
      | "supportsImages"
      | "supportedImageFormats"
      | "supportsPdf"
      | "effortCapabilities"
      | "supportsTools"
      | "contextWindow"
    > & {
      efforts?: readonly string[];
      defaultEffort?: string;
    },
  ) =>
    routeSupports(r, turnNeeds, {
      canConvertGif: true,
      effort: effectiveRouteEffort(r, effort),
    }) &&
    (!turnNeeds.pdf || pdfFitsRoute(r, turnPdfPages));
  const canSwitchToAutomatic =
    Boolean(onSwitchToAutomatic) &&
    (automaticCandidates === undefined
      ? true
      : automaticCandidates.some(automaticEligible) || (cooldowns ?? []).some(automaticEligible));

  const capabilityCompatible = pinnedRoutes.filter((r) =>
    routeSupports(r, turnNeeds, {
      canConvertGif: true,
      effort: effectiveRouteEffort(r, effort),
    }),
  );
  if (capabilityCompatible.length === 0) {
    const anyImages = pinnedRoutes.some(
      (r) => resolveRouteCapabilities(r, effectiveRouteEffort(r, effort)).supportsImages === true,
    );
    const anyPdf = pinnedRoutes.some(
      (r) => resolveRouteCapabilities(r, effectiveRouteEffort(r, effort)).supportsPdf === true,
    );
    let message: string;
    if (turnNeeds.pdf && turnNeeds.images && !anyPdf && !anyImages) {
      message = canSwitchToAutomatic
        ? `${modelDisplayName} doesn’t support PDF or image attachments. Switch to Automatic or remove them to send.`
        : `${modelDisplayName} doesn’t support PDF or image attachments. Remove or split them to send.`;
    } else if (turnNeeds.pdf && !anyPdf) {
      message = canSwitchToAutomatic
        ? `${modelDisplayName} doesn’t support PDF attachments. Switch to Automatic or remove them to send.`
        : `${modelDisplayName} doesn’t support PDF attachments. Remove or split the PDF to send.`;
    } else if (turnNeeds.images && !anyImages) {
      message = canSwitchToAutomatic
        ? `${modelDisplayName} doesn’t support image attachments. Switch to Automatic or remove them to send.`
        : `${modelDisplayName} doesn’t support image attachments. Remove them to send.`;
    } else {
      message = canSwitchToAutomatic
        ? `${modelDisplayName} doesn’t support one of the attached image formats. Switch to Automatic or remove it to send.`
        : `${modelDisplayName} doesn’t support one of the attached image formats. Remove it to send.`;
    }
    return {
      message,
      ...(canSwitchToAutomatic
        ? { actionLabel: "Switch to Automatic", onAction: onSwitchToAutomatic }
        : {}),
      blocksSend: true,
    };
  }

  if (turnNeeds.pdf && !capabilityCompatible.some((r) => pdfFitsRoute(r, turnPdfPages))) {
    const maxPages = Math.max(
      ...capabilityCompatible.map((r) => maxPdfPagesForWindow(r.contextWindow)),
    );
    return {
      message: canSwitchToAutomatic
        ? `${modelDisplayName} accepts up to ${maxPages} PDF pages in its context window (${turnPdfPages} attached). Switch to Automatic or remove the PDF to send.`
        : `${modelDisplayName} accepts up to ${maxPages} PDF pages in its context window (${turnPdfPages} attached). Remove or split the PDF to send.`,
      ...(canSwitchToAutomatic
        ? { actionLabel: "Switch to Automatic", onAction: onSwitchToAutomatic }
        : {}),
      blocksSend: true,
    };
  }

  return null;
}

export function automaticCompatibilityWarning({
  routes,
  automaticCandidates,
  cooldowns,
  turnNeeds,
  turnPdfPages = 0,
  effort,
}: {
  routes: readonly Route[];
  automaticCandidates: readonly Route[];
  cooldowns: readonly RouteCooldown[];
  turnNeeds: MediaCapabilities;
  turnPdfPages?: number;
  effort?: string;
}): CompatibilityWarning | null {
  if ((!turnNeeds.images && !turnNeeds.pdf) || routes.length === 0) return null;
  const supports = (
    r: Pick<
      Route,
      | "effort"
      | "supportsImages"
      | "supportedImageFormats"
      | "supportsPdf"
      | "effortCapabilities"
      | "supportsTools"
      | "contextWindow"
    > & {
      efforts?: readonly string[];
      defaultEffort?: string;
    },
  ) =>
    routeSupports(r, turnNeeds, {
      canConvertGif: true,
      effort: effectiveRouteEffort(r, effort),
    }) &&
    (!turnNeeds.pdf || pdfFitsRoute(r, turnPdfPages));
  if (automaticCandidates.some(supports)) {
    return null;
  }
  if (cooldowns.some(supports)) {
    return null;
  }
  const capabilityRoutes = [
    ...automaticCandidates.filter((r) =>
      routeSupports(r, turnNeeds, {
        canConvertGif: true,
        effort: effectiveRouteEffort(r, effort),
      }),
    ),
    ...cooldowns.filter((c) =>
      routeSupports(c, turnNeeds, {
        canConvertGif: true,
        effort: effectiveRouteEffort(c, effort),
      }),
    ),
  ];
  if (turnNeeds.pdf && turnPdfPages > 0 && capabilityRoutes.length > 0) {
    const maxPages = Math.max(
      ...capabilityRoutes.map((r) => maxPdfPagesForWindow(r.contextWindow)),
    );
    return {
      message: `No available Automatic model accepts ${turnPdfPages} PDF pages in its context window (max ${maxPages} pages). Remove or split the PDF to send.`,
      blocksSend: true,
    };
  }
  return {
    message:
      "No available Automatic model supports these attachments. Choose a compatible model or remove them to send.",
    blocksSend: true,
  };
}

export interface ThumbnailTask {
  key: string;
  chatId: string;
  attachmentId: string;
  mimeType: string;
}

/** Collects active image attachments prioritized by newest/draft first, then bottom-most transcript messages. */
export function prioritizeImageAttachments(
  chat:
    | {
        draftAttachments?: readonly AttachmentSummary[];
        queuedMessages?: readonly { attachments?: readonly AttachmentSummary[] }[];
        messages?: readonly { attachments?: readonly AttachmentSummary[] }[];
      }
    | null
    | undefined,
): AttachmentSummary[] {
  if (!chat) return [];
  const byId = new Map<string, AttachmentSummary>();
  const collect = (list?: readonly AttachmentSummary[]) => {
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const att = list[i];
      if (att.kind === "image" && att.status !== "error" && !byId.has(att.id)) {
        byId.set(att.id, att);
      }
    }
  };
  collect(chat.draftAttachments);
  const queued = chat.queuedMessages ?? [];
  for (let i = queued.length - 1; i >= 0; i--) {
    collect(queued[i].attachments);
  }
  const messages = chat.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    collect(messages[i].attachments);
  }
  return [...byId.values()];
}

/** Creates a concurrency-capped priority queue for thumbnail preview fetches. */
export function createThumbnailQueue(options: {
  maxConcurrency?: number;
  fetchThumb: (
    chatId: string,
    attachmentId: string,
  ) => Promise<{ mimeType: string; bytes?: Uint8Array }>;
  onLoaded: (task: ThumbnailTask, result: { mimeType: string; bytes: Uint8Array }) => void;
}) {
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 3);
  const inFlight = new Set<string>();
  let needed = new Set<string>();
  let pending: ThumbnailTask[] = [];
  let disposed = false;

  const pump = () => {
    if (disposed) return;
    while (inFlight.size < maxConcurrency && pending.length > 0) {
      const task = pending.shift()!;
      if (!needed.has(task.key) || inFlight.has(task.key)) {
        continue;
      }
      inFlight.add(task.key);
      void options.fetchThumb(task.chatId, task.attachmentId).then(
        (res) => {
          inFlight.delete(task.key);
          if (!disposed && needed.has(task.key) && res.bytes?.byteLength) {
            options.onLoaded(task, { mimeType: res.mimeType, bytes: res.bytes });
          }
          pump();
        },
        () => {
          inFlight.delete(task.key);
          pump();
        },
      );
    }
  };

  return {
    sync(tasks: readonly ThumbnailTask[], hasCached: (key: string) => boolean) {
      if (disposed) return;
      needed = new Set(tasks.map((t) => t.key));
      pending = tasks.filter((t) => !hasCached(t.key) && !inFlight.has(t.key));
      pump();
    },
    dispose() {
      disposed = true;
      pending = [];
      needed.clear();
      inFlight.clear();
    },
  };
}

export function cleanIpcErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}
