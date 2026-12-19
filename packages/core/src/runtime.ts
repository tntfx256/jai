import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, chmodSync, realpathSync, lstatSync } from "node:fs";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTransport, type Transport } from "@jai/providers";
import { createKeyedRouters } from "@jai/providers/keyed-routers";
import { createPhoneTools } from "@jai/engine/tools/phone-tools";
import { refuseNewer } from "@jai/engine/schema";
import {
  CORE_METHODS,
  CoreError,
  type CoreClient,
  type CoreMethods,
  type Chat,
  type CoreChangeEvent,
} from "@tntfx/jai-core-client";
import {
  PROTOCOL_VERSION,
  type ChatPage,
  type ChatPageCursor,
} from "@tntfx/jai-core-client/protocol";
import { bindCore, createEngine } from "./host.ts";
import { keychainStore, type ProtectedKeyStore } from "./keychain.ts";

export interface CoreOptions {
  profile: string;
  keyStore?: ProtectedKeyStore;
}
const allowedProvider = (provider: string) => {
  if (provider !== "openrouter" && provider !== "orcarouter")
    throw new CoreError(
      "CAPABILITY_UNAVAILABLE",
      "This host supports OpenRouter and OrcaRouter API keys.",
    );
};
function profileFile(path: string): boolean {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.nlink !== 1)
      throw new CoreError("PERMISSION_DENIED", "Choose a profile without linked database files.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function preflightProfile(dbPath: string) {
  if (!profileFile(dbPath)) return;
  const check = new DatabaseSync(dbPath, { readOnly: true });
  try {
    refuseNewer(check);
  } finally {
    check.close();
  }
}
function lockProfile(input: string) {
  if (typeof input !== "string" || !input.trim())
    throw new CoreError("INVALID_ARGUMENT", "Choose an independent profile folder.");
  const requested = resolve(input);
  mkdirSync(requested, { recursive: true, mode: 0o700 });
  if (lstatSync(requested).isSymbolicLink())
    throw new CoreError("INVALID_ARGUMENT", "Choose a real profile folder.");
  const profile = realpathSync(requested);
  if (profileFile(join(profile, "jai.sqlite")) || profileFile(join(profile, "data", "jai.sqlite")))
    throw new CoreError(
      "PERMISSION_DENIED",
      "Choose an independent profile, separate from the official JAI app.",
    );
  const lockPath = join(profile, "core-lock.sqlite");
  const dbPath = join(profile, "core.sqlite");
  for (const file of [lockPath, dbPath])
    for (const suffix of ["", "-wal", "-shm", "-journal"]) profileFile(file + suffix);
  preflightProfile(dbPath);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
  } catch {
    lock.close();
    throw new CoreError(
      "PROFILE_IN_USE",
      "Close the app using this profile or choose another profile.",
    );
  }
  try {
    chmodSync(lockPath, 0o600);
    preflightProfile(dbPath);
    return { profile, dbPath, release: () => lock.close() };
  } catch (error) {
    lock.close();
    throw error;
  }
}
const revisionOf = (chat: Chat) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        header: (({ messages: _messages, ...header }) => header)(chat),
        messages: chat.messages.map(({ content: _content, ...message }) => message),
        decision: chat.decision?.id,
        queue: chat.queuedMessages?.map((message) => message.id),
      }),
    )
    .digest("hex");
function pageChat(chat: Chat, cursor: ChatPageCursor | null): ChatPage {
  const revision = revisionOf(chat);
  if (cursor && cursor.revision !== revision)
    throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
  const { messages, ...header } = chat;
  const headerJson = JSON.stringify(header);
  const headerOffset = cursor?.headerOffset ?? 0;
  if (!Number.isSafeInteger(headerOffset) || headerOffset < 0 || headerOffset > headerJson.length)
    throw new CoreError("INVALID_ARGUMENT", "Invalid header cursor.");
  if (headerOffset < headerJson.length) {
    let end = Math.min(headerJson.length, headerOffset + 128 * 1024);
    if (end < headerJson.length && /[\uD800-\uDBFF]/.test(headerJson[end - 1])) end--;
    return {
      revision,
      headerFragment: headerJson.slice(headerOffset, end),
      entries: [],
      next: { revision, index: 0, offset: 0, headerOffset: end, metadataOffset: 0 },
    };
  }
  let index = cursor?.index ?? 0;
  let offset = cursor?.offset ?? 0;
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > chat.messages.length ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new CoreError("INVALID_ARGUMENT", "Invalid transcript cursor.");
  const metadataOffset = cursor?.metadataOffset ?? 0;
  if (!Number.isSafeInteger(metadataOffset) || metadataOffset < 0)
    throw new CoreError("INVALID_ARGUMENT", "Invalid message cursor.");
  if (index >= messages.length) return { revision, entries: [], next: null };
  const { content, ...message } = messages[index];
  const metadata = JSON.stringify(message);
  if (metadataOffset > metadata.length || offset > content.length)
    throw new CoreError("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
  if (metadataOffset < metadata.length) {
    let end = Math.min(metadata.length, metadataOffset + 128 * 1024);
    if (end < metadata.length && /[\uD800-\uDBFF]/.test(metadata[end - 1])) end--;
    return {
      revision,
      metadataFragment: metadata.slice(metadataOffset, end),
      entries: [],
      next: { revision, index, offset: 0, headerOffset, metadataOffset: end },
    };
  }
  let end = Math.min(content.length, offset + 128 * 1024);
  if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
  const done = end === content.length;
  return {
    revision,
    entries: [{ messageId: message.id, offset, text: content.slice(offset, end), done }],
    next: done
      ? index + 1 < messages.length
        ? { revision, index: index + 1, offset: 0, headerOffset, metadataOffset: 0 }
        : null
      : { revision, index, offset: end, headerOffset, metadataOffset },
  };
}
function validateRefs(refs: unknown) {
  if (refs === undefined || refs === null) return;
  if (
    !Array.isArray(refs) ||
    refs.some(
      (ref) =>
        !ref || (ref.kind !== "chat" && !(ref.kind === "quote" && ref.from?.type === "message")),
    )
  )
    throw new CoreError(
      "CAPABILITY_UNAVAILABLE",
      "This host supports chat and message references only.",
    );
}

/** Trusted in-process host and the sidecar share this runtime. No engine object crosses the public API. */
export function openRuntime(options: CoreOptions, fixtureTransport?: Transport) {
  const lock = lockProfile(options.profile);
  const store = options.keyStore ?? keychainStore(lock.profile);
  const keys = createKeyedRouters({ getKey: (provider) => store.get(provider) });
  const transport = fixtureTransport ?? createTransport({ keyedRouters: keys });
  const listeners = new Set<(event: CoreChangeEvent) => void>();
  let engine: ReturnType<typeof createEngine>;
  try {
    engine = createEngine({
      dbPath: lock.dbPath,
      transport,
      toolRegistry: createPhoneTools(),
      instructions: "none@1",
      instructionsOverride: "none@1",
      loggerOverride: "none@1",
      knowledgeRoot: null,
      logsRoot: null,
      spillRoot: null,
      pdfExtractor: null,
      environmentDefault: [],
    });
    chmodSync(lock.dbPath, 0o600);
  } catch (error) {
    lock.release();
    throw error;
  }
  const core = bindCore(engine, (event) => {
    for (const listener of listeners) listener(event as CoreChangeEvent);
  });
  const { chat } = core;
  const handlers = {
    ...chat,
    createFolder: (name: string, parentId?: string | null) => chat.createFolder(name, parentId),
    saveDraftRefs: (id: string, refs: unknown) => {
      validateRefs(refs);
      return chat.saveDraftRefs(id, refs);
    },
    send: (id: string, text: string, preferred?: string, options?: { refs?: unknown }) => {
      validateRefs(options?.refs);
      return chat.send(id, text, preferred, options);
    },
    listSkills: async (id: string) => engine.listSkills(id),
    addTextAttachment: async (id: string, filename: string, text: string) => {
      if (
        typeof filename !== "string" ||
        typeof text !== "string" ||
        Buffer.byteLength(text) > 512 * 1024
      )
        throw new CoreError("INVALID_ARGUMENT", "Choose a text file up to 512 KB.");
      return engine.addDraftAttachment(id, {
        filename,
        bytes: Buffer.from(text, "utf8"),
        mimeTypeHint: "text/plain",
      });
    },
    routes: async () => transport.routes(),
    routeCooldowns: async () => transport.cooldowns(),
    providerStatus: () =>
      fixtureTransport ? Promise.resolve([{ id: "fake", status: "connected" }]) : keys.statuses(),
    saveProviderKey: async (provider: string, key: string) => {
      allowedProvider(provider);
      if (typeof key !== "string" || !/^[!-~]{1,1024}$/.test(key))
        throw new CoreError("INVALID_ARGUMENT", "Enter a valid API key.");
      if (!fixtureTransport) await keys.validateKey(provider, key);
      await store.set(provider, key);
      transport.invalidateRoutes();
    },
    removeProviderKey: async (provider: string) => {
      allowedProvider(provider);
      await store.delete(provider);
      transport.invalidateRoutes();
    },
  };
  const capabilities = CORE_METHODS.filter((method) => Object.hasOwn(handlers, method));
  const hello = {
    version: PROTOCOL_VERSION,
    instanceId: randomUUID(),
    capabilities: [...capabilities],
  };
  const admitted = new Set<Promise<unknown>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  const admit = <T>(action: () => T | Promise<T>): Promise<T> => {
    if (closing) return Promise.reject(new CoreError("BUSY", "Core is shutting down."));
    const work = Promise.resolve()
      .then(action)
      .finally(() => {
        admitted.delete(work);
      });
    admitted.add(work);
    return work;
  };
  const call = (method: string, args: unknown[]) =>
    admit(() => {
      if (!capabilities.includes(method as never))
        throw new CoreError("CAPABILITY_UNAVAILABLE", `This host does not support ${method}.`);
      const optionalPositions: Record<string, number[]> = {
        send: [2, 3],
        createChat: [0, 1],
        moveChat: [2],
        moveFolder: [1],
      };
      // JSON represents omitted positional array entries as null. Preserve explicitly nullable fields (folderId, effort).
      const normalized = args.map((arg, position) =>
        arg === null && optionalPositions[method]?.includes(position) ? undefined : arg,
      );
      return Reflect.apply(handlers[method as keyof typeof handlers], undefined, normalized);
    });
  const close = () => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      try {
        // Stop admitting work, interrupt running turns, and keep profile ownership until every admitted operation settles.
        const [shutdown] = await Promise.allSettled([engine.shutdown()]);
        await Promise.allSettled(admitted);
        await engine.whenIdle();
        await engine.close();
        if (shutdown.status === "rejected") throw shutdown.reason;
      } finally {
        core.changes.dispose();
        lock.release();
        listeners.clear();
      }
    })();
    return closePromise;
  };
  return {
    hello,
    call,
    page: (id: string, cursor: ChatPageCursor | null) =>
      admit(async () => pageChat((await chat.getChat(id)) as unknown as Chat, cursor)),
    onChange(listener: (event: CoreChangeEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close,
  };
}
export async function createCore(options: CoreOptions): Promise<CoreClient> {
  const runtime = openRuntime(options);
  const methods = Object.fromEntries(
    CORE_METHODS.map((method) => [method, (...args: unknown[]) => runtime.call(method, args)]),
  ) as unknown as CoreMethods;
  return {
    ...methods,
    hello: runtime.hello,
    onChange: runtime.onChange,
    onDisconnect: () => () => {},
    close: runtime.close,
  };
}
