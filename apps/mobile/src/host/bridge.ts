// What the phone's screens ask of the host: the same names `window.jai` has on the Mac for the calls both have (the drift guard,
// test/bridge.test.mjs, reads apps/desktop/src/preload.cts), typed with portable DTOs, and every call answers with a promise. Not here: the
// browser, terminal, screen, dictation, permissions, files and paths, schedules, the agents inspector and notifications (the Mac's), `planner.open`
// (it makes the Planner's own chat) and `planner.write` (the user's own writes: a later step).
import type { ChatLayout, CoreMethods } from "@tntfx/jai-core-client/protocol";
import type { AttachmentSummary } from "@tntfx/jai-core-client";

import type {
  CardData,
  EditableEvent,
  WriteChoices,
  PhoneAccountsOverview,
  PhoneAccountSignIn,
  PhoneToolFamily,
} from "./phone-dto.ts";

export interface PhoneBridge {
  // Chats and folders.
  listChatSummaries: CoreMethods["listChatSummaries"];
  layout: CoreMethods["layout"];
  /** The last words of each chat, for the list (the phone's own: the Mac's sidebar shows none). */
  chatPreviews: CoreMethods["chatPreviews"];
  createChat: CoreMethods["createChat"];
  getChat: CoreMethods["getChat"];
  renameChat: CoreMethods["renameChat"];
  deleteChat: CoreMethods["deleteChat"];
  scheduleChatDelete: CoreMethods["scheduleChatDelete"];
  undoChatDelete: CoreMethods["undoChatDelete"];
  moveChat: CoreMethods["moveChat"];
  markChatUsed: CoreMethods["markChatUsed"];
  saveDraft: CoreMethods["saveDraft"];
  saveDraftRefs: CoreMethods["saveDraftRefs"];
  setPreferredRoute: CoreMethods["setPreferredRoute"];
  setPreferredEffort: CoreMethods["setPreferredEffort"];
  toolActivity: CoreMethods["toolActivity"];
  toolDetail: CoreMethods["toolDetail"];
  createFolder(name: string, parentId?: string | null, folder?: string | null): Promise<ChatLayout>;
  renameFolder: CoreMethods["renameFolder"];
  removeFolder: CoreMethods["removeFolder"];
  restoreFolder: CoreMethods["restoreFolder"];
  moveFolder: CoreMethods["moveFolder"];
  // Turns.
  send: CoreMethods["send"];
  /** The user's Stop: the reply that is streaming (`stopTurn` is the Browser strip's, and the phone has no browser). */
  stopReply: CoreMethods["stopReply"];
  sendQueuedNow: CoreMethods["sendQueuedNow"];
  undoSendQueuedNow: CoreMethods["undoSendQueuedNow"];
  editQueued: CoreMethods["editQueued"];
  holdQueued: CoreMethods["holdQueued"];
  removeQueued: CoreMethods["removeQueued"];
  restoreQueued: CoreMethods["restoreQueued"];
  resumeQueue: CoreMethods["resumeQueue"];
  answerDecision: CoreMethods["answerDecision"];
  // Attachments (pictures and text; no file picker, no PDFs).
  addAttachmentBytes(
    chatId: string,
    payload: { filename: string; bytes: Uint8Array | ArrayBuffer; mimeTypeHint?: string },
  ): Promise<AttachmentSummary>;
  removeAttachment: CoreMethods["removeAttachment"];
  previewAttachment(
    chatId: string,
    attachmentId: string,
    mode: "thumb" | "full",
  ): Promise<{ summary: AttachmentSummary; mimeType: string; bytes?: Uint8Array; text?: string }>;
  // Routes and settings.
  routes: CoreMethods["routes"];
  routeCooldowns: CoreMethods["routeCooldowns"];
  getSettings: CoreMethods["getSettings"];
  setSetting(key: string, value: unknown): Promise<Record<string, unknown>>;
  // Providers.
  providerStatus: CoreMethods["providerStatus"];
  chatgptAccounts(): Promise<{ id: string; name: string; connected: boolean; inUse: boolean }[]>;
  useChatGPTAccount(profileId: string, chatId?: string, replyId?: string): Promise<void>;
  signInProvider(provider: string, profileId?: string): Promise<void>;
  /** Ends the sign-in that waits for its redirect (the Cancel under "Finish in the browser"), whichever provider it is for; one whose token exchange has begun finishes. */
  cancelSignIn(provider: string): Promise<void>;
  signOutProviderAccount(provider: string, profileId: string): Promise<void>;
  saveProviderKey(provider: string, key: string): Promise<void>;
  removeProviderKey(provider: string): Promise<void>;
  /**
   * Erase all data on this phone: the keychain's secrets and the database. Refused, with a sentence, while a reply runs. The host is
   * closed afterwards: the page starts the app again.
   */
  eraseAll(): Promise<void>;
  // Tool plugins (Settings > Plugins: `web_search` has its Tavily key here).
  toolPlugins(): Promise<PhoneToolFamily[]>;
  chooseToolPlugin(family: string, key: string): Promise<void>;
  saveToolSecret(id: string, value: string): Promise<void>;
  removeToolSecret(id: string): Promise<void>;
  // The Planner's reads and the Undo on a change card.
  planner: {
    card(tool: unknown, args: unknown, freshTodos?: unknown): Promise<CardData>;
    item(
      key: unknown,
    ): Promise<
      | { ok: boolean; event: EditableEvent; message?: undefined }
      | { ok: boolean; event?: undefined; message: string }
    >;
    choices(): Promise<WriteChoices>;
    undo(chatId: string, callId: string): Promise<void>;
  };
  accounts: {
    list(): Promise<PhoneAccountsOverview>;
    connect(provider: "google" | "microsoft"): Promise<PhoneAccountSignIn>;
    disconnect(id: unknown): Promise<void>;
    setDefault(id: unknown): Promise<void>;
    setDefaultProvider(provider: unknown): Promise<void>;
  };
}

/** A change the screens draw from (`window.jai.onChange`, `planner.onChange` and `accounts.onChange` of the Mac, as one stream). */
export type PhoneChange =
  | { kind: "chat"; event: { chatId: string; type: string; [key: string]: unknown } }
  | { kind: "planner" }
  | { kind: "accounts"; provider: string };

/** The reviewed Worker surface. Adding a host property does not grant the page access. */
export const PHONE_BRIDGE_METHODS = [
  "listChatSummaries",
  "layout",
  "chatPreviews",
  "createChat",
  "getChat",
  "renameChat",
  "deleteChat",
  "scheduleChatDelete",
  "undoChatDelete",
  "moveChat",
  "markChatUsed",
  "saveDraft",
  "saveDraftRefs",
  "setPreferredRoute",
  "setPreferredEffort",
  "toolActivity",
  "toolDetail",
  "createFolder",
  "renameFolder",
  "removeFolder",
  "restoreFolder",
  "moveFolder",
  "send",
  "stopReply",
  "sendQueuedNow",
  "undoSendQueuedNow",
  "editQueued",
  "holdQueued",
  "removeQueued",
  "restoreQueued",
  "resumeQueue",
  "answerDecision",
  "addAttachmentBytes",
  "removeAttachment",
  "previewAttachment",
  "routes",
  "routeCooldowns",
  "getSettings",
  "setSetting",
  "providerStatus",
  "chatgptAccounts",
  "useChatGPTAccount",
  "signInProvider",
  "cancelSignIn",
  "signOutProviderAccount",
  "saveProviderKey",
  "removeProviderKey",
  "eraseAll",
  "toolPlugins",
  "chooseToolPlugin",
  "saveToolSecret",
  "removeToolSecret",
  "planner.card",
  "planner.item",
  "planner.choices",
  "planner.undo",
  "accounts.list",
  "accounts.connect",
  "accounts.disconnect",
  "accounts.setDefault",
  "accounts.setDefaultProvider",
] as const;

/** The names a screen may call, as dotted paths (`planner.card`): what the page relays to the host, and nothing else. */
export function bridgeMethodNames(bridge: object, prefix = ""): string[] {
  return Object.entries(bridge).flatMap(([name, value]) =>
    typeof value === "function"
      ? [`${prefix}${name}`]
      : value && typeof value === "object"
        ? bridgeMethodNames(value, `${prefix}${name}.`)
        : [],
  );
}
