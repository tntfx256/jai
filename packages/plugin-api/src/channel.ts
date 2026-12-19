/**
 * The channel surface's contract: a way to reach the agent from outside the app. The core's channel hub, not yet built, decides who
 * may message, which chat a message goes to and what may be sent.
 */
import type { PluginLog, PluginStorage } from "./surface.ts";

/** One entry of the manifest's channel list, read before the code runs. */
export interface ChannelDeclaration {
  id: string;
  label: string;
  /** One sentence: how the service proves who sent a message. */
  proof: string;
}

/** What `activate` returns for a declared channel, under the same id. */
export interface Channel {
  id: string;
  start(context: ChannelContext): Promise<ChannelStarted>;
  /** Only the hub calls this. */
  send(message: ChannelOutgoing): Promise<ChannelSent>;
  status(): Promise<ChannelStatus>;
  stop(): Promise<void>;
}

export interface ChannelContext {
  deliver(message: ChannelIncoming): Promise<ChannelDelivery>;
  storage: PluginStorage;
  /** What you typed into the channel's settings row. */
  settings: Record<string, string>;
  secrets: Record<string, string>;
  log: PluginLog;
  /** Aborted when the channel is switched off or JAI quits. */
  signal: AbortSignal;
}

export interface ChannelIncoming {
  /** The service's id. The hub accepts a repeat and ignores it. */
  messageId: string;
  sender: { id: string; name: string };
  /** The service's proof held for this message. */
  verified: boolean;
  thread: { id: string; private: boolean };
  text: string;
  sentAt: number;
}

export type ChannelDelivery =
  | { accepted: true }
  | {
      accepted: false;
      reason:
        | "not-paired"
        | "unverified"
        | "not-private"
        | "rate-limited"
        | "too-long"
        | "switched-off";
    };

export interface ChannelOutgoing {
  threadId: string;
  text: string;
  /** The same key is the same message: a retry must not send it twice. */
  key: string;
}

export type ChannelStarted = { ok: true } | { ok: false; reason: string; signInAgain: boolean };
export type ChannelSent =
  | { ok: true; messageId: string }
  | { ok: false; reason: string; retry: boolean };
export type ChannelStatus =
  | { state: "connected" }
  | { state: "sign-in-again" }
  | { state: "error"; reason: string };
