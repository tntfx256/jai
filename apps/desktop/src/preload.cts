// The sandboxed preload is bundled into one CommonJS script with Electron as its only runtime require.
import { officialDesktopEvents, officialDesktopMethod } from "@jai/chat-state/desktop-session";
import {
  createOrderedClient,
  type OfficialChatSnapshot,
  type SessionAnswer,
  type SessionHello,
  type SessionSnapshot,
} from "@jai/chat-state/ordered-session";
const { contextBridge, ipcRenderer: raw } = require("electron") as typeof import("electron");
type DomainEvent = { channel: string; payload: unknown };
type Listener = (event: any, ...args: any[]) => void;
const listeners = new Map<string, Set<Listener>>();
const ordered = createOrderedClient<DomainEvent, OfficialChatSnapshot>({
  open: (version) => raw.invoke("jai:core-hello", version) as Promise<SessionAnswer<SessionHello>>,
  invoke: (sessionId, method, args) => raw.invoke(method, sessionId, ...args),
  readSnapshot: (sessionId, ids) =>
    raw.invoke("jai:core-snapshot", sessionId, ids) as Promise<
      SessionAnswer<SessionSnapshot<OfficialChatSnapshot>>
    >,
});
raw.on("jai:core-event", (_event, envelope) => ordered.receive(envelope));
function deliver({ channel, payload }: DomainEvent) {
  const subscribed = Array.from(listeners.get(channel) ?? []);
  for (const listener of subscribed) listener(undefined, payload);
}
ordered.onChange(deliver);
const ipcRenderer = {
  invoke: (channel: string, ...args: any[]): Promise<any> =>
    officialDesktopMethod(channel) ? ordered.call(channel, args) : raw.invoke(channel, ...args),
  on(channel: string, listener: Listener) {
    if (!officialDesktopEvents.has(channel)) return raw.on(channel, listener);
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel)!.add(listener);
  },
  removeListener(channel: string, listener: Listener) {
    if (!officialDesktopEvents.has(channel)) return raw.removeListener(channel, listener);
    listeners.get(channel)?.delete(listener);
  },
  send: raw.send.bind(raw),
  sendSync: (channel: string, ...args: any[]) => raw.sendSync(channel, ...args),
};
contextBridge.exposeInMainWorld("jai", {
  marketplace: {
    readiness: () => ipcRenderer.invoke("jai:marketplace-readiness"),
    onChange: (callback: (update?: unknown) => void) => {
      const listener = (_event: unknown, update?: unknown) => callback(update);
      ipcRenderer.on("jai:marketplace-changed", listener);
      return () => ipcRenderer.removeListener("jai:marketplace-changed", listener);
    },
    list: () => ipcRenderer.invoke("jai:marketplace-list"),
    refresh: (manual?: boolean) => ipcRenderer.invoke("jai:marketplace-refresh", manual),
    prepare: (entry: unknown) => ipcRenderer.invoke("jai:marketplace-prepare", entry),
    local: (request: unknown) => ipcRenderer.invoke("jai:marketplace-local", request),
    lifecycle: (request: unknown) => ipcRenderer.invoke("jai:marketplace-lifecycle", request),
    approve: (token: string) => ipcRenderer.invoke("jai:marketplace-approve", token),
    cancel: (token?: string) => ipcRenderer.invoke("jai:marketplace-cancel", token),
    intent: () => ipcRenderer.invoke("jai:marketplace-intent"),
    intentClosed: (requestId: string) =>
      ipcRenderer.invoke("jai:marketplace-intent-closed", requestId),
    modelSetting: (request: unknown) =>
      ipcRenderer.invoke("jai:marketplace-model-setting", request),
    choice: (request: unknown) => ipcRenderer.invoke("jai:marketplace-choice", request),
    developerLog: (request: unknown) =>
      ipcRenderer.invoke("jai:marketplace-developer-log", request),
    settings: (lineage: string) => ipcRenderer.invoke("jai:marketplace-settings", lineage),
    account: (request: unknown) => ipcRenderer.invoke("jai:marketplace-account", request),
    setting: (request: unknown) => ipcRenderer.invoke("jai:marketplace-setting", request),
    discoverySettings: (request: unknown) =>
      ipcRenderer.invoke("jai:marketplace-discovery-settings", request),
    discoveryChange: (request: unknown) =>
      ipcRenderer.invoke("jai:marketplace-discovery-change", request),
  },
  recoverCore: async (ids: string[], apply: (snapshot: OfficialChatSnapshot) => void) => {
    await ordered.recover(ids, apply);
    // These views keep their own caches and re-read on an invalidation.
    deliver({ channel: "jai:accounts-change", payload: {} });
    deliver({ channel: "jai:planner-change", payload: undefined });
    deliver({ channel: "jai:schedules-change", payload: { type: "accounts", scheduleId: null } });
    for (const id of ids) deliver({ channel: "jai:jobs-change", payload: id });
    if (listeners.has("jai:settings-changed")) {
      void ordered
        .call("jai:settings", [])
        .then((settings) => deliver({ channel: "jai:settings-changed", payload: settings }))
        .catch(() => {});
    }
  },
  onCoreRecovery: (callback: () => void) => ordered.onRecovery(callback),
  windowSurface: () => ipcRenderer.invoke("jai:window-surface"),
  windowTheme: (value: unknown) => ipcRenderer.invoke("jai:window-theme", value),
  themeRead: () => ipcRenderer.sendSync("jai:theme-read"),
  themeWrite: (next: unknown, revision: string) =>
    ipcRenderer.invoke("jai:theme-write", next, revision),
  themePick: () => ipcRenderer.invoke("jai:theme-pick"),
  onWindowSurface: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("jai:window-surface", listener);
    return () => ipcRenderer.removeListener("jai:window-surface", listener);
  },
  listChats: () => ipcRenderer.invoke("jai:list"),
  listChatSummaries: () => ipcRenderer.invoke("jai:list-summaries"),
  createChat: (title, placement) => ipcRenderer.invoke("jai:create", title, placement),
  getChat: (id) => ipcRenderer.invoke("jai:get", id),
  toolActivity: (id) => ipcRenderer.invoke("jai:tool-activity", id),
  toolDetail: (chatId, callId) => ipcRenderer.invoke("jai:tool-detail", chatId, callId),
  chooseFolder: () => ipcRenderer.invoke("jai:choose-folder"),
  setChatWorkspace: (id, folder) => ipcRenderer.invoke("jai:chat-workspace", id, folder),
  renameChat: (id, name) => ipcRenderer.invoke("jai:chat-rename", id, name),
  deleteChat: (id) => ipcRenderer.invoke("jai:chat-delete", id),
  scheduleChatDelete: (id) => ipcRenderer.invoke("jai:chat-delete-schedule", id),
  undoChatDelete: (id) => ipcRenderer.invoke("jai:chat-delete-undo", id),
  onUndo: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("jai:undo", listener);
    return () => ipcRenderer.removeListener("jai:undo", listener);
  },
  listAgents: (id) => ipcRenderer.invoke("jai:agents", id),
  listJobs: (chatId) => ipcRenderer.invoke("jai:jobs", chatId),
  jobOutput: (chatId, jobId) => ipcRenderer.invoke("jai:job-output", chatId, jobId),
  stopJob: (chatId, jobId) => ipcRenderer.invoke("jai:stop-job", chatId, jobId),
  archiveJob: (chatId, jobId) => ipcRenderer.invoke("jai:archive-job", chatId, jobId),
  onJobs: (callback) => {
    const listener = (_event, chatId) => callback(chatId);
    ipcRenderer.on("jai:jobs-change", listener);
    return () => ipcRenderer.removeListener("jai:jobs-change", listener);
  },
  stopAgent: (id) => ipcRenderer.invoke("jai:stop-agent", id),
  archiveAgent: (id) => ipcRenderer.invoke("jai:archive-agent", id),
  stopTurn: (id) => ipcRenderer.invoke("jai:stop-turn", id),
  stopReply: (id, replyId) => ipcRenderer.invoke("jai:stop-reply", id, replyId),
  sendQueuedNow: (id, eventId) => ipcRenderer.invoke("jai:queue-send-now", id, eventId),
  undoSendQueuedNow: (id, eventId) => ipcRenderer.invoke("jai:queue-undo-send-now", id, eventId),
  editQueued: (id, eventId, text) => ipcRenderer.invoke("jai:queue-edit", id, eventId, text),
  holdQueued: (id, eventId, held) => ipcRenderer.invoke("jai:queue-hold", id, eventId, held),
  removeQueued: (id, eventId) => ipcRenderer.invoke("jai:queue-remove", id, eventId),
  restoreQueued: (id, eventId) => ipcRenderer.invoke("jai:queue-restore", id, eventId),
  resumeQueue: (id) => ipcRenderer.invoke("jai:queue-resume", id),
  resumeInbox: (id) => ipcRenderer.invoke("jai:resume-inbox", id),
  markChatUsed: (id) => ipcRenderer.invoke("jai:mark-chat-used", id),
  saveDraft: (id, text) => ipcRenderer.invoke("jai:draft", id, text),
  saveDraftRefs: (id, refs) => ipcRenderer.invoke("jai:draft-refs", id, refs),
  listSkills: (id) => ipcRenderer.invoke("jai:skills", id),
  setPreferredRoute: (id, route) => ipcRenderer.invoke("jai:preferred-route", id, route),
  setPreferredEffort: (id, effort) => ipcRenderer.invoke("jai:preferred-effort", id, effort),
  send: (id, text, preferred, options) =>
    ipcRenderer.invoke("jai:send", id, text, preferred, options),
  pickAttachments: (chatId) => ipcRenderer.invoke("jai:attachment-pick", chatId),
  addAttachmentBytes: (chatId, payload) =>
    ipcRenderer.invoke("jai:attachment-add-bytes", chatId, payload),
  removeAttachment: (chatId, attachmentId) =>
    ipcRenderer.invoke("jai:attachment-remove", chatId, attachmentId),
  previewAttachment: (chatId, attachmentId, mode) =>
    ipcRenderer.invoke("jai:attachment-preview", chatId, attachmentId, mode),
  routes: () => ipcRenderer.invoke("jai:routes"),
  routeCooldowns: () => ipcRenderer.invoke("jai:route-cooldowns"),
  layout: () => ipcRenderer.invoke("jai:layout"),
  chatRepo: (chatId) => ipcRenderer.invoke("jai:chat-repo", chatId),
  githubRefStatus: (refs) => ipcRenderer.invoke("jai:github-ref-status", refs),
  githubRefCard: (ref) => ipcRenderer.invoke("jai:github-ref-card", ref),
  openLink: (href) => ipcRenderer.invoke("jai:open-link", href),
  linkBrowsers: () => ipcRenderer.invoke("jai:link-browsers"),
  openLinkWith: (href, browser) => ipcRenderer.invoke("jai:open-link-with", href, browser),
  pathStatus: (chatId, paths) => ipcRenderer.invoke("jai:path-status", chatId, paths),
  openPath: (chatId, target) => ipcRenderer.invoke("jai:open-path", chatId, target),
  revealPath: (chatId, target) => ipcRenderer.invoke("jai:reveal-path", chatId, target),
  locatePath: (viewChatId, chatId, target) =>
    ipcRenderer.invoke("jai:locate-path", viewChatId, chatId, target),
  pathApps: (chatId, target) => ipcRenderer.invoke("jai:path-apps", chatId, target),
  openPathWith: (chatId, target, app) =>
    ipcRenderer.invoke("jai:open-path-with", chatId, target, app),
  readFilePath: (absolute, chatId, interactive) =>
    ipcRenderer.invoke("jai:files-read-path", absolute, chatId, interactive),
  notify: (notice) => ipcRenderer.invoke("jai:notify", notice),
  notifyClear: (key) => ipcRenderer.invoke("jai:notify-clear", key),
  onNotificationOpen: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("jai:notification-open", listener);
    return () => ipcRenderer.removeListener("jai:notification-open", listener);
  },
  htmlPage: (chatId, target) => ipcRenderer.invoke("jai:files-html", chatId, target),
  fileAction: (request) => ipcRenderer.invoke("jai:file-action", request),
  listFiles: (chatId, relative) => ipcRenderer.invoke("jai:files-list", chatId, relative),
  readFile: (chatId, relative) => ipcRenderer.invoke("jai:files-read", chatId, relative),
  fileStamp: (chatId, relative) => ipcRenderer.invoke("jai:files-stamp", chatId, relative),
  fileStampPath: (absolute, chatId) => ipcRenderer.invoke("jai:files-stamp-path", absolute, chatId),
  searchFiles: (chatId, query) => ipcRenderer.invoke("jai:files-search", chatId, query),
  gitStatus: (chatId, options) => ipcRenderer.invoke("jai:files-git-status", chatId, options),
  cancelGitStatus: (chatId) => ipcRenderer.invoke("jai:files-git-cancel", chatId),
  pdfAsset: (kind, name) => ipcRenderer.invoke("jai:files-pdf-asset", kind, name),
  termOpen: (chatId, size) => ipcRenderer.invoke("jai:term-open", chatId, size),
  termWrite: (id, data) => ipcRenderer.invoke("jai:term-write", id, data),
  termResize: (id, cols, rows) => ipcRenderer.invoke("jai:term-resize", id, cols, rows),
  termAck: (id, chars) => ipcRenderer.invoke("jai:term-ack", id, chars),
  termRestart: (id) => ipcRenderer.invoke("jai:term-restart", id),
  termClose: (id) => ipcRenderer.invoke("jai:term-close", id),
  onTermData: (listener) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("jai:term-data", handler);
    return () => ipcRenderer.removeListener("jai:term-data", handler);
  },
  onTermExit: (listener) => {
    const handler = (_event: unknown, payload: unknown) => listener(payload);
    ipcRenderer.on("jai:term-exit", handler);
    return () => ipcRenderer.removeListener("jai:term-exit", handler);
  },
  answerDecision: (id, option) => ipcRenderer.invoke("jai:decision-answer", id, option),
  createFolder: (name, parentId, folder) =>
    ipcRenderer.invoke("jai:folder-create", name, parentId, folder),
  renameFolder: (id, name) => ipcRenderer.invoke("jai:folder-rename", id, name),
  removeFolder: (id) => ipcRenderer.invoke("jai:folder-remove", id),
  restoreFolder: (id) => ipcRenderer.invoke("jai:folder-restore", id),
  moveFolder: (id, before, parentId) => ipcRenderer.invoke("jai:folder-move", id, before, parentId),
  setFolderWorkspace: (id, folder) => ipcRenderer.invoke("jai:folder-workspace", id, folder),
  folderWorksIn: (id) => ipcRenderer.invoke("jai:folder-works-in", id),
  chatWorkspace: (id) => ipcRenderer.invoke("jai:chat-works-in", id),
  moveChat: (id, folderId, before) => ipcRenderer.invoke("jai:chat-move", id, folderId, before),
  providerStatus: () => ipcRenderer.invoke("jai:provider-status"),
  chatgptAccounts: () => ipcRenderer.invoke("jai:chatgpt-accounts"),
  useChatGPTAccount: (profileId, chatId, replyId) =>
    ipcRenderer.invoke("jai:chatgpt-use-account", profileId, chatId, replyId),
  toolPlugins: () => ipcRenderer.invoke("jai:tool-plugins"),
  chooseToolPlugin: (family, key) => ipcRenderer.invoke("jai:tool-plugin-choose", family, key),
  saveToolSecret: (id, value) => ipcRenderer.invoke("jai:tool-secret-save", id, value),
  removeToolSecret: (id) => ipcRenderer.invoke("jai:tool-secret-remove", id),
  signInProvider: (provider, profileId) =>
    ipcRenderer.invoke("jai:provider-sign-in", provider, profileId),
  signOutProviderAccount: (provider, profileId) =>
    ipcRenderer.invoke("jai:provider-sign-out", provider, profileId),
  saveProviderKey: (provider, key) => ipcRenderer.invoke("jai:provider-save-key", provider, key),
  removeProviderKey: (provider) => ipcRenderer.invoke("jai:provider-remove-key", provider),
  getSettings: () => ipcRenderer.invoke("jai:settings"),
  // Ghost mode: whether ⇧⌘J is held for every app, and the pushes when a setting changes elsewhere or Settings is asked for from the menu bar.
  ghostStatus: () => ipcRenderer.invoke("jai:ghost-status"),
  onSettingsChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("jai:settings-changed", listener);
    return () => ipcRenderer.removeListener("jai:settings-changed", listener);
  },
  onGhostStatus: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("jai:ghost-status", listener);
    return () => ipcRenderer.removeListener("jai:ghost-status", listener);
  },
  onPausedNotice: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("jai:notice-paused", listener);
    return () => ipcRenderer.removeListener("jai:notice-paused", listener);
  },
  onNoticeCleared: (callback) => {
    const listener = (_event, key) => callback(key);
    ipcRenderer.on("jai:notice-cleared", listener);
    return () => ipcRenderer.removeListener("jai:notice-cleared", listener);
  },
  onOpenSettings: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("jai:open-settings", listener);
    return () => ipcRenderer.removeListener("jai:open-settings", listener);
  },
  // Settings > Plugins > Logger, and Show Logs in Finder (the whole folder, or a chat's with its id).
  loggerStatus: () => ipcRenderer.invoke("jai:logger-status"),
  logsOverCaps: (caps) => ipcRenderer.invoke("jai:logs-over-caps", caps),
  chatHasLogs: (chatId) => ipcRenderer.invoke("jai:chat-has-logs", chatId),
  showLogs: (chatId) => ipcRenderer.invoke("jai:show-logs", chatId ?? null),
  instructionsStatus: () => ipcRenderer.invoke("jai:instructions-status"),
  // Settings > Prompt: the fields sent with messages, what each says now, and the person's own instructions.
  promptStatus: () => ipcRenderer.invoke("jai:prompt-status"),
  skillsStatus: () => ipcRenderer.invoke("jai:skills-status"),
  routerStatus: () => ipcRenderer.invoke("jai:router-status"),
  contextStatus: () => ipcRenderer.invoke("jai:context-status"),
  memoryStatus: () => ipcRenderer.invoke("jai:memory-status"),
  setSetting: (key, value) => ipcRenderer.invoke("jai:setting-set", key, value),
  // Settings > Permissions: a row is named by id ("fullDisk", "microphone", "screen", "accessibility", "automation") and every answer is a code.
  permissions: {
    status: () => ipcRenderer.invoke("jai:permissions-status"),
    request: (row) => ipcRenderer.invoke("jai:permissions-request", row),
    revoke: (row) => ipcRenderer.invoke("jai:permissions-revoke", row),
    open: (row) => ipcRenderer.invoke("jai:permissions-open", row),
    reopen: () => ipcRenderer.invoke("jai:permissions-reopen"),
  },
  // A picture of the screen (docs/design/fullscreen-overlay.md): main takes it and puts it in the chat as a draft attachment; every answer is a
  // code. `pending` and `attachPending` are the menu bar item's: the picture it took waits in main until the new chat it asks for is there.
  screen: {
    attach: (chatId) => ipcRenderer.invoke("jai:screen-attach", chatId),
    cancel: () => ipcRenderer.invoke("jai:screen-cancel"),
    pending: () => ipcRenderer.invoke("jai:screen-pending"),
    attachPending: (chatId) => ipcRenderer.invoke("jai:screen-attach-pending", chatId),
    onAsk: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("jai:screen-ask", listener);
      return () => ipcRenderer.removeListener("jai:screen-ask", listener);
    },
  },
  // Dictation into the composer (docs/voice-plan.md): main runs the on-device helper; the page sends 16 kHz mono 16-bit PCM it captured.
  dictation: {
    start: () => ipcRenderer.invoke("jai:dictation-start"),
    stop: (sessionId) => ipcRenderer.invoke("jai:dictation-stop", sessionId),
    install: () => ipcRenderer.invoke("jai:dictation-install"),
    cancelInstall: () => ipcRenderer.invoke("jai:dictation-install-cancel"),
    audio: (sessionId, chunk) => ipcRenderer.send("jai:dictation-audio", sessionId, chunk),
    onEvent: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:dictation-event", listener);
      return () => ipcRenderer.removeListener("jai:dictation-event", listener);
    },
  },
  browser: {
    open: (chatId, url) => ipcRenderer.invoke("jai:browser-open", chatId, url),
    // A tab is named by its chat (the one whose pane lists it) and its id, as the main process gave them. `go` with no tab (null) makes one;
    // `close` with none closes every tab of the chat.
    newTab: (chatId) => ipcRenderer.invoke("jai:browser-new", chatId),
    go: (chatId, text, tabId) => ipcRenderer.invoke("jai:browser-go", chatId, text, tabId),
    nav: (chatId, action, tabId) => ipcRenderer.invoke("jai:browser-nav", chatId, action, tabId),
    close: (chatId, tabId) => ipcRenderer.invoke("jai:browser-close", chatId, tabId),
    tabs: () => ipcRenderer.invoke("jai:browser-tabs"),
    icons: () => ipcRenderer.invoke("jai:browser-icons"),
    still: (chatId, tabId) => ipcRenderer.invoke("jai:browser-still", chatId, tabId),
    device: (chatId, tabId, choice) =>
      ipcRenderer.invoke("jai:browser-device", chatId, tabId, choice),
    point: (chatId, tabId, on) => ipcRenderer.invoke("jai:browser-point", chatId, tabId, on),
    pointKey: (chatId, tabId, key) =>
      ipcRenderer.invoke("jai:browser-point-key", chatId, tabId, key),
    menu: (chatId, options, tabId) =>
      ipcRenderer.invoke("jai:browser-menu", chatId, options, tabId),
    // The person's answer to a page's alert or confirm, which the pane showed as a card: which dialog, OK (true) or Cancel, and whether they
    // ticked "Don't allow more dialogs from this page".
    answerDialog: (chatId, tabId, id, accept, stopMore, choice) =>
      choice === undefined
        ? ipcRenderer.invoke("jai:browser-dialog", chatId, tabId, id, accept, stopMore)
        : ipcRenderer.invoke("jai:browser-dialog", chatId, tabId, id, accept, stopMore, choice),
    // The pane's own quiet answer to a dialog whose card it could not draw (an app modal is open over the page): not the person's answer.
    answerDialogQuietly: (chatId, tabId, id) =>
      ipcRenderer.invoke("jai:browser-dialog-quiet", chatId, tabId, id),
    // The address list: rows for what is typed (an address, a title, and the ranges that matched), and one address forgotten.
    history: {
      search: (query) => ipcRenderer.invoke("jai:history-search", query),
      remove: (url) => ipcRenderer.invoke("jai:history-remove", url),
    },
    // The Chrome cookie import: every answer is an object with `ok`, and holds sites, counts and codes, never a cookie's name or value.
    cookies: {
      sources: () => ipcRenderer.invoke("jai:cookies-sources"),
      scan: (source, profile) => ipcRenderer.invoke("jai:cookies-scan", source, profile),
      // `guided`: the Keychain guidance was shown for this import. Without it, an import that needs the key is not run.
      import: (source, profile, guided) =>
        ipcRenderer.invoke("jai:cookies-import", source, profile, guided),
      cancel: () => ipcRenderer.invoke("jai:cookies-cancel"),
      // How far an import has got: the Keychain is being asked, or the site it is on. Returns what stops the listening.
      onProgress: (callback) => {
        const listener = (_event, data) => callback(data);
        ipcRenderer.on("jai:cookies-progress", listener);
        return () => ipcRenderer.removeListener("jai:cookies-progress", listener);
      },
    },
    viewport: (payload) => ipcRenderer.send("jai:browser-viewport", payload),
    onEvent: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:browser-event", listener);
      return () => ipcRenderer.removeListener("jai:browser-event", listener);
    },
    onCommand: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:browser-command", listener);
      return () => ipcRenderer.removeListener("jai:browser-command", listener);
    },
    onKey: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:browser-key", listener);
      return () => ipcRenderer.removeListener("jai:browser-key", listener);
    },
  },
  onChange: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("jai:change", listener);
    return () => ipcRenderer.removeListener("jai:change", listener);
  },
  // Schedules (docs/design/schedules.md).
  schedules: {
    list: () => ipcRenderer.invoke("jai:schedules"),
    get: (id) => ipcRenderer.invoke("jai:schedule", id),
    ofChat: (chatId) => ipcRenderer.invoke("jai:schedule-of-chat", chatId),
    chat: (id) => ipcRenderer.invoke("jai:schedule-chat", id),
    create: (input) => ipcRenderer.invoke("jai:schedule-create", input),
    update: (id, patch) => ipcRenderer.invoke("jai:schedule-update", id, patch),
    enable: (id, enabled) => ipcRenderer.invoke("jai:schedule-enable", id, enabled),
    remove: (id) => ipcRenderer.invoke("jai:schedule-delete", id),
    runNow: (id, again) => ipcRenderer.invoke("jai:schedule-run-now", id, again),
    runNowMail: (id) => ipcRenderer.invoke("jai:schedule-run-now-mail", id),
    stopRun: (runId) => ipcRenderer.invoke("jai:schedule-stop-run", runId),
    removeRun: (runId) => ipcRenderer.invoke("jai:schedule-delete-run", runId),
    seen: () => ipcRenderer.invoke("jai:schedules-seen"),
    allowWake: () => ipcRenderer.invoke("jai:schedules-wake-allow"),
    wakeStatus: () => ipcRenderer.invoke("jai:schedules-wake-status"),
    wakeOff: () => ipcRenderer.invoke("jai:schedules-wake-off"),
    openLoginItems: () => ipcRenderer.invoke("jai:schedules-wake-settings"),
    loginItem: () => ipcRenderer.invoke("jai:login-item"),
    setLoginItem: (open) => ipcRenderer.invoke("jai:login-item-set", open),
    onChange: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:schedules-change", listener);
      return () => ipcRenderer.removeListener("jai:schedules-change", listener);
    },
  },
  // The Planner's chat (docs/design/planner.md): its cards are drawn from the main process's store of what the accounts last said.
  planner: {
    open: () => ipcRenderer.invoke("jai:planner-open"),
    card: (tool, args, freshTodos) =>
      ipcRenderer.invoke("jai:planner-card", tool, args, freshTodos),
    write: (tool, args) => ipcRenderer.invoke("jai:planner-write", tool, args),
    item: (key) => ipcRenderer.invoke("jai:planner-item", key),
    choices: () => ipcRenderer.invoke("jai:planner-choices"),
    undo: (chatId, callId) => ipcRenderer.invoke("jai:planner-undo", chatId, callId),
    onChange: (callback) => {
      const listener = () => callback();
      ipcRenderer.on("jai:planner-change", listener);
      return () => ipcRenderer.removeListener("jai:planner-change", listener);
    },
  },
  // Settings > Accounts: the Google and Microsoft accounts (docs/design/planner.md).
  reminders: {
    overview: () => ipcRenderer.invoke("jai:reminders-overview"),
    connect: () => ipcRenderer.invoke("jai:reminders-connect"),
    disconnect: () => ipcRenderer.invoke("jai:reminders-disconnect"),
    setList: (id, on) => ipcRenderer.invoke("jai:reminders-list", id, on),
  },
  accounts: {
    list: () => ipcRenderer.invoke("jai:accounts-list"),
    connect: (provider) => ipcRenderer.invoke("jai:accounts-connect", provider),
    disconnect: (id) => ipcRenderer.invoke("jai:accounts-disconnect", id),
    setDefault: (id) => ipcRenderer.invoke("jai:accounts-default", id),
    setDefaultProvider: (provider) => ipcRenderer.invoke("jai:accounts-default-provider", provider),
    onChange: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on("jai:accounts-change", listener);
      return () => ipcRenderer.removeListener("jai:accounts-change", listener);
    },
  },
});
