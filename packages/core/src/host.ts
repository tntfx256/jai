import { ChatEngine, type ChatEngineOptions } from "@jai/engine";
import { assertValidId, validateSendArgs } from "@jai/engine/ipc-args";
import {
  createDeltaCoalescer,
  flushAround,
  type ChangeEvent,
} from "@jai/chat-state/delta-coalescer";
import { engineDefaults } from "./engine-defaults.ts";
import type { OfficialChatSnapshot } from "@jai/chat-state/ordered-session";
import type { Chat } from "@tntfx/jai-core-client/types";

/** Domain defaults shared by the desktop, phone and independent host. Device-specific dependencies remain in the launcher. */
export function createEngine(options: ChatEngineOptions): ChatEngine {
  const defaults = engineDefaults(options.transport);
  return new ChatEngine({
    autoContinue: true,
    restrictBackgroundPlanUsage: true,
    rememberApprovals: true,
    resumeAfterLimit: true,
    retryAfterFailure: true,
    toolTrace: "kept",
    ...defaults,
    ...options,
    routerChoice:
      options.routerChoice ?? (options.routers === undefined ? defaults.routerChoice : undefined),
    memory: options.memory ?? (options.memorySlots === undefined ? defaults.memory : undefined),
    skills: options.skills ?? (options.skillSlots === undefined ? defaults.skills : undefined),
    logger: options.logger ?? (options.loggerSlots === undefined ? defaults.logger : undefined),
    instructions:
      options.instructions ??
      (options.instructionSlots === undefined ? defaults.instructions : undefined),
  });
}

/** Bind a host to the engine's existing change stream and preserve flush-before-read ordering. */
export function bindCore(
  engine: ChatEngine,
  send: (event: ChangeEvent) => void,
  windowMs?: number,
) {
  const changes = createDeltaCoalescer({ send, ...(windowMs === undefined ? {} : { windowMs }) });
  engine.on("change", (event) => changes.push(event));
  engine.on("turn", (event) => changes.push({ ...event, type: "turn" }));
  engine.on("announcement", (event) => changes.push({ ...event, type: "announcement" }));
  const chatHandler = <A extends unknown[], R>(fn: (...args: A) => R | Promise<R>) =>
    flushAround(changes, fn);
  const id = (value: unknown) => assertValidId(value, "chatId");
  const queued = (chatId: unknown, eventId: unknown) =>
    [id(chatId), assertValidId(eventId, "eventId")] as const;
  const chat = {
    listChatSummaries: async () => engine.listChatSummaries(),
    layout: async () => engine.getLayout(),
    chatPreviews: async () => engine.chatPreviews(),
    createChat: chatHandler(
      (title?: string, placement?: { folderId?: string; folderName?: string }) =>
        engine.createChat(title, placement),
    ),
    getChat: chatHandler((chatId: string) => engine.getChat(id(chatId))),
    renameChat: chatHandler((chatId: string, name: string) => engine.renameChat(id(chatId), name)),
    deleteChat: async (chatId: string) => engine.deleteChat(id(chatId)),
    scheduleChatDelete: async (chatId: string) => engine.scheduleChatDelete(id(chatId)),
    undoChatDelete: chatHandler((chatId: string) => engine.undoChatDelete(id(chatId))),
    moveChat: async (chatId: string, folderId: string | null, before?: string) =>
      engine.moveChat(id(chatId), folderId, before),
    markChatUsed: async (chatId: string) => engine.markChatUsed(id(chatId)),
    saveDraft: async (chatId: string, text: string) => {
      if (typeof text !== "string") throw new Error("Invalid draft.");
      return engine.saveDraft(id(chatId), text);
    },
    saveDraftRefs: async (chatId: string, refs: unknown) => engine.setDraftRefs(id(chatId), refs),
    setPreferredRoute: async (chatId: string, route: string) =>
      engine.setPreferredRoute(id(chatId), route),
    setPreferredEffort: async (chatId: string, effort: string | null) =>
      engine.setPreferredEffort(id(chatId), effort),
    toolActivity: async (chatId: string) => engine.toolActivity(id(chatId)),
    toolDetail: async (chatId: string, callId: string) =>
      engine.toolDetail(id(chatId), assertValidId(callId, "callId")),
    createFolder: async (name: string, parentId?: string | null, folder?: string | null) =>
      engine.createFolder(name, parentId ?? null, folder ?? null),
    renameFolder: async (folderId: string, name: string) => engine.renameFolder(folderId, name),
    removeFolder: async (folderId: string) => engine.removeFolder(folderId),
    restoreFolder: async (folderId: string) => engine.restoreFolder(folderId),
    moveFolder: async (folderId: string, before?: string, parentId?: string | null) =>
      engine.moveFolder(folderId, before, parentId),
    send: chatHandler((chatId: string, text: string, preferred?: string, options?: unknown) => {
      const valid = validateSendArgs(chatId, text, preferred, options);
      return engine.send(valid.id, valid.text, valid.preferred, valid.options);
    }),
    stopReply: async (chatId: string, replyId: string) =>
      engine.stopReply(id(chatId), assertValidId(replyId, "replyId")),
    sendQueuedNow: chatHandler((chatId: string, eventId: string) =>
      engine.sendNow(...queued(chatId, eventId)),
    ),
    undoSendQueuedNow: chatHandler((chatId: string, eventId: string) =>
      engine.undoSendNow(...queued(chatId, eventId)),
    ),
    editQueued: chatHandler((chatId: string, eventId: string, text: string) => {
      if (typeof text !== "string") throw new Error("Invalid message text.");
      return engine.editQueued(...queued(chatId, eventId), text);
    }),
    holdQueued: async (chatId: string, eventId: string, held: boolean) =>
      engine.holdQueued(...queued(chatId, eventId), held === true),
    removeQueued: chatHandler((chatId: string, eventId: string) =>
      engine.removeQueued(...queued(chatId, eventId)),
    ),
    restoreQueued: chatHandler((chatId: string, eventId: string) =>
      engine.restoreQueued(...queued(chatId, eventId)),
    ),
    resumeQueue: chatHandler((chatId: string) => engine.resumeQueue(id(chatId))),
    answerDecision: chatHandler((decisionId: string, option: number) => {
      if (typeof decisionId !== "string" || !Number.isInteger(option))
        throw new Error("Invalid answer");
      return engine.answerDecision(decisionId, option);
    }),
    removeAttachment: chatHandler((chatId: string, attachmentId: string) =>
      engine.removeDraftAttachment(id(chatId), assertValidId(attachmentId, "attachmentId")),
    ),
    getSettings: async () => engine.getSettings(),
    setSetting: async (key: string, value: unknown) => {
      if (typeof key !== "string" || key === "accountDefaults") throw new Error("Unknown setting");
      return engine.setSetting(key, value);
    },
  };
  /** A snapshot and its cursor are captured during the same synchronous dispatch turn. */
  const snapshot = (requested: unknown): OfficialChatSnapshot => {
    if (!Array.isArray(requested) || requested.length > 128)
      throw new Error("Invalid snapshot chat list.");
    const ids = new Set(requested.map(id));
    changes.flush();
    const summaries = engine.listChatSummaries();
    for (const summary of summaries)
      if (summary.status !== "idle" || summary.decision) ids.add(summary.id);
    const pendingDeleteIds = [...engine.pendingDeletes.keys()];
    const pending = new Set(pendingDeleteIds);
    const chats: Chat[] = [];
    for (const chatId of ids) {
      if (pending.has(chatId)) continue;
      try {
        chats.push(engine.getChat(chatId) as Chat);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "Chat not found") throw error;
      }
    }
    return {
      summaries,
      chats,
      layout: engine.getLayout(),
      previews: engine.chatPreviews(),
      pendingDeleteIds,
    };
  };
  return { chat, chatHandler, changes, snapshot };
}

/** Shared account preference adapter. Only account operations may change the default account. */
export function accountSettings(engine: () => ChatEngine) {
  return {
    defaults: () => engine().getSettings().accountDefaults,
    setDefaults: (next: ReturnType<ChatEngine["getSettings"]>["accountDefaults"]) =>
      void engine().setSetting("accountDefaults", next),
    planner: () => engine().getSettings().planner,
    setPlanner: (next: ReturnType<ChatEngine["getSettings"]>["planner"]) =>
      void engine().setSetting("planner", next),
  };
}
