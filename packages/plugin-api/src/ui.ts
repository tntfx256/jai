/**
 * The UI extension surface's contract: a plugin's own frame inside JAI's window, and the messages between the frame and the core's
 * UI host, not yet built.
 */
export type UiAccess = "chat.read" | "compose";

/** One entry of the manifest's UI list. */
export type UiDeclaration =
  | { id: string; place: "panel" | "screen"; label: string; entry: string; access: UiAccess[] }
  | { id: string; place: "card"; label: string; entry: string; access: UiAccess[]; tool: string }
  | { id: string; place: "command"; label: string };

export type UiTheme = "light" | "dark";
export interface UiToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

export interface UiMethods {
  "storage.get": { args: { chatId: string | null; key: string }; result: { value: string | null } };
  "storage.write": {
    args: { chatId: string | null; entries: Record<string, string | null> };
    result: null;
  };
  "tools.results": { args: { tool: string }; result: { results: UiToolResult[] } };
  "theme.get": { args: null; result: { theme: UiTheme } };
  "chat.read": {
    args: null;
    result: { messages: { from: "you" | "agent"; text: string; at: number }[] };
  };
  compose: { args: { text: string }; result: null };
  openLink: { args: { url: string }; result: null };
}

export type UiRequest = {
  [M in keyof UiMethods]: {
    type: "request";
    requestId: string;
    method: M;
    args: UiMethods[M]["args"];
  };
}[keyof UiMethods];

export type UiFrameMessage = { type: "hello" } | { type: "resize"; height: number } | UiRequest;

export type UiCoreMessage =
  | {
      type: "init";
      place: "panel" | "screen" | "card";
      theme: UiTheme;
      language: string;
      chatId: string | null;
    }
  | { type: "update"; result: UiToolResult }
  | { type: "changed"; theme: UiTheme; chatId: string | null }
  | { type: "response"; requestId: string; ok: true; result: UiMethods[keyof UiMethods]["result"] }
  | {
      type: "response";
      requestId: string;
      ok: false;
      reason: "not-allowed" | "unknown-method" | "failed";
    }
  | { type: "dispose" };
