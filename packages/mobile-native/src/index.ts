// The phone's native half, as the page sees it. A Worker cannot reach Capacitor, so the page relays these calls for the Worker
// (apps/mobile/src/app/relay.ts). Nothing in the native code logs a URL, a header or a value.
import { registerPlugin } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";

export interface FetchStart {
  id: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** True: a redirect is not followed (the response is the 3xx). */
  strict?: boolean;
}

/** What `http` events carry for one fetch: the response head, then body chunks (base64), then the end or an error. */
export type HttpEvent =
  | { id: string; kind: "response"; status: number; headers: Record<string, string> }
  | { id: string; kind: "chunk"; data: string }
  | { id: string; kind: "end" }
  | { id: string; kind: "error"; message: string };

export interface LoopbackEvent {
  server: string;
  request: string;
  method: string;
  url: string;
}

export interface JaiNativePlugin {
  fetchStart(options: FetchStart): Promise<void>;
  fetchCancel(options: { id: string }): Promise<void>;
  /** A server on 127.0.0.1 that hands each request to `loopback` listeners. */
  listen(): Promise<{ server: string; port: number }>;
  respond(options: {
    request: string;
    status?: number;
    type?: string;
    body?: string;
  }): Promise<void>;
  stopListening(options: { server: string }): Promise<void>;
  /** The system's in-app browser (a Safari view, a Custom Tab) on an http or https address. */
  openBrowser(options: { url: string }): Promise<void>;
  closeBrowser(): Promise<void>;
  secretSet(options: { name: string; value: string }): Promise<void>;
  secretGet(options: { name: string }): Promise<{ value?: string }>;
  secretDelete(options: { name: string }): Promise<void>;
  /** Launch arguments: `-selftest 1` (iPhone), `--es selftest 1` (Android). */
  flags(): Promise<{ selftest: string }>;
  /** A line in the device log, tagged JaiSelfTest. For the self-test only. */
  log(options: { text: string }): Promise<void>;
  addListener(name: "http", handler: (event: HttpEvent) => void): Promise<PluginListenerHandle>;
  addListener(
    name: "loopback",
    handler: (event: LoopbackEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(name: "browserClosed", handler: () => void): Promise<PluginListenerHandle>;
}

export const JaiNative = registerPlugin<JaiNativePlugin>("JaiNative");
export const nativeEvents = ["http", "loopback", "browserClosed"] as const;
