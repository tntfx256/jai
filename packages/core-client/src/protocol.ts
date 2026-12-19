import type {
  Chat,
  ChatEvent,
  ChatSummary,
  Route,
  RouteCooldown,
  Ref,
  AttachmentSummary,
  ToolActivityEntry,
  ToolDetail,
} from "./types.ts";

export const PROTOCOL_VERSION = { major: 1, minor: 0 } as const;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_REQUESTS = 64;
export const MAX_SENDS = 56;
export type ErrorCode =
  | "CAPABILITY_UNAVAILABLE"
  | "PROFILE_IN_USE"
  | "VERSION_UNSUPPORTED"
  | "INVALID_ARGUMENT"
  | "PERMISSION_DENIED"
  | "PAYLOAD_TOO_LARGE"
  | "OUTCOME_UNKNOWN"
  | "BUSY"
  | "RESYNC_REQUIRED"
  | "INTERNAL_ERROR";
export class CoreError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}
export type Hello = {
  version: { major: number; minor: number };
  instanceId: string;
  capabilities: string[];
};
export type Request = { jsonrpc: "2.0"; id: number; method: string; params: unknown[] };
export type Response =
  | { jsonrpc: "2.0"; id: number; result: unknown }
  | {
      jsonrpc: "2.0";
      id: number | null;
      error: { code: number; message: string; data: { code: ErrorCode } };
    };
export type CoreChangeEvent = Omit<ChatEvent, "chatId"> & {
  chatId: string | null;
  layout?: ChatLayout;
  invalidated?: boolean;
  /** Bounded state at an oversized transition; read the chat for complete details. */
  transition?: {
    draftCleared: boolean;
    chatStatus: string;
    reply: { id: string; status: string } | null;
    decisionId: string | null;
    queuedCount: number;
  };
};
export type Change = {
  instanceId: string;
  sequence: number;
  event: CoreChangeEvent;
};
export type Notification = { jsonrpc: "2.0"; method: "core.change"; params: Change };
export type Message = Response | Notification;
export interface CoreTransport {
  send(message: Request): void;
  onMessage(listener: (message: Message) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}
export type SendOptions = { attachmentIds?: string[]; now?: boolean; refs?: Ref[] };
export type SendResult = Chat & { queued?: boolean };
export type Placement = { folderId?: string; folderName?: string };
export interface ChatLayout {
  folders: { id: string; name: string; parentId: string | null; workspacePath: string | null }[];
  items: Record<string, string[]>;
}
export interface CoreMethods {
  listChatSummaries(): Promise<ChatSummary[]>;
  createChat(title?: string, placement?: Placement): Promise<Chat>;
  getChat(id: string): Promise<Chat>;
  renameChat(id: string, name: string): Promise<Chat>;
  deleteChat(id: string): Promise<void>;
  scheduleChatDelete(id: string): Promise<{ id: string; undoUntil: string }>;
  undoChatDelete(id: string): Promise<Chat>;
  moveChat(id: string, folderId: string | null, before?: string): Promise<ChatLayout>;
  markChatUsed(id: string): Promise<string>;
  saveDraft(id: string, text: string): Promise<void>;
  saveDraftRefs(id: string, refs: Ref[]): Promise<void>;
  setPreferredRoute(id: string, route: string): Promise<void>;
  setPreferredEffort(id: string, effort: string | null): Promise<void>;
  listSkills(id: string): Promise<{ name: string; description: string }[]>;
  toolActivity(id: string): Promise<ToolActivityEntry[]>;
  toolDetail(id: string, callId: string): Promise<ToolDetail | null>;
  createFolder(name: string, parentId?: string | null): Promise<ChatLayout>;
  renameFolder(id: string, name: string): Promise<ChatLayout>;
  removeFolder(id: string): Promise<ChatLayout>;
  restoreFolder(id: string): Promise<ChatLayout>;
  moveFolder(id: string, before?: string, parentId?: string | null): Promise<ChatLayout>;
  layout(): Promise<ChatLayout>;
  chatPreviews(): Promise<{ id: string; preview: string }[]>;
  send(id: string, text: string, preferred?: string, options?: SendOptions): Promise<SendResult>;
  stopReply(id: string, replyId: string): Promise<boolean>;
  sendQueuedNow(id: string, eventId: string): Promise<Chat>;
  undoSendQueuedNow(id: string, eventId: string): Promise<Chat>;
  editQueued(id: string, eventId: string, text: string): Promise<Chat>;
  holdQueued(id: string, eventId: string, held: boolean): Promise<void>;
  removeQueued(id: string, eventId: string): Promise<Chat>;
  restoreQueued(id: string, eventId: string): Promise<Chat>;
  resumeQueue(id: string): Promise<Chat>;
  answerDecision(id: string, option: number): Promise<Chat | null>;
  addTextAttachment(id: string, filename: string, text: string): Promise<AttachmentSummary>;
  removeAttachment(id: string, attachmentId: string): Promise<Chat>;
  routes(): Promise<Route[]>;
  routeCooldowns(): Promise<RouteCooldown[]>;
  providerStatus(): Promise<{ id: string; status: string; detail?: string }[]>;
  saveProviderKey(provider: string, key: string): Promise<void>;
  removeProviderKey(provider: string): Promise<void>;
  getSettings(): Promise<Record<string, unknown>>;
}
export const CORE_METHODS = [
  "listChatSummaries",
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
  "listSkills",
  "toolActivity",
  "toolDetail",
  "createFolder",
  "renameFolder",
  "removeFolder",
  "restoreFolder",
  "moveFolder",
  "layout",
  "chatPreviews",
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
  "addTextAttachment",
  "removeAttachment",
  "routes",
  "routeCooldowns",
  "providerStatus",
  "saveProviderKey",
  "removeProviderKey",
  "getSettings",
] as const satisfies readonly (keyof CoreMethods)[];
export type CoreMethod = (typeof CORE_METHODS)[number];
export type ChatPageCursor = {
  revision: string;
  index: number;
  offset: number;
  headerOffset: number;
  metadataOffset: number;
};
export type ChatPage = {
  headerFragment?: string;
  metadataFragment?: string;
  revision: string;
  entries: {
    messageId: string;
    offset: number;
    text: string;
    done: boolean;
  }[];
  next: ChatPageCursor | null;
};
export type PagedChat = { paged: true; chatId: string; queued?: boolean };
