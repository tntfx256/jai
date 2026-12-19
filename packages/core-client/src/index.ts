import {
  CORE_METHODS,
  CoreError,
  PROTOCOL_VERSION,
  type CoreMethods,
  type CoreChangeEvent,
  type CoreTransport,
  type Hello,
  type ChatPage,
  type ChatPageCursor,
  type PagedChat,
  MAX_FRAME_BYTES,
} from "./protocol.ts";
import type { Chat } from "./types.ts";
export type * from "./types.ts";
export { CoreError, CORE_METHODS } from "./protocol.ts";
export type {
  CoreMethods,
  CoreChangeEvent,
  CoreTransport,
  ErrorCode,
  Hello,
  SendOptions,
  SendResult,
} from "./protocol.ts";
export interface CoreClient extends CoreMethods {
  readonly hello: Hello;
  onChange(listener: (event: CoreChangeEvent) => void): () => void;
  onDisconnect(listener: (error: CoreError) => void): () => void;
  close(): Promise<void>;
}

const isPaged = (value: unknown): value is PagedChat =>
  Boolean(value && typeof value === "object" && "paged" in value && value.paged === true);
/** One connection, no automatic retries. Reconnect creates a new client and reads authoritative state. */
export async function connect(transport: CoreTransport): Promise<CoreClient> {
  let nextId = 0;
  let closed = false;
  let hello: Hello;
  let sequence = 0;
  const waiting = new Map<
    number,
    { resolve(value: unknown): void; reject(error: CoreError): void; mutation: boolean }
  >();
  const listeners = new Set<(event: CoreChangeEvent) => void>();
  const disconnects = new Set<(error: CoreError) => void>();
  const reads = new Map<string, { dirty: boolean }>();
  const pageReads = new Set<{
    chatId: string;
    dirty: boolean;
    bytes: number;
    deltas: CoreChangeEvent[];
  }>();
  const lost = () =>
    new CoreError("OUTCOME_UNKNOWN", "Connection lost. Check the chat before trying again.");
  const readsOnly = new Set([
    "core.hello",
    "core.getChatPage",
    "core.getValuePage",
    "listChatSummaries",
    "getChat",
    "listSkills",
    "toolActivity",
    "toolDetail",
    "layout",
    "chatPreviews",
    "routes",
    "routeCooldowns",
    "providerStatus",
    "getSettings",
  ]);
  function detach(error = lost(), notify = true) {
    if (closed) return;
    closed = true;
    for (const item of waiting.values()) item.reject(item.mutation ? lost() : error);
    waiting.clear();
    if (notify) for (const listener of disconnects) listener(error);
    listeners.clear();
    disconnects.clear();
    reads.clear();
    pageReads.clear();
  }
  const request = (method: string, params: unknown[] = []): Promise<unknown> => {
    if (closed) return Promise.reject(lost());
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject, mutation: !readsOnly.has(method) });
      try {
        transport.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        waiting.delete(id);
        reject(error instanceof CoreError ? error : lost());
      }
    });
  };
  function emit(event: CoreChangeEvent) {
    for (const listener of listeners) listener(event);
  }
  async function readPages(chatId: string): Promise<Chat> {
    const read = { chatId, dirty: false, bytes: 0, deltas: [] as CoreChangeEvent[] };
    pageReads.add(read);
    try {
      let cursor: ChatPageCursor | null = null;
      let headerJson = "";
      let metadataJson = "";
      const messages: Chat["messages"] = [];
      do {
        const page = (await request("core.getChatPage", [chatId, cursor])) as ChatPage;
        if (read.dirty)
          throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
        if (page.headerFragment !== undefined) headerJson += page.headerFragment;
        if (page.metadataFragment !== undefined) metadataJson += page.metadataFragment;
        for (const entry of page.entries) {
          const previous = messages.at(-1);
          if (entry.offset === 0) {
            let metadata: Omit<Chat["messages"][number], "content">;
            try {
              metadata = JSON.parse(metadataJson);
            } catch {
              throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
            }
            if (metadata.id !== entry.messageId)
              throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
            messages.push({ ...metadata, content: entry.text });
            metadataJson = "";
          } else {
            if (
              !previous ||
              previous.id !== entry.messageId ||
              previous.content.length !== entry.offset
            )
              throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
            previous.content += entry.text;
          }
        }
        cursor = page.next;
      } while (cursor);
      let header: Omit<Chat, "messages">;
      try {
        header = JSON.parse(headerJson);
      } catch {
        throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
      }
      for (const event of read.deltas) {
        if (event.offset === undefined || !event.delta) continue;
        const message = messages.find((item) => item.id === event.messageId);
        if (!message || event.offset > message.content.length)
          throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
        const overlap = message.content.length - event.offset;
        if (
          message.content.slice(event.offset, event.offset + event.delta.length) !==
          event.delta.slice(0, overlap)
        )
          throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
        if (overlap < event.delta.length) message.content += event.delta.slice(overlap);
      }
      return { ...header, messages };
    } finally {
      pageReads.delete(read);
    }
  }
  async function chatResult(value: unknown): Promise<unknown> {
    if (!isPaged(value)) return value;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const chat = await readPages(value.chatId);
        return { ...chat, ...(value.queued ? { queued: true } : {}) };
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== "RESYNC_REQUIRED" || attempt === 3)
          throw error;
      }
    }
    throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
  }
  async function valueResult(value: unknown): Promise<unknown> {
    if (
      !value ||
      typeof value !== "object" ||
      !("pagedValue" in value) ||
      value.pagedValue !== true ||
      !("method" in value) ||
      typeof value.method !== "string"
    )
      return value;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        let cursor: { revision: string; offset: number } | null = null;
        let json = "";
        do {
          const page = (await request("core.getValuePage", [value.method, cursor])) as {
            fragment: string;
            next: { revision: string; offset: number } | null;
          };
          json += page.fragment;
          cursor = page.next;
        } while (cursor);
        return JSON.parse(json);
      } catch (error) {
        if (!(error instanceof CoreError) || error.code !== "RESYNC_REQUIRED" || attempt === 3)
          throw error;
      }
    }
  }
  let layoutRefresh: { dirty: boolean } | undefined;
  function refreshLayout() {
    if (layoutRefresh) {
      layoutRefresh.dirty = true;
      return;
    }
    const state = { dirty: false };
    layoutRefresh = state;
    void (async () => {
      let failures = 0;
      for (let restarts = 0; restarts < 32 && !closed; restarts++) {
        state.dirty = false;
        try {
          const layout = (await valueResult(await request("layout"))) as CoreChangeEvent["layout"];
          if (state.dirty) continue;
          layoutRefresh = undefined;
          emit({ chatId: null, type: "snapshot", layout });
          return;
        } catch (error) {
          if (!(error instanceof CoreError) || error.code !== "RESYNC_REQUIRED") throw error;
          if (!state.dirty && ++failures >= 4) throw error;
        }
      }
      throw new CoreError("RESYNC_REQUIRED", "Layout changed. Refresh it to continue.");
    })().catch(() => {
      layoutRefresh = undefined;
      if (!closed)
        detach(new CoreError("RESYNC_REQUIRED", "Layout changed. Refresh it to continue."));
    });
  }
  function refresh(event: CoreChangeEvent & { chatId: string }) {
    const current = reads.get(event.chatId);
    if (current) {
      current.dirty = true;
      return;
    }
    const state = { dirty: false };
    reads.set(event.chatId, state);
    const run = async () => {
      let failures = 0;
      for (let restarts = 0; restarts < 32 && !closed; restarts++) {
        state.dirty = false;
        try {
          const chat = await readPages(event.chatId);
          if (state.dirty) continue;
          reads.delete(event.chatId);
          emit({ chatId: event.chatId, type: "snapshot", chat });
          return;
        } catch (error) {
          if (!(error instanceof CoreError) || error.code !== "RESYNC_REQUIRED") throw error;
          if (!state.dirty && ++failures >= 4) throw error;
        }
      }
      throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
    };
    void run().catch(() => {
      reads.delete(event.chatId);
      if (!closed)
        detach(new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue."));
    });
  }
  const offMessage = transport.onMessage((message) => {
    if ("method" in message) {
      const change = message.params;
      if (!hello || change.instanceId !== hello.instanceId || change.sequence !== sequence + 1) {
        detach(new CoreError("RESYNC_REQUIRED", "Connection interrupted. Refreshing chat."));
        return;
      }
      sequence = change.sequence;
      const event = change.event;
      if (event.chatId === null) {
        emit(event);
        if (event.invalidated || layoutRefresh) refreshLayout();
        return;
      }
      for (const read of pageReads)
        if (read.chatId === event.chatId) {
          if (event.type !== "delta") read.dirty = true;
          else {
            read.bytes += JSON.stringify(event).length * 2;
            if (read.bytes > MAX_FRAME_BYTES || read.deltas.length >= 1024) read.dirty = true;
            else read.deltas.push(event);
          }
        }
      emit(event);
      if (event.invalidated) refresh({ ...event, chatId: event.chatId });
      else if (event.type !== "delta") {
        const active = reads.get(event.chatId);
        if (active) active.dirty = true;
      }
      return;
    }
    if (message.id === null) return;
    const item = waiting.get(message.id);
    waiting.delete(message.id);
    if ("error" in message)
      item?.reject(new CoreError(message.error.data.code, message.error.message));
    else item?.resolve(message.result);
  });
  const offClose = transport.onClose(() => detach());
  try {
    hello = (await request("core.hello", [PROTOCOL_VERSION])) as Hello;
    if (
      !hello ||
      hello.version?.major !== PROTOCOL_VERSION.major ||
      !Number.isSafeInteger(hello.version?.minor) ||
      hello.version.minor < 0 ||
      hello.version.minor > PROTOCOL_VERSION.minor ||
      typeof hello.instanceId !== "string" ||
      !Array.isArray(hello.capabilities) ||
      hello.capabilities.some((method) => typeof method !== "string")
    )
      throw new CoreError("VERSION_UNSUPPORTED", "Update your Core client.");
  } catch (error) {
    offMessage();
    offClose();
    detach();
    throw error;
  }
  const methods = Object.fromEntries(
    CORE_METHODS.map((method) => [
      method,
      async (...args: unknown[]) => {
        if (!hello.capabilities.includes(method))
          throw new CoreError("CAPABILITY_UNAVAILABLE", `This host does not support ${method}.`);
        return valueResult(await chatResult(await request(method, args)));
      },
    ]),
  ) as unknown as CoreMethods;
  return {
    ...methods,
    hello,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onDisconnect(listener) {
      disconnects.add(listener);
      return () => {
        disconnects.delete(listener);
      };
    },
    async close() {
      offMessage();
      offClose();
      detach(lost(), false);
    },
  };
}
