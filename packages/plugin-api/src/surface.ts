/**
 * What the two surfaces (channels and UI extensions) share: where a plugin attaches one, its storage and its log. Nothing calls
 * these yet (docs/harness-architecture.md, "Surfaces").
 */
import type { Channel } from "./channel.ts";

export interface PluginStorage {
  /** `chatId` null is the plugin's own data. Data under a chat id is deleted with the chat. */
  get(chatId: string | null, key: string): Promise<string | null>;
  /** All entries or none. A null value deletes the key. */
  write(chatId: string | null, entries: Record<string, string | null>): Promise<void>;
}

export type PluginLog = (event: string, fields?: Record<string, string | number | boolean>) => void;

/** The surface fields of what `activate(services)` returns. */
export interface SurfaceActivation {
  channels?: Channel[];
  /** Keyed by the id of a `command` entry in the manifest. A `notice` is shown to you. */
  commands?: Record<string, (from: { chatId: string | null }) => Promise<{ notice?: string }>>;
}
