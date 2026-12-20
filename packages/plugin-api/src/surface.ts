/**
 * What the two surfaces (channels and UI extensions) and out-of-process plugins share: storage,
 * host-redacted unified logging (ADR 0003 D46), and surface activations.
 */
import type { Channel } from "./channel.ts";
import { redact } from "./logger.ts";
import type { PluginLifecycleEvent } from "./logger.ts";

export interface PluginStorage {
  /** `chatId` null is the plugin's own data. Data under a chat id is deleted with the chat. */
  get(chatId: string | null, key: string): Promise<string | null>;
  /** All entries or none. A null value deletes the key. */
  write(chatId: string | null, entries: Record<string, string | null>): Promise<void>;
}

export type PluginLogFields = Record<string, unknown>;

export type PluginLog = (event: string, fields?: PluginLogFields) => void;

export type PluginLifecycleSink = (event: PluginLifecycleEvent) => void | Promise<void>;

/**
 * Wraps a host log sink into a per-plugin `services.log` function that always redacts secrets and
 * base64 media in the host before forwarding (ADR 0003 D46). Never throws.
 */
export function createPluginLog(
  pluginId: string,
  sink: PluginLifecycleSink,
  now: () => Date = () => new Date(),
): PluginLog {
  return (event, fields) => {
    try {
      const safeEvent = String(redact(String(event ?? "")))
        // eslint-disable-next-line no-control-regex -- Strip control characters from untrusted log labels.
        .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
        .trim()
        .slice(0, 200);
      const safeFields =
        fields && typeof fields === "object" && !Array.isArray(fields)
          ? (redact(fields) as Record<string, unknown>)
          : undefined;
      void Promise.resolve(
        sink({
          t: now().toISOString(),
          pluginId,
          event: safeEvent,
          ...(safeFields ? { fields: safeFields } : {}),
        }),
      ).catch(() => {
        // Logging must never crash or fail a plugin call.
      });
    } catch {
      // Logging must never crash or fail a plugin call.
    }
  };
}

/** The surface fields of what `activate(services)` returns. */
export interface SurfaceActivation {
  channels?: Channel[];
  /** Keyed by the id of a `command` entry in the manifest. A `notice` is shown to you. */
  commands?: Record<string, (from: { chatId: string | null }) => Promise<{ notice?: string }>>;
}
