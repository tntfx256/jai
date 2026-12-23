import type { AttachmentSummary, ChatSummary } from "@jai/plugin-api/contracts";
import { createDeltaSync, keepLongerText, mergeChatSnapshot } from "./delta-sync.ts";
import type { OfficialChatSnapshot } from "./ordered-session.ts";

/**
 * Where the window keeps its chats. The shell (sidebar, title, inspector, Spotlight) reads `ChatSummary` rows, which the engine lists
 * for every chat at once and which have no transcript. A chat's full copy, with its messages, is read when the chat is shown and kept in an LRU of `MAX_LOADED_CHATS`, so that a reply that streams in the background changes one
 * entry that nothing but that chat's own subscribers read.
 *
 * Every read is a cached reference: a snapshot changes identity only when what it holds changed, which is what
 * useSyncExternalStore needs, and what keeps a delta from notifying anyone who does not read that chat.
 */
export const MAX_LOADED_CHATS = 24;

export type {
  Chat,
  ChatEvent,
  ChatStoreApi,
  DecisionAnswer,
  Message,
  Metrics,
} from "@tntfx/jai-core-client/types";
import type { Chat, ChatEvent, ChatStoreApi } from "@tntfx/jai-core-client/types";

/** What `applyEvent` did, for the caller's own part of it (the interface acts on a deletion; a reply's end refreshes the routes). */
export type EventResult = {
  /** `ignored`: nothing for the store (not a chat's event, or a chat deleted with Undo still possible). */
  handled: "ignored" | "deleted" | "delta" | "chat" | "metadata";
  /** For `chat`: whether the store had the chat before the event. */
  known: boolean;
};

/** The keys of a `ChatSummary`, each with what a chat that does not say has. A list of keys, not a delete list: a summary never takes a transcript field. */
const SUMMARY_KEYS = [
  "id",
  "title",
  "draft",
  "status",
  "role",
  "parentChatId",
  "workState",
  "preferredRoute",
  "preferredEffort",
  "folderId",
  "workspacePath",
  "position",
  "createdAt",
  "updatedAt",
  "lastUsedAt",
  "outcome",
  "resultSummary",
  "decision",
  "inbox",
  "scheduleId",
  "planner",
] as const satisfies readonly (keyof ChatSummary)[];

const EMPTY_INBOX: ChatSummary["inbox"] = { items: [], remaining: 0, waiting: null };

/**
 * A chat's summary: the summary keys of `chat`, and for a key it does not carry (`getChat()` has no `position`) the one the summary
 * had. A new chat that says nothing gets a plain default.
 */
export function summaryFrom(chat: Chat, previous?: ChatSummary): ChatSummary {
  const from = chat as Partial<Record<(typeof SUMMARY_KEYS)[number], unknown>>;
  const pick = <K extends (typeof SUMMARY_KEYS)[number]>(key: K, fallback: ChatSummary[K]) =>
    (from[key] !== undefined ? from[key] : (previous?.[key] ?? fallback)) as ChatSummary[K];
  return {
    id: chat.id,
    title: pick("title", ""),
    draft: pick("draft", ""),
    status: pick("status", "idle"),
    role: pick("role", "chat"),
    parentChatId: pick("parentChatId", null),
    workState: pick("workState", null),
    preferredRoute: pick("preferredRoute", "automatic"),
    preferredEffort: pick("preferredEffort", null),
    folderId: pick("folderId", null),
    workspacePath: pick("workspacePath", null),
    position: pick("position", 0),
    createdAt: pick("createdAt", ""),
    updatedAt: pick("updatedAt", ""),
    lastUsedAt: pick("lastUsedAt", ""),
    outcome: pick("outcome", null),
    resultSummary: pick("resultSummary", null),
    decision: pick("decision", null),
    inbox: pick("inbox", EMPTY_INBOX),
    // Only a run's chat has one: a plain chat's summary keeps the shape the list gave it.
    ...(pick("scheduleId", null) ? { scheduleId: pick("scheduleId", null) } : {}),
    // Only the Planner's chat has this one.
    ...(pick("planner", false) ? { planner: true } : {}),
  };
}

/** A chat for the composer while its transcript is read: what the summary says, and nothing else. */
export function chatWithoutTranscript(summary: ChatSummary): Chat {
  return { ...summary, messages: [], queuedMessages: [], draftAttachments: [] };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => key in right && deepEqual(left[key], right[key]));
}

const sameSummary = (a: ChatSummary, b: ChatSummary) =>
  SUMMARY_KEYS.every((key) => deepEqual(a[key], b[key]));

/** Callbacks by key. */
function keyedListeners() {
  const byKey = new Map<string, Set<() => void>>();
  return {
    add(key: string, callback: () => void) {
      let set = byKey.get(key);
      if (!set) byKey.set(key, (set = new Set()));
      set.add(callback);
      return () => {
        set.delete(callback);
        if (!set.size && byKey.get(key) === set) byKey.delete(key);
      };
    },
    fire(key: string) {
      const set = byKey.get(key);
      if (set) for (const callback of set) callback();
    },
  };
}

export interface ChatStoreOptions {
  /** How many full copies are kept (the chats on screen are kept besides). */
  maxLoaded?: number;
}

export function createChatStore(
  api: ChatStoreApi,
  { maxLoaded = MAX_LOADED_CHATS }: ChatStoreOptions = {},
) {
  const summaries = new Map<string, ChatSummary>();
  let order: string[] = [];
  let list: readonly ChatSummary[] = [];
  let listDirty = false;
  // Full copies, least recently used first.
  const loaded = new Map<string, Chat>();
  const drafts = new Map<string, string>();
  // User input that has not been acknowledged by the host survives connection recovery.
  const draftEdits = new Map<string, string>();
  // Chats deleted with Undo still possible: their late events are ignored until one is restored.
  const pendingDeletes = new Set<string>();
  // The chats on screen: never evicted.
  let pinned = new Set<string>();
  const loading = new Map<string, Promise<Chat | undefined>>();
  let bootGeneration = 0;
  let latestBoot: Promise<string> | undefined;
  let latestBootGeneration = 0;
  let creatingChat: Promise<Chat> | undefined;
  // When each loaded chat's full copy was last replaced by a full copy that came on its own (an event, a chat added), on a clock that
  // only goes forward. A delta appended to the copy, a field patched in it and the answer to a call are not such replacements. A read
  // that was started before one is older than the copy that is there, and does not replace it.
  const copyAt = new Map<string, number>();
  let copyClock = 0;
  const listListeners = new Set<() => void>();
  const summaryListeners = keyedListeners();
  const chatListeners = keyedListeners();
  const draftListeners = keyedListeners();
  // Why the last read of a chat failed, until it is read again: the transcript's place says so instead of waiting for it.
  const failures = new Map<string, unknown>();
  const failureListeners = keyedListeners();
  const setFailure = (id: string, failed: boolean, error?: unknown) => {
    if (failed) failures.set(id, error ?? new Error("The chat could not be read."));
    else if (!failures.delete(id)) return;
    failureListeners.fire(id);
  };

  const fireList = () => {
    listDirty = true;
    for (const callback of listListeners) callback();
  };

  const deltas = createDeltaSync({
    isLoaded: (chatId) => loaded.has(chatId),
    lengthOf: (chatId, messageId) =>
      loaded.get(chatId)?.messages.find((m) => m.id === messageId)?.content?.length,
    append: (chatId, messageId, at, text) => {
      const chat = loaded.get(chatId);
      if (!chat) return;
      // The streaming message is nearly always the last one.
      for (let i = chat.messages.length - 1; i >= 0; i--) {
        const message = chat.messages[i];
        if (message.id !== messageId) continue;
        const content = message.content || "";
        if (content.length !== at) return;
        const messages = chat.messages.slice();
        messages[i] = { ...message, content: content + text };
        // Replacing an entry keeps its place in the order of use: a reply in the background does not make its chat recent.
        loaded.set(chatId, { ...chat, messages });
        chatListeners.fire(chatId);
        return;
      }
    },
    reload: async (chatId, messageId) => {
      const started = copyAt.get(chatId);
      const fresh = await api.getChat(chatId);
      const have = loaded.get(chatId);
      // A chat that is not shown cannot be brought up to date here: the copy read would not be the one on screen.
      if (!have) return undefined;
      const lengthIn = (chat: Chat) =>
        chat.messages.find((m) => m.id === messageId)?.content?.length;
      // A full copy came while this one was being read (the reply ended, say): that one is the newest there is, and this read, which was
      // made before it, does not replace it. The deltas that were held go on from where it says the reply is.
      if (copyAt.get(chatId) !== started) return lengthIn(have);
      // The copy was read a moment ago, and deltas may have been applied since: it never shortens a reply that is still streaming.
      // It replaces the copy in place: reading again is not a use of the chat.
      const next = keepLongerText(have, mergeChatSnapshot(have, fresh));
      loaded.set(chatId, next);
      chatListeners.fire(chatId);
      return lengthIn(next);
    },
  });

  function putSummary(next: ChatSummary, front: boolean) {
    const had = summaries.get(next.id);
    if (had && sameSummary(had, next)) return;
    summaries.set(next.id, next);
    if (!had) order = front ? [next.id, ...order] : [...order, next.id];
    summaryListeners.fire(next.id);
    fireList();
  }

  /**
   * Puts a full copy in, and drops the least recently used copies over the cap that are not on screen. A chat is used when it is read
   * or shown: only then does it become the most recently used. What an event or a patch brings for a chat in the background replaces
   * its copy where it stands, so a reply that ends there does not keep it from going when the cap is reached.
   */
  function setLoaded(id: string, chat: Chat, used = pinned.has(id)) {
    if (used) loaded.delete(id);
    loaded.set(id, chat);
    chatListeners.fire(id);
    evict();
  }
  function evict() {
    if (loaded.size <= maxLoaded) return;
    for (const id of loaded.keys()) {
      if (loaded.size <= maxLoaded) return;
      if (pinned.has(id)) continue;
      loaded.delete(id);
      copyAt.delete(id);
      deltas.forgetChat(id);
      chatListeners.fire(id);
    }
  }
  /**
   * Replaces a loaded copy with a full copy: its replies end where it says. A copy that came from an event is the newest there is. One
   * that was read by a call (`fetched`) may be older than deltas that arrived while the call ran, and then never shortens a reply.
   */
  function replaceLoaded(id: string, chat: Chat, fetched: boolean, used: boolean) {
    const have = loaded.get(id);
    let next = have ? mergeChatSnapshot(have, chat) : chat;
    if (have && fetched) next = keepLongerText(have, next);
    // Only a copy that came on its own (an event, a chat added) is newer than a read in flight. One that a call returned was made at
    // about the time of the read, and the read does not give way to it.
    if (!fetched) copyAt.set(id, ++copyClock);
    // The chat has its transcript now, whatever a read of it said before.
    setFailure(id, false);
    setLoaded(id, next, used || pinned.has(id));
    deltas.seen(next.messages || []);
  }

  function setDraft(id: string, text: string) {
    if (drafts.get(id) === text) return;
    drafts.set(id, text);
    draftListeners.fire(id);
  }

  /**
   * A full chat arrived (an event, the answer to a call). It always updates the chat's summary, and replaces the full copy only when
   * there is one, the chat is on screen or it is being read, so a chat nobody is reading costs a summary row and not a transcript.
   * (A chat being read keeps what arrives meanwhile: the read, which was made before it, does not replace it.)
   */
  function applyChat(chat: Chat, { front = true, load = false, fetched = false } = {}) {
    const id = chat.id;
    const had = summaries.get(id);
    if (!had && chat.role === "agent") return false;
    const row = summaryFrom(chat, had);
    // A copy that is older than what the window knows of the chat's use (a call answered after it was opened) does not take it back.
    if (had && had.lastUsedAt > row.lastUsedAt) row.lastUsedAt = had.lastUsedAt;
    putSummary(row, front);
    if (loaded.has(id) || load || pinned.has(id) || loading.has(id))
      replaceLoaded(id, chat, fetched, load);
    return Boolean(had);
  }

  function removeChat(id: string) {
    const had = summaries.delete(id);
    const copy = loaded.delete(id);
    const draft = drafts.delete(id);
    draftEdits.delete(id);
    copyAt.delete(id);
    setFailure(id, false);
    deltas.forgetChat(id);
    if (had) {
      order = order.filter((other) => other !== id);
      summaryListeners.fire(id);
      fireList();
    }
    if (copy) chatListeners.fire(id);
    if (draft) draftListeners.fire(id);
  }

  /** Changes fields of a chat: its summary for the keys a summary has, and the full copy if there is one. */
  function patchChat(id: string, patch: Partial<Chat>) {
    const had = summaries.get(id);
    if (had) {
      const next: Record<string, unknown> = { ...had };
      for (const key of SUMMARY_KEYS)
        if (key in patch && patch[key as keyof Chat] !== undefined)
          next[key] = patch[key as keyof Chat];
      putSummary(next as unknown as ChatSummary, true);
    }
    const chat = loaded.get(id);
    if (chat && !(Object.keys(patch) as (keyof Chat)[]).every((key) => chat[key] === patch[key]))
      setLoaded(id, { ...chat, ...patch });
  }

  function loadChat(id: string): Promise<Chat | undefined> {
    const have = loaded.get(id);
    if (have) {
      loaded.delete(id);
      loaded.set(id, have);
      return Promise.resolve(have);
    }
    const flight = loading.get(id);
    if (flight) return flight;
    // Asking again after a failure starts afresh: the person is waiting for it, not looking at the last error.
    setFailure(id, false);
    const generation = bootGeneration;
    const request: Promise<Chat | undefined> = api.getChat(id).then(
      (fresh) => {
        if (generation !== bootGeneration) {
          if (loading.get(id) === request) loading.delete(id);
          return undefined;
        }
        if (loading.get(id) === request) loading.delete(id);
        // Deleted while it was being read: the copy is not wanted.
        if (!summaries.has(id) || pendingDeletes.has(id)) return undefined;
        const shown = loaded.get(id);
        // A full copy came while the chat was being read (an event: the reply ended, say). That one is the newest there is, and the copy
        // read, made before it, is not put over it. The chat has been used, and the replies it holds end where that copy says.
        const next = shown ?? fresh;
        setLoaded(id, next, true);
        deltas.seed(next.messages, id);
        return next;
      },
      (error) => {
        if (generation !== bootGeneration) {
          if (loading.get(id) === request) loading.delete(id);
          return undefined;
        }
        if (loading.get(id) === request) loading.delete(id);
        // A chat that is gone has nothing to say about it, and neither has one that has its copy from elsewhere (an event brought it
        // while the read ran): that read failing leaves the chat as it is.
        if (summaries.has(id) && !loaded.has(id)) setFailure(id, true, error);
        throw error;
      },
    );
    loading.set(id, request);
    return request;
  }

  /** Chooses the model a chat uses: shown at once. When the engine refuses, the stored choice comes back and the error is passed on. */
  async function setPreferredRoute(id: string, route: string) {
    patchChat(id, { preferredRoute: route });
    try {
      await api.setPreferredRoute(id, route);
    } catch (error) {
      await api.getChat(id).then(
        (stored) => patchChat(id, { preferredRoute: stored.preferredRoute }),
        () => {},
      );
      throw error;
    }
  }
  /** The same for the effort. */
  async function setPreferredEffort(id: string, effort: string) {
    patchChat(id, { preferredEffort: effort });
    try {
      await api.setPreferredEffort(id, effort);
    } catch (error) {
      await api.getChat(id).then(
        (stored) => patchChat(id, { preferredEffort: stored.preferredEffort }),
        () => {},
      );
      throw error;
    }
  }

  return {
    // ---- Reads: each returns the same reference until what it holds changes. ----------------------------------------------------------
    getSummaries: (): readonly ChatSummary[] => {
      if (listDirty) {
        list = order.map((id) => summaries.get(id)!);
        listDirty = false;
      }
      return list;
    },
    getSummary: (id: string): ChatSummary | undefined => summaries.get(id),
    getChat: (id: string): Chat | undefined => loaded.get(id),
    getDraft: (id: string): string | undefined => drafts.get(id),
    /** Why the last read of the chat failed (the error it was rejected with), or undefined when it has not failed since it was last asked for. */
    getLoadFailure: (id: string): unknown => failures.get(id),
    isLoaded: (id: string) => loaded.has(id),
    loadedIds: (): string[] => [...loaded.keys()],
    isPendingDelete: (id: string) => pendingDeletes.has(id),

    // ---- Subscriptions ---------------------------------------------------------------------------------------------------------------
    /** Any change to the list: a chat added or removed, or any chat's summary changed. */
    subscribeList(callback: () => void) {
      listListeners.add(callback);
      return () => void listListeners.delete(callback);
    },
    subscribeSummary: (id: string, callback: () => void) => summaryListeners.add(id, callback),
    /** The full copy of one chat: it appears when loaded, changes with its messages, and goes when evicted. */
    subscribeChat: (id: string, callback: () => void) => chatListeners.add(id, callback),
    subscribeDraft: (id: string, callback: () => void) => draftListeners.add(id, callback),
    /** A read of the chat failed, or the chat is asked for again. */
    subscribeLoadFailure: (id: string, callback: () => void) => failureListeners.add(id, callback),

    // ---- Loading ---------------------------------------------------------------------------------------------------------------------
    /**
     * The summaries of every chat, and the full copy of the one to show first: one list call and one chat call, however many chats
     * there are. Resolves with the id of the chat to open once the list is in; that chat's copy is already being read. With no
     * chats one is made first, unless `createIfEmpty` is false: then it resolves with "".
     */
    boot({ createIfEmpty = true }: { createIfEmpty?: boolean } = {}): Promise<string> {
      const generation = ++bootGeneration;
      latestBootGeneration = generation;
      const current: Promise<string> = (async () => {
        let rows = await api.listChatSummaries();
        if (generation !== bootGeneration)
          return latestBootGeneration > generation ? latestBoot! : (order[0] ?? "");
        let created: Chat | undefined;
        if (!rows.length && createIfEmpty) {
          creatingChat ??= api.createChat();
          const creation = creatingChat;
          try {
            created = await creation;
          } finally {
            if (creatingChat === creation) creatingChat = undefined;
          }
          if (generation !== bootGeneration)
            return latestBootGeneration > generation ? latestBoot! : (order[0] ?? "");
          rows = [summaryFrom(created)];
        }
        // A start from nothing: what an earlier start left (a window loaded again) is not trusted.
        summaries.clear();
        order = [];
        drafts.clear();
        draftEdits.clear();
        loaded.clear();
        copyAt.clear();
        for (const id of failures.keys()) setFailure(id, false);
        loading.clear();
        pendingDeletes.clear();
        deltas.reset();
        for (const row of rows) {
          summaries.set(row.id, row);
          order.push(row.id);
          drafts.set(row.id, row.draft);
          draftListeners.fire(row.id);
          summaryListeners.fire(row.id);
        }
        fireList();
        if (created) {
          copyAt.set(created.id, ++copyClock);
          setLoaded(created.id, created, true);
        }
        const active = rows[0]?.id;
        if (!active) return "";
        // Pinned from the start: the copy that arrives is the one on screen.
        pinned.add(active);
        loadChat(active).catch(() => {});
        return active;
      })();
      latestBoot = current;
      return current;
    },
    /** Replace the authoritative connection snapshot without discarding mounted panes or replaying writes. */
    reconcileSnapshot(snapshot: OfficialChatSnapshot): string | undefined {
      bootGeneration++;
      pendingDeletes.clear();
      for (const id of snapshot.pendingDeleteIds) pendingDeletes.add(id);
      const known = new Set([
        ...snapshot.summaries.map((row) => row.id),
        ...snapshot.chats.map((chat) => chat.id),
      ]);
      for (const id of new Set([...summaries.keys(), ...loaded.keys()]))
        if (!known.has(id)) removeChat(id);
      deltas.resetConnection();
      loading.clear();
      const reconcileDraft = (id: string, persisted: string) => {
        if (draftEdits.get(id) === persisted) draftEdits.delete(id);
        if (!draftEdits.has(id)) setDraft(id, persisted);
      };
      for (const row of snapshot.summaries) {
        pendingDeletes.delete(row.id);
        putSummary(row, false);
        reconcileDraft(row.id, row.draft);
      }
      order = snapshot.summaries.map((row) => row.id);
      fireList();
      for (const chat of snapshot.chats) {
        // Bypass the old longer-text merge: after a host restart the persisted copy is authoritative.
        copyAt.set(chat.id, ++copyClock);
        setFailure(chat.id, false);
        setLoaded(chat.id, chat, false);
        reconcileDraft(chat.id, chat.draft);
        deltas.seed(chat.messages ?? [], chat.id);
      }
      return order[0];
    },
    /** The full copy of a chat: at once when it is there, else read once however many ask. Undefined when the chat was deleted meanwhile. */
    loadChat,
    /** The chats on screen, which are never evicted. */
    setPinned(ids: readonly (string | null | undefined)[]) {
      pinned = new Set(ids.filter((id): id is string => Boolean(id)));
      evict();
    },

    // ---- Changes ---------------------------------------------------------------------------------------------------------------------
    /** One `jai:change` event. */
    applyEvent(event: ChatEvent): EventResult {
      const { chatId, type } = event;
      if (type === "restored") pendingDeletes.delete(chatId);
      else if (type !== "deleted" && pendingDeletes.has(chatId))
        return { handled: "ignored", known: false };
      if (type === "deleted") {
        removeChat(chatId);
        return { handled: "deleted", known: true };
      }
      if (type === "delta") {
        if (chatId && event.messageId)
          deltas.delta(chatId, event.messageId, event.offset ?? 0, event.delta || "");
        return { handled: "delta", known: true };
      }
      if (!event.chat) {
        // Metadata of a chat the window already has. `draft` is what this window itself saved a moment ago: the text it shows is
        // newer, so it only fills in a chat that has none (writing it back would undo what was typed since).
        if (type === "draft" && typeof event.draft === "string" && !drafts.has(chatId))
          setDraft(chatId, event.draft);
        else if (type === "preferredRoute" && typeof event.preferredRoute === "string")
          patchChat(chatId, { preferredRoute: event.preferredRoute });
        else if (type === "preferredEffort" && event.preferredEffort !== undefined)
          patchChat(chatId, { preferredEffort: event.preferredEffort });
        else return { handled: "ignored", known: false };
        return { handled: "metadata", known: summaries.has(chatId) };
      }
      const known = applyChat(event.chat);
      if (type === "started" || type === "queued") {
        draftEdits.delete(chatId);
        setDraft(chatId, "");
      }
      return { handled: "chat", known };
    },
    /**
     * A full chat the window got from a call (renamed, sent to, a file removed): the same as an event for it, but only for a chat the
     * window has, so a chat deleted while the call ran does not come back. The copy was read some time ago: deltas that arrived
     * since are not taken back.
     */
    applyChat(chat: Chat) {
      if (summaries.has(chat.id)) applyChat(chat, { fetched: true });
    },
    /** A chat that is new to the window (created, restored): in the list at the front, with its copy, and its draft. */
    addChat(chat: Chat) {
      applyChat(chat, { front: true, load: true });
      setDraft(chat.id, chat.draft ?? "");
    },
    patchChat,
    setPreferredRoute,
    setPreferredEffort,
    /** The chat was used just now (never moves back). */
    markUsed(id: string, lastUsedAt: string) {
      const had = summaries.get(id);
      if (had && lastUsedAt > had.lastUsedAt) patchChat(id, { lastUsedAt });
    },
    setDraft,
    editDraft(id: string, text: string) {
      draftEdits.set(id, text);
      setDraft(id, text);
    },
    draftSaved(id: string, text: string) {
      if (draftEdits.get(id) === text) draftEdits.delete(id);
    },
    discardDraftEdit(id: string) {
      draftEdits.delete(id);
    },
    /** The draft's attachments, in the full copy. With `onlyIfEmpty` they are put back only when the chat has none. */
    setDraftAttachments(id: string, attachments: AttachmentSummary[], onlyIfEmpty = false) {
      const chat = loaded.get(id);
      if (!chat || (onlyIfEmpty && chat.draftAttachments?.length)) return;
      patchChat(id, { draftAttachments: attachments });
    },
    /** The chat to show when the open one went away: the first. */
    fallbackChat: (): string | undefined =>
      order.find((id) => !summaries.get(id)?.scheduleId && !summaries.get(id)?.planner),
    markPendingDelete: (id: string) => void pendingDeletes.add(id),
    clearPendingDelete: (id: string) => void pendingDeletes.delete(id),
  };
}

export type ChatStore = ReturnType<typeof createChatStore>;
