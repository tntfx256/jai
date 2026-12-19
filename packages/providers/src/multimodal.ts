import type { ChatMessage, ImagePart, MessagePart, Route } from "@jai/plugin-api/contracts";
import {
  convertGifToPng as defaultConvertGifToPng,
  estimateMediaTokens,
  parseImageDimensions,
  requiredMediaCapabilities,
  resolveRouteCapabilities,
  routeSupports,
} from "@jai/plugin-api/media";

export const DEFAULT_MAX_REQUEST_BYTES = 32 * 1024 * 1024;
export const ALL_IMAGE_FORMATS: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];
export const GEMINI_IMAGE_FORMATS: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

export type GifToPngConverter = (bytes: Uint8Array) => Promise<Buffer> | Buffer;

export interface MultimodalOptions {
  /** Override max serialized JSON wire payload bytes (default 32 MiB). */
  maxRequestBytes?: number;
  /** Injectable GIF -> PNG converter for routes omitting image/gif (defaults to macOS sips converter). */
  convertGifToPng?: GifToPngConverter;
}

export interface PreparedMediaState {
  messages: ChatMessage[];
  hasBinaryMedia: boolean;
  mediaTokenChars: number;
}

export function resolveMaxRequestBytes(maxRequestBytes?: number): number {
  return typeof maxRequestBytes === "number" &&
    Number.isFinite(maxRequestBytes) &&
    maxRequestBytes >= 0
    ? maxRequestBytes
    : DEFAULT_MAX_REQUEST_BYTES;
}

/** Validates optional `parts` arrays on messages (only user messages may carry parts). */
export function hasInvalidMessageParts(messages: readonly ChatMessage[]): boolean {
  for (const m of messages) {
    if (m.parts === undefined) continue;
    if (m.role !== "user" || !Array.isArray(m.parts)) return true;
    for (const part of m.parts) {
      if (!part || typeof part !== "object") return true;
      if (part.type === "image") {
        if (typeof part.mimeType !== "string" || !part.mimeType || typeof part.data !== "string")
          return true;
      } else if (part.type === "pdf") {
        if (typeof part.data !== "string" || typeof part.filename !== "string") return true;
      } else if (part.type === "text_file") {
        if (typeof part.filename !== "string" || typeof part.text !== "string") return true;
      } else {
        return true;
      }
    }
  }
  return false;
}

function unsupportedMediaError(
  route: Pick<Route, "model" | "supportsImages" | "supportsPdf"> | null | undefined,
  needs: ReturnType<typeof requiredMediaCapabilities>,
): Error {
  const name = route?.model || "selected model";
  if (needs.pdf && route?.supportsPdf !== true) {
    return new Error(`Selected model "${name}" does not support PDF attachments.`);
  }
  if (needs.images && route?.supportsImages !== true) {
    return new Error(`Selected model "${name}" does not support image attachments.`);
  }
  return new Error(`Selected model "${name}" does not support the attached media format.`);
}

/** Fast pre-check when the caller-supplied route explicitly declares `false` for required media, avoiding network catalog fetches. */
export function assertExplicitRouteMediaSupport(
  route:
    | Pick<
        Route,
        | "model"
        | "effort"
        | "defaultEffort"
        | "supportsImages"
        | "supportedImageFormats"
        | "supportsPdf"
        | "effortCapabilities"
      >
    | null
    | undefined,
  messages: readonly ChatMessage[],
): void {
  if (!route) return;
  const needs = requiredMediaCapabilities(messages);
  if (!needs.images && !needs.pdf) return;
  const effectiveEffort = route.effort ?? route.defaultEffort;
  const cap = resolveRouteCapabilities(route, effectiveEffort);
  if (needs.pdf && cap.supportsPdf === false) throw unsupportedMediaError(route, needs);
  if (needs.images && cap.supportsImages === false) throw unsupportedMediaError(route, needs);
  if (
    needs.images &&
    Array.isArray(cap.supportedImageFormats) &&
    !routeSupports(
      route,
      { ...needs, pdf: false },
      { canConvertGif: true, effort: effectiveEffort },
    )
  ) {
    throw unsupportedMediaError(route, needs);
  }
}

/**
 * Validates route media support, converts `image/gif` -> `image/png` when `supportedImageFormats` omits `'image/gif'`,
 * and computes semantic token-derived character cost for binary media parts.
 */
export async function prepareMultimodalMessages(
  route: Pick<
    Route,
    | "provider"
    | "model"
    | "wireModel"
    | "effort"
    | "supportsImages"
    | "supportedImageFormats"
    | "supportsPdf"
    | "effortCapabilities"
  >,
  messages: readonly ChatMessage[],
  options: { convertGifToPng?: GifToPngConverter } = {},
): Promise<PreparedMediaState> {
  const needs = requiredMediaCapabilities(messages);
  if ((needs.images || needs.pdf) && !routeSupports(route, needs, { canConvertGif: true })) {
    throw unsupportedMediaError(route, needs);
  }

  const cap = resolveRouteCapabilities(route);
  const shouldConvertGif =
    needs.images &&
    Array.isArray(cap.supportedImageFormats) &&
    !cap.supportedImageFormats.some((f) => f.toLowerCase() === "image/gif");
  const gifConverter = options.convertGifToPng ?? defaultConvertGifToPng;

  let hasBinaryMedia = false;
  let mediaTokenChars = 0;
  const preparedMessages: ChatMessage[] = [];

  for (const m of messages) {
    if (!m.parts?.length) {
      preparedMessages.push(m);
      continue;
    }
    let changed = false;
    const nextParts: MessagePart[] = [];
    for (const part of m.parts) {
      if (part.type === "image") {
        hasBinaryMedia = true;
        let resolvedPart: Extract<MessagePart, { type: "image" }> = part;
        if (shouldConvertGif && part.mimeType.toLowerCase() === "image/gif") {
          const pngBytes = await gifConverter(Buffer.from(part.data, "base64"));
          const pngBuf = Buffer.from(pngBytes);
          const dims = parseImageDimensions(pngBuf, "image/png");
          resolvedPart = {
            ...part,
            mimeType: "image/png",
            byteSize: pngBuf.byteLength,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
            data: pngBuf.toString("base64"),
          };
          changed = true;
        }
        mediaTokenChars += estimateMediaTokens(resolvedPart, route) * 4;
        nextParts.push(resolvedPart);
      } else if (part.type === "pdf") {
        hasBinaryMedia = true;
        mediaTokenChars += estimateMediaTokens(part, route) * 4;
        nextParts.push(part);
      } else {
        nextParts.push(part);
      }
    }
    preparedMessages.push(changed ? { ...m, parts: nextParts } : m);
  }

  return { messages: preparedMessages, hasBinaryMedia, mediaTokenChars };
}

/** Exact JSON character-length difference when replacing a serialized string value with a fixed placeholder. */
export function wirePlaceholderDelta(wireValue: string, placeholder: string): number {
  return JSON.stringify(wireValue).length - JSON.stringify(placeholder).length;
}

/**
 * The running media totals of one session: what its first request carried, and the pictures of tool results as they come and as masking
 * takes them out. `wireDelta` and `tokenChars` are what `measureWirePayload` takes; `media` is what the session tells the tool loop.
 */
export function createMediaMeter(
  route: Parameters<typeof estimateMediaTokens>[1],
  first: { wireDelta: number; tokenChars: number },
) {
  let { wireDelta, tokenChars } = first;
  let units = 0;
  const tokens = (image: ImagePart) => estimateMediaTokens(image, route);
  const count = (image: ImagePart, wireValue: string, sign: 1 | -1) => {
    const delta = wirePlaceholderDelta(wireValue, "[image]") * sign;
    const cost = tokens(image) * 4 * sign;
    wireDelta += delta;
    tokenChars += cost;
    units += cost;
    return { delta, cost };
  };
  return {
    media: {
      tokens,
      get bytes() {
        return wireDelta;
      },
      get units() {
        return units;
      },
    },
    get wireDelta() {
      return wireDelta;
    },
    get tokenChars() {
      return tokenChars;
    },
    /** `wireValue` is the string the request holds for the picture: its base64, or its data URL. */
    add: (image: ImagePart, wireValue: string) => count(image, wireValue, 1),
    remove: (image: ImagePart, wireValue: string) => count(image, wireValue, -1),
  };
}

/** A picture as a data URL, the way the OpenAI formats carry it. */
export const imageDataUrl = (image: ImagePart): string =>
  `data:${image.mimeType};base64,${image.data}`;

/** Enforces UTF-8 wire-byte limit before POST and returns `(semanticChars, wireBytes)` for `onRequest`. */
export function measureWirePayload(
  payload: string,
  maxRequestBytes: number = DEFAULT_MAX_REQUEST_BYTES,
  hasBinaryMedia = false,
  wireDelta = 0,
  mediaTokenChars = 0,
): { semanticChars: number; wireBytes: number } {
  const wireBytes = Buffer.byteLength(payload, "utf8");
  if (wireBytes > maxRequestBytes) {
    throw new Error(
      `Request payload (${wireBytes} bytes) exceeds the ${maxRequestBytes}-byte wire limit. Reduce attachment size or conversation length.`,
    );
  }
  const semanticChars = hasBinaryMedia
    ? payload.length - wireDelta + mediaTokenChars
    : payload.length;
  return { semanticChars, wireBytes };
}
