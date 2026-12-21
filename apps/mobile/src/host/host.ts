// The phone's host: the same engine as the Mac's, built here with what a phone has. Everything the device supplies comes in as a part
// (`PhoneHostParts`: the database path, `fetch`, the keychain, the browser sheet, the OAuth clients, the facts about the device), so the
// host runs unchanged in Node tests over fakes and in the Worker over the native plugin (docs/mobile-step-3-plan.md, P3b).
import type { ChatEngine, SystemFacts } from "@jai/engine";
import { bindCore, createEngine } from "@tntfx/jai-core/host";
import {
  createCoreAccounts,
  createCorePlanner,
  createCoreProviders,
} from "@tntfx/jai-core/services";
import { createPhoneTools } from "@tntfx/jai-core/phone-tools";
import { providerStatuses } from "@jai/engine/provider-status";
import { toolPluginsView } from "@jai/engine/tool-plugins-view";
import { assertValidId, validatePreviewArgs } from "@jai/engine/ipc-args";
import { schemaVersion } from "@jai/engine/schema";
import { acquireSqliteProfile } from "../node/sqlite.ts";
import { phoneContext } from "./context.ts";

import type { ProviderEntry } from "@jai/providers";
import {
  createChatGPTAccounts,
  type ChatGPTAccountsOptions,
} from "@jai/providers/chatgpt-accounts";
import type { GoogleClient } from "@jai/accounts/google";
import type { MicrosoftClient } from "@jai/accounts/microsoft";
import type { createPlanner } from "@jai/accounts/planner";
import { createPlannerCache } from "@jai/accounts/planner-cache";
import { configureMedia, type ImageConvert } from "@jai/plugin-api/media";
import { persistFiles, resetFiles, seedFile } from "../node/fs-promises.ts";
import { createSqliteBlobMap } from "./blobs.ts";
import {
  createAccountTokenStore,
  createFilePersist,
  createKeyStore,
  eraseAccountTokens,
  type SecretStore,
} from "./secrets.ts";
import type { PhoneBridge, PhoneChange } from "./bridge.ts";

export interface PhoneHostParts {
  /** The engine's SQLite file. */
  dbPath: string;
  /** The `fetch` every request goes through: the phone's native one, which a web view's cross-origin rules do not bind. */
  fetch: typeof globalThis.fetch;
  /** The keychain. */
  secrets: SecretStore;
  /** Opens a sign-in page in the system browser sheet, and closes it again (the sheet is not closed by the redirect). */
  openExternal(url: string): Promise<unknown> | unknown;
  closeExternal?(): Promise<unknown> | unknown;
  /** Deletes the engine's database file and its journal (not the whole file store). Called by Erase, once the engine is closed. */
  eraseDatabase?(path: string): Promise<unknown> | unknown;
  /** The OAuth clients the accounts sign in with (`{ missing }` says what is not set). */
  applicationName?: string;
  googleClient(): GoogleClient | { missing: string };
  microsoftClient(): MicrosoftClient | { missing: string };
  /** Checks an ID token's signature (the web view's `crypto.subtle` on a phone). Without one the engine's Node check is used. */
  verifySignature?: ChatGPTAccountsOptions["verifySignature"];
  /** What the device says of itself for the environment note: its system and its locale. */
  systemFacts(): SystemFacts;
  /** Shrinks and converts pictures (the canvas converter on a phone). */
  convert?: ImageConvert;
  now?: () => number;
  zone?: () => string;
  /** Where ChatGPT's account files are (a folder that exists only in memory and the keychain). */
  accountsHome?: string;
  /** Tests only: providers beside ChatGPT and the keyed routers, as `createTransport` takes them. */
  extraProviders?: ProviderEntry[];
  /** Tests only: how long the coalescer holds a streamed piece. */
  coalesceMs?: number;
}

const routerProviders = new Set(["openrouter", "orcarouter"]);
/** The providers a sign-in can be for. One runs at a time, whichever it is. */
export type SignInProvider = "codex" | "google" | "microsoft";
const SIGN_IN_PROVIDERS: readonly string[] = ["codex", "google", "microsoft"];
/** What a second sign-in is told. The pages' recovery looks for these words (ProvidersPage, AccountsPage). */
export const SIGN_IN_OPEN = "A sign-in is already open.";
const validAccountId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 256;
/** The longest side of a picture's thumb, in pixels: the transcript draws it at 112 points, so two to three times that. */
export const THUMB_EDGE = 320;
/** What the engine's environment note sends from a phone: its system, the date, the zone and the locale. No shell, no folder. */
export const PHONE_ENVIRONMENT = ["os", "date", "zone", "locale"] as const;

export async function createPhoneHost(parts: PhoneHostParts) {
  const release = acquireSqliteProfile(parts.dbPath, schemaVersion);
  try {
    return await createOwnedPhoneHost(parts, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function createOwnedPhoneHost(parts: PhoneHostParts, release: () => void) {
  // Once Erase has begun nothing may be written to the keychain: a token that arrives from an exchange Erase ended (a reply that landed
  // as the signal aborted) would otherwise be saved after the keychain was cleared.
  let erasing = false;
  const secrets: SecretStore = {
    get: (name) => parts.secrets.get(name),
    delete: (name) => parts.secrets.delete(name),
    set: async (name, value) => {
      if (erasing) throw new Error("This phone is being erased.");
      return parts.secrets.set(name, value);
    },
  };
  const home = parts.accountsHome ?? "/accounts";
  // ChatGPT's two account files live in memory under `home` and in the keychain; load them before anything reads them.
  const files = createFilePersist(secrets, [
    `${home}/openai-oauth.json`,
    `${home}/openai-host.json`,
  ]);
  // This Worker's in-memory files are only what the keychain holds: nothing a host before this one left.
  resetFiles();
  for (const [path, data] of await files.load()) seedFile(path, data);
  persistFiles(files.persist);
  if (parts.convert) configureMedia({ convert: parts.convert });

  const routerKeys = createKeyStore(secrets, "router", (id) => routerProviders.has(id));
  const toolSecretIds = new Set<string>();
  const toolKeys = createKeyStore(secrets, "tool", (id) => toolSecretIds.has(id));
  const accountTokens = createAccountTokenStore(secrets);

  // The sign-in that runs, whichever provider it is (ChatGPT, Google or Microsoft share one sheet, one browser and one Cancel): whether its
  // token exchange has started (a POST). A cancel after that would abort the exchange, because the one signal the whole sign-in runs on
  // ends, so the host lets it finish.
  type SignIn = {
    provider: SignInProvider;
    exchanging: boolean;
    done: Promise<unknown>;
    cancel(): void;
  };
  let signingIn: SignIn | undefined;
  /** Runs one sign-in as the one that is tracked: refused while another waits, whoever started it; Cancel and Erase reach it. */
  async function trackSignIn<T>(
    provider: SignInProvider,
    cancel: () => void,
    start: () => Promise<T>,
  ): Promise<T> {
    if (signingIn) throw new Error(SIGN_IN_OPEN);
    const attempt: SignIn = {
      provider,
      exchanging: false,
      done: undefined as unknown as Promise<unknown>,
      cancel,
    };
    signingIn = attempt;
    const run = start();
    attempt.done = run.catch(() => {});
    try {
      return await run;
    } finally {
      if (signingIn === attempt) signingIn = undefined;
      await parts.closeExternal?.();
    }
  }
  const signInFetch = ((input: unknown, init?: { method?: string }) => {
    // Only the sign-in's own code exchange: a token refresh (a reply's, a probe's) is a POST too, and must not switch Cancel off.
    if (
      signingIn &&
      (init?.method ?? "GET").toUpperCase() === "POST" &&
      String((init as { body?: unknown })?.body ?? "").includes("grant_type=authorization_code")
    )
      signingIn.exchanging = true;
    return (parts.fetch as (...args: unknown[]) => unknown)(input, init);
  }) as unknown as typeof globalThis.fetch;
  const chatgptAccounts = createChatGPTAccounts({
    home,
    ...(parts.applicationName ? { applicationName: parts.applicationName } : {}),
    fetch: signInFetch,
    openExternal: parts.openExternal,
    ...(parts.now ? { now: parts.now } : {}),
    ...(parts.verifySignature ? { verifySignature: parts.verifySignature } : {}),
  });
  const { subscriptionAuth, keyedRouters, transport } = createCoreProviders({
    accounts: chatgptAccounts,
    getKey: routerKeys.getKey,
    fetch: parts.fetch,
    now: parts.now,
    providers: parts.extraProviders,
  });

  const tools = createPhoneTools({ fetch: parts.fetch, getSecret: (id) => toolKeys.getKey(id) });
  for (const { providers } of tools.families())
    for (const { settings } of providers) for (const { id } of settings) toolSecretIds.add(id);

  // The accounts and the Planner, as the Mac's main.ts makes them, over the phone's token store. The Planner's reads come to the engine
  // through `planner:`; it is made after the accounts, and the engine asks for it only when a call runs.
  let planner: ReturnType<typeof createPlanner> | undefined;
  let engine!: ChatEngine;
  const changing = new Set<Promise<unknown>>();
  const listeners = new Set<(change: PhoneChange) => void>();
  const emit = (change: PhoneChange) => {
    // Snapshot the audience because a callback can subscribe or unsubscribe.
    for (const listener of Array.from(listeners)) listener(change);
  };
  const accounts = createCoreAccounts(() => engine, {
    googleClient: parts.googleClient,
    microsoftClient: parts.microsoftClient,
    fetch: signInFetch,
    openExternal: parts.openExternal,
    now: parts.now,
    store: accountTokens,
    // The phone has no earlier Gmail sign-in to move.
    legacyStore: { getKey: async () => null },
    legacyRecord: { get: () => null, set: (address) => address },
    changed: ({ provider }) => {
      emit({ kind: "accounts", provider });
      // Kept, so closing waits for it: a sign-in that ends as Erase starts must not read the settings of a closed engine.
      const reading = (planner?.accountsChanged() ?? Promise.resolve())
        .then(() => emit({ kind: "planner" }))
        .catch(() => {})
        .finally(() => void changing.delete(reading));
      changing.add(reading);
    },
  });
  // The calendar cache is kept in memory on the phone (a restart reads the calendar again): the `persist` seam of planner-cache.ts.
  let cacheText: string | null = null;
  planner = createCorePlanner(() => engine, accounts, {
    cache: createPlannerCache({
      dir: "/planner",
      persist: {
        read: () => cacheText,
        write: (text) => void (cacheText = text),
        remove: () => void (cacheText = null),
      },
    }),
    changed: () => emit({ kind: "planner" }),
    ...(parts.now ? { now: parts.now } : {}),
    ...(parts.zone ? { zone: parts.zone } : {}),
  });

  engine = createEngine({
    dbPath: parts.dbPath,
    transport,
    ...phoneContext(transport),
    toolRegistry: tools,
    // No folders, no logs and no PDFs on the phone; the attachments' bytes are a table in the engine's own database.
    knowledgeRoot: null,
    spillRoot: null,
    logsRoot: null,
    attachmentRoot: null,
    attachmentBlobs: (db) => createSqliteBlobMap(db),
    pdfExtractor: null,
    planner: () => planner!.capability(),
    environmentDefault: PHONE_ENVIRONMENT,
    systemFacts: parts.systemFacts,
  });

  // The event fan-out, as main.ts's: a streamed delta waits briefly for its neighbours and never arrives before its chat's copy.
  const core = bindCore(engine, (event) => emit({ kind: "chat", event }), parts.coalesceMs);
  const { chatHandler, changes: coalescer } = core;
  const firstSettle = accounts.settle().catch(() => {});

  const bridge: PhoneBridge = {
    listChatSummaries: core.chat.listChatSummaries,
    layout: core.chat.layout,
    chatPreviews: core.chat.chatPreviews,
    createChat: core.chat.createChat,
    getChat: core.chat.getChat,
    renameChat: core.chat.renameChat,
    deleteChat: core.chat.deleteChat,
    scheduleChatDelete: core.chat.scheduleChatDelete,
    undoChatDelete: core.chat.undoChatDelete,
    moveChat: core.chat.moveChat,
    markChatUsed: core.chat.markChatUsed,
    saveDraft: core.chat.saveDraft,
    saveDraftRefs: core.chat.saveDraftRefs,
    setPreferredRoute: core.chat.setPreferredRoute,
    setPreferredEffort: core.chat.setPreferredEffort,
    toolActivity: core.chat.toolActivity,
    toolDetail: core.chat.toolDetail,
    createFolder: core.chat.createFolder,
    renameFolder: core.chat.renameFolder,
    removeFolder: core.chat.removeFolder,
    restoreFolder: core.chat.restoreFolder,
    moveFolder: core.chat.moveFolder,
    send: core.chat.send,
    stopReply: core.chat.stopReply,
    sendQueuedNow: core.chat.sendQueuedNow,
    undoSendQueuedNow: core.chat.undoSendQueuedNow,
    editQueued: core.chat.editQueued,
    holdQueued: core.chat.holdQueued,
    removeQueued: core.chat.removeQueued,
    restoreQueued: core.chat.restoreQueued,
    resumeQueue: core.chat.resumeQueue,
    answerDecision: core.chat.answerDecision,
    removeAttachment: core.chat.removeAttachment,
    getSettings: core.chat.getSettings,
    setSetting: core.chat.setSetting,
    addAttachmentBytes: async (chatId, payload) => {
      const id = assertValidId(chatId, "chatId");
      const { filename, bytes, mimeTypeHint } = validateBytes(payload);
      return engine.addDraftAttachment(id, {
        filename,
        bytes,
        ...(mimeTypeHint ? { mimeTypeHint } : {}),
      });
    },
    previewAttachment: async (chatId, attachmentId, mode) => {
      const valid = validatePreviewArgs(chatId, attachmentId, mode);
      const preview = engine.readAttachmentPreview(valid.chatId, valid.attachmentId);
      let bytes: Uint8Array | undefined =
        preview.summary.kind === "image" && preview.bytes
          ? new Uint8Array(preview.bytes)
          : undefined;
      let mimeType = preview.summary.mimeType;
      // A thumb is a small copy (the transcript draws a 112 px box), so opening a chat does not pull each picture's full bytes through
      // the page's relay. Where nothing can make one (no converter, or it gives up) the full picture is what is sent.
      if (valid.mode === "thumb" && bytes && parts.convert) {
        const small = await parts
          .convert({ bytes, mimeType, to: "image/jpeg", quality: 70, maxEdge: THUMB_EDGE })
          .catch(() => null);
        if (small && small.byteLength < bytes.byteLength) {
          bytes = small;
          mimeType = "image/jpeg";
        }
      }
      return {
        summary: preview.summary,
        mimeType,
        ...(bytes ? { bytes } : {}),
        ...(preview.text !== undefined ? { text: preview.text } : {}),
      };
    },

    routes: async () => transport.routes(),
    routeCooldowns: async () => transport.cooldowns(),
    providerStatus: async () => {
      const statuses = await providerStatuses({ transport, keyedRouters });
      transport.invalidateRoutes();
      return statuses;
    },
    chatgptAccounts: async () =>
      (await chatgptAccounts.list()).map((a) => ({
        id: a.id,
        name: a.label || a.email || "ChatGPT",
        connected: a.connected,
        inUse: Boolean(a.inUse),
      })),
    useChatGPTAccount: async (profileId, chatId, replyId) => {
      if (!validAccountId(profileId)) throw new Error("Choose an OpenAI account.");
      await chatgptAccounts.useAccount(profileId);
      transport.invalidateRoutes();
      try {
        if (typeof chatId === "string" && typeof replyId === "string")
          engine.sendAgain(chatId, replyId);
      } finally {
        void engine.accountChanged();
      }
    },
    signInProvider: async (provider, profileId) => {
      // Claude and Google plans need the Mac (docs/mobile-step-3-plan.md, decision 7).
      if (provider !== "codex") throw new Error("Unknown subscription provider.");
      if (profileId !== undefined && !validAccountId(profileId))
        throw new Error("Invalid account.");
      return trackSignIn(
        "codex",
        () => subscriptionAuth.cancelSignIns(),
        () => transport.signIn(subscriptionAuth, provider, profileId),
      );
    },
    cancelSignIn: async (provider) => {
      if (typeof provider !== "string" || !SIGN_IN_PROVIDERS.includes(provider))
        throw new Error("Unknown subscription provider.");
      // Whichever sign-in waits, whichever provider the page names: one runs at a time, so a page that was left and come back to frees
      // the next whatever started it. One whose token exchange has begun finishes.
      if (signingIn && !signingIn.exchanging) signingIn.cancel();
    },
    signOutProviderAccount: async (provider, profileId) => {
      if (provider !== "codex" || !validAccountId(profileId))
        throw new Error("Choose a provider account to sign out.");
      await chatgptAccounts.removeAccount(profileId);
      transport.forgetAccount(provider, profileId);
    },
    saveProviderKey: async (provider, input) => {
      if (typeof provider !== "string" || !routerProviders.has(provider))
        throw new Error("Unknown API key provider.");
      const key = typeof input === "string" ? input.trim() : "";
      if (!/^[!-~]{1,1024}$/.test(key)) throw new Error("Enter a valid API key.");
      await keyedRouters.validateKey(provider, key);
      await routerKeys.setKey(provider, key);
      transport.invalidateRoutes();
    },
    removeProviderKey: async (provider) => {
      if (typeof provider !== "string" || !routerProviders.has(provider))
        throw new Error("Unknown API key provider.");
      await routerKeys.removeKey(provider);
      transport.invalidateRoutes();
    },

    eraseAll: async () => {
      // A reply that runs refuses the erase before anything is touched, a waiting sign-in included.
      if (engine.hasActiveRuns())
        throw new Error("A reply is still running. Stop it first, then erase.");
      // Whatever else the person is doing ends first: a sign-in's tokens could land after the keychain is cleared.
      erasing = true;
      if (signingIn) {
        signingIn.cancel();
        await signingIn.done;
      }
      try {
        await close();
      } catch (error) {
        // Refused: nothing was erased, so the keychain is written to again.
        erasing = false;
        if (!/active/.test(String((error as Error)?.message))) throw error;
        throw new Error("A reply is still running. Stop it first, then erase.");
      }
      await eraseSecrets();
      await parts.eraseDatabase?.(parts.dbPath);
    },

    toolPlugins: async () => toolPluginsView(engine, toolKeys),
    chooseToolPlugin: async (family, key) => {
      engine.setSetting(`tool.${family}`, key);
    },
    saveToolSecret: async (id, value) =>
      toolKeys.setKey(id, typeof value === "string" ? value.trim() : ""),
    removeToolSecret: async (id) => toolKeys.removeKey(id),

    // The Planner's reads and the Undo on a change card. Not `planner.open` (it makes the Planner's own chat, where writes are direct) and
    // not `planner.write` (the user's own writes: a later step).
    planner: {
      card: async (tool, args) => planner!.windowCard(tool, args),
      item: async (key) => planner!.windowItem(key),
      choices: async () => planner!.windowChoices(),
      undo: chatHandler((chatId, callId) => {
        if (typeof chatId !== "string" || typeof callId !== "string")
          throw new Error("Invalid undo");
        return engine.undoPlannerChange(chatId, callId);
      }),
    },
    accounts: {
      list: async () => accounts.overview(),
      connect: async (provider) => {
        if (provider !== "google" && provider !== "microsoft") throw new Error("Unknown provider.");
        const controller = new AbortController();
        return trackSignIn(
          provider,
          () => controller.abort(),
          () => accounts.connect(provider, controller.signal),
        );
      },
      disconnect: async (id) => accounts.disconnect(id),
      setDefault: async (id) => accounts.pick(id),
      setDefaultProvider: async (provider) => accounts.pickProvider(provider),
    },
  };

  const eraseSecrets = async (): Promise<void> => {
    // The raw keychain: the guarded one refuses writes once Erase has begun, and removing an account rewrites the index.
    await eraseAccountTokens(parts.secrets);
    for (const provider of routerProviders) await routerKeys.removeKey(provider);
    for (const id of toolSecretIds) await toolKeys.removeKey(id);
    await files.erase();
  };
  const close = async (): Promise<void> => {
    // The accounts' first read of the settings ends before the database closes under it.
    await firstSettle;
    await Promise.all(changing);
    const closing = engine.close(); // refuses while a reply runs, before anything else is undone
    coalescer.dispose();
    persistFiles(undefined);
    await closing;
    release();
  };

  return {
    bridge,
    engine,
    transport,
    snapshot: core.snapshot,
    /** Changes the screens draw from: a chat's events, the Planner, the accounts. */
    onChange(listener: (change: PhoneChange) => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Everything this host keeps in the keychain: account tokens, router and tool keys, ChatGPT's files. Chats stay. */
    eraseSecrets,
    close,
  };
}

export type PhoneHost = Awaited<ReturnType<typeof createPhoneHost>>;

/** `addAttachmentBytes`'s payload: what arrives through the page is a Uint8Array (never a Node Buffer). */
function validateBytes(payload: unknown): {
  filename: string;
  bytes: Uint8Array;
  mimeTypeHint?: string;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new Error("Invalid attachment payload.");
  const { filename, bytes, mimeTypeHint } = payload as Record<string, unknown>;
  if (typeof filename !== "string" || filename.trim().length === 0 || filename.length > 512)
    throw new Error("Invalid attachment filename.");
  const data =
    bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : null;
  if (!data) throw new Error("Attachment bytes must be a Uint8Array or ArrayBuffer.");
  if (data.byteLength <= 0) throw new Error(`Attachment "${filename}" is empty.`);
  // PDFs need the Mac's extractor (docs/mobile-step-3-plan.md, decision 6): they are said to be not here, not accepted and then unread.
  if (/\.pdf$/i.test(filename) || String.fromCharCode(...data.subarray(0, 5)) === "%PDF-")
    throw new Error(`"${filename}" is a PDF, which is not on this phone yet.`);
  if (data.byteLength > 25 * 1024 * 1024)
    throw new Error(`Attachment "${filename}" exceeds the 25 MB upload limit.`);
  if (mimeTypeHint !== undefined && (typeof mimeTypeHint !== "string" || mimeTypeHint.length > 256))
    throw new Error("Invalid attachment mimeTypeHint.");
  return { filename, bytes: data, ...(mimeTypeHint !== undefined ? { mimeTypeHint } : {}) };
}
