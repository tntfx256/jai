import {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  Tray,
  clipboard,
  desktopCapturer,
  globalShortcut,
  ipcMain as electronIpcMain,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  protocol,
  safeStorage,
  session,
  shell,
  dialog,
  powerMonitor,
  powerSaveBlocker,
  screen,
  systemPreferences,
} from "electron";
import { sourceNames } from "@jai/plugin-api/marketplace";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createWindowSurface,
  isWindowTheme,
  supportsWindowSurface,
  windowBackgroundColor,
  windowSurfaceFor,
} from "./window-surface.ts";
import { createSystemNotifications } from "./system-notifications.ts";
import { checksForUpdates, createUpdateCheck } from "./update-check.ts";
import { protectIpc, trustedRenderer } from "./trusted-ipc.ts";
import { createThemeStore } from "./theme-store.ts";
import {
  activeTheme,
  emptyThemeStore,
  resolveTheme,
  THEME_MAX_BYTES,
  type ThemeStoreSnapshot,
} from "@tntfx/jai-theme";
import { createShellPermissions } from "./shell-permissions.ts";
import { createGhostShortcut, singleToggle } from "./ghost-shortcut.ts";
import { createGhostTray } from "./ghost-tray.ts";
import { createGhostHud } from "./ghost-hud.ts";
import { createScreenCapture } from "./screen-capture.ts";
import { createScreenIpc, registerScreenIpc } from "./screen-ipc.ts";
import { countWork, createQuitGuard } from "./quit-guard.ts";
import { createHtmlPreviews, previewPartition, previewPrivileges } from "./html-preview.ts";
import {
  createLocalPages,
  localKey,
  localPartition,
  localPrivileges,
  type LocalSession,
} from "./browser-local.ts";
import { homedir, release, tmpdir, totalmem } from "node:os";
import { constants, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { createOrderedHost, sessionError } from "@jai/chat-state/ordered-session";
import { officialDesktopEvents } from "@jai/chat-state/desktop-session";
import {
  appendFile,
  copyFile,
  lstat,
  mkdtemp,
  open,
  opendir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { DeltaCoalescer } from "@jai/chat-state/delta-coalescer";
import { createGitHubRefs } from "./github-refs.ts";
import { createOpenTargets } from "./open-targets.ts";
import {
  browserPartition,
  createBrowserManager,
  viewMemoryLimit,
  watchMainPage,
  type BrowserManager,
  type SessionLike,
} from "./browser.ts";
import {
  appKeyboard,
  createViewHost,
  engineBrowserOptions,
  processBytes,
  rootChatOf,
  watchWindow,
  windowOnScreen,
} from "./browser-host.ts";
import { openFilesSheet } from "./browser-chooser.ts";
import { createIcons } from "./browser-favicon.ts";
import { quietAnswer } from "./browser-dialogs.ts";
import { createExists, createStat, createXattr } from "./browser-downloads.ts";
import {
  cookieProgressForWindow,
  createBrowserIpc,
  isTrustedSender,
  registerBrowserIpc,
} from "./browser-ipc.ts";
import { createFileActions } from "./file-actions.ts";
import { bindPdfWorker, createFiles, createPdfAssets, registerFilesIpc } from "./files-ipc.ts";
import { createTerminalPermissions, createTerminals, registerTerminalIpc } from "./terminal-ipc.ts";
import { loadNodePty, ttyPids } from "./terminal-pty.ts";
import { createBundleIdReader, createPermissions } from "./permissions.ts";
import { createPermissionsIpc, registerPermissionsIpc } from "./permissions-ipc.ts";
import { installMediaPermission } from "./media-permission.ts";
import { createDictation, registerDictationIpc } from "./speech.ts";
import { SpeechHelper } from "@jai/engine/speech-helper";
import { createBrowserHistory, type BrowserHistory } from "./browser-history.ts";
import { createChromeCookies } from "./chrome-cookies.ts";
import { createFileExists } from "./chrome-profiles.ts";
import { createCookieImport, type CookieImport, type ImportCookies } from "./cookie-import.ts";
import { createSecurityRunner } from "./keychain-runner.ts";
import { buildMenuTemplate, menuState, type BrowserCommand } from "./app-menu.ts";
import {
  ATTACHMENT_DIALOG_FILTERS,
  assertValidId,
  createAttachmentIpcHandlers,
} from "./attachment-ipc.ts";
import {
  createAccountTokenStore,
  createGoogleTokenStore,
  createRouterKeyStore,
  createToolKeyStore,
} from "./router-key-store.ts";
import { createSchedulesHost } from "./schedules-host.ts";
import { createMacWake } from "./mac-wake.ts";
import type { createPlanner } from "@jai/accounts/planner";
import { registerPlanner } from "./planner-ipc.ts";
import { createReminders, helperRunner, resetReminders } from "./reminders.ts";
import { macZone, today } from "@jai/engine/zoned-time";
import { googleClient, microsoftClient } from "./oauth-clients.ts";
import { providerStatuses, type ProviderStatus } from "@jai/engine/provider-status";
import type { ProviderAccountSummary } from "@jai/plugin-api/contracts";
import { toolPluginsView } from "@jai/engine/tool-plugins-view";
import { prepareDataPaths } from "./data-paths.ts";
import { ownProfile } from "./profile-ownership.ts";
import { showStartFailure } from "./start-failure.ts";
import { createPathPermissions } from "./path-permissions.ts";
import { instructionsStatusFor } from "./instructions-status.ts";
import { installToolPlugins } from "./tool-plugins.ts";
import { readMarketplaceConfig } from "./marketplace-config.ts";
import { startInstalledDesktop } from "./start-installed-desktop.ts";
import { InstallIntents } from "./plugin-install-intents.ts";
import { registerMarketplaceIpc } from "./plugin-marketplace-ipc.ts";
import { bindCore as bindNeutralCore } from "@jai/core-host";
import { createHostAccounts } from "@jai/core-host/accounts";
import { createInstalledPlannerHost } from "./installed-planner-host.ts";
import { createWorkspaceKnowledge } from "@jai/engine/workspace-knowledge";
import { systemFacts } from "./system-facts.ts";
import { APP_ENVIRONMENT } from "@jai/plugin-api/environment";
import { recoverMainPage, stoppedPage } from "./main-page-recovery.ts";
import type { ChatEngine } from "@jai/engine";
import type { Transport } from "@jai/providers";
import type { createSubscriptionAuth } from "@jai/providers/subscription-auth";

type SubscriptionAuth = ReturnType<typeof createSubscriptionAuth>;

const subscriptionProviders = new Set(["codex", "claude", "antigravity"]);
const routerProviders = new Set(["openrouter", "orcarouter"]);
const validAccountId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 256;

function resizeImageThumbnail(
  bytes: Buffer,
  mimeType: string,
): { bytes: Uint8Array; mimeType: string } {
  const img = nativeImage.createFromBuffer(bytes);
  if (img.isEmpty()) return { bytes: new Uint8Array(bytes), mimeType };
  const { width } = img.getSize();
  if (width > 0 && width <= 256 && bytes.byteLength <= 64 * 1024) {
    return { bytes: new Uint8Array(bytes), mimeType };
  }
  const resized = width > 256 ? img.resize({ width: 256, quality: "good" }) : img;
  const hasAlphaChannel =
    mimeType === "image/png" || mimeType === "image/webp" || mimeType === "image/gif";
  if (hasAlphaChannel) {
    const bitmap = resized.toBitmap();
    let hasTransparency = false;
    for (let i = 3; i < bitmap.length; i += 4) {
      if (bitmap[i] < 255) {
        hasTransparency = true;
        break;
      }
    }
    const png = resized.toPNG();
    if (hasTransparency || png.byteLength <= 32 * 1024) {
      return { bytes: new Uint8Array(png), mimeType: "image/png" };
    }
  }
  return { bytes: new Uint8Array(resized.toJPEG(82)), mimeType: "image/jpeg" };
}
/** `work`, or nothing after `ms`: a quit does not wait on a slow job for long. */
function withCap(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void work.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
// Set by start() before any IPC handler or window event can use them.
let engine!: ChatEngine,
  subscriptionAuth!: SubscriptionAuth,
  transport!: Transport,
  window!: BrowserWindow;
const orderedHost = createOrderedHost<{ channel: string; payload: unknown }>(
  randomUUID(),
  (event) => {
    if (window && !window.isDestroyed()) window.webContents.send("jai:core-event", event);
  },
);
const publish = (channel: string, payload: unknown = undefined) => {
  if (officialDesktopEvents.has(channel)) orderedHost.publish({ channel, payload });
  else if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
};
const ipcMain = protectIpc(
  electronIpcMain,
  () => window?.webContents,
  pathToFileURL(path.join(import.meta.dirname, "renderer.html")).href,
  orderedHost,
);
let browserManager: BrowserManager | undefined;
let browserHistory: BrowserHistory | undefined;
// Joins the streamed text of a reply into fewer messages to the window (@jai/chat-state/delta-coalescer). Set by start().
let changes: DeltaCoalescer | undefined;
let cookieImport: CookieImport | undefined;
let dictation: ReturnType<typeof createDictation> | undefined;
let files: ReturnType<typeof createFiles> | undefined;
let terminals: ReturnType<typeof createTerminals> | undefined;
let viewHost: ReturnType<typeof createViewHost> | undefined;
/**
 * Whether this is the installed JAI.app, not a run from source (`electron .`, `pnpm start`). `app.isPackaged` can't tell: it is false for
 * both, because the packaged executable is still named Electron (see browser.ts `browserPartition`). `process.defaultApp` is true only
 * when Electron is given the app as an argument.
 */
declare const __JAI_CLEAN_SLATE_PACKAGE__: boolean;
declare const __JAI_SIGNED_FIXTURE__: boolean;
const cleanSlatePackage =
  typeof __JAI_CLEAN_SLATE_PACKAGE__ !== "undefined" && __JAI_CLEAN_SLATE_PACKAGE__;
const installed = process.defaultApp !== true;
const embeddedMarketplace = path.join(app.getAppPath(), "marketplace.json");
const marketplacePath =
  (cleanSlatePackage ? "" : app.commandLine.getSwitchValue("jai-marketplace-config")) ||
  (existsSync(embeddedMarketplace) ? embeddedMarketplace : "");
const installedPluginConfig = marketplacePath
  ? readMarketplaceConfig(marketplacePath, !installed)
  : undefined;
if (cleanSlatePackage && !installedPluginConfig)
  throw new Error("The installed-plugin package requires its public Marketplace configuration.");
const hiddenInstalledFixture =
  Boolean(installedPluginConfig) &&
  (!installed || app.getName().startsWith("jai-fork-")) &&
  app.commandLine.hasSwitch("jai-hidden-test");
const nativeInstallIntents = new InstallIntents();
let installedHost: Awaited<ReturnType<typeof startInstalledDesktop>> | undefined;
let marketplacePoll: ReturnType<typeof setInterval> | undefined;
if (installedPluginConfig) {
  app.on("open-url", (event, url) => {
    event.preventDefault();
    nativeInstallIntents.offer(url);
  });
  for (const argument of process.argv) nativeInstallIntents.offer(argument);
}
if (!installed) {
  const sourceName = `jai-source-${createHash("sha256")
    .update(import.meta.dirname)
    .digest("hex")
    .slice(0, 16)}${installedPluginConfig ? "-installed" : ""}`;
  app.setName(sourceName);
  if (!app.commandLine.hasSwitch("user-data-dir")) {
    const sourceProfile = path.join(app.getPath("appData"), sourceName);
    mkdirSync(sourceProfile, { recursive: true, mode: 0o700 });
    app.setPath("userData", sourceProfile);
  }
}
if (installed && installedPluginConfig && !app.commandLine.hasSwitch("user-data-dir")) {
  const profile = path.join(app.getPath("appData"), `${app.getName()}-installed-v1`);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath("userData", profile);
}
// Set once the app is quitting: until then, closing the window hides it, so schedules keep running (docs/schedules-plan.md).
let appQuitting = false;
// Quit JAI asks when work is running (quit-guard.ts); this is set when it was asked and answered, or when nobody is to be asked (a Mac
// that is shutting down, a reopen that already asked).
let quitConfirmed = false;
/**
 * Puts JAI's window up in front, with the keyboard: from the menu bar icon, from the Dock, Finder or Spotlight (`activate`), from a second launch, and
 * back from a picture of the screen. Asked for from the menu bar icon or a banner while another app is in front, showing a window does not
 * by itself make JAI the active app: it is made one here, or the keyboard would stay in the app behind.
 */
function showWindow() {
  if (hiddenInstalledFixture) return;
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  if (process.platform === "darwin") app.focus({ steal: true });
  window.focus();
}
let schedulesHost: ReturnType<typeof createSchedulesHost> | undefined;
let planner: ReturnType<typeof createPlanner> | undefined;
let quitGuard: ReturnType<typeof createQuitGuard> | undefined;
let updateCheck: ReturnType<typeof createUpdateCheck> | undefined;
/** The sleep blocker a working schedule run holds. */
let runBlocker: number | undefined;
async function start() {
  if (hiddenInstalledFixture && process.platform === "darwin")
    app.setActivationPolicy("prohibited");
  // A source run may load a local developer .env. Packaged builds read user-owned configuration in the data profile.
  if (!installed)
    try {
      process.loadEnvFile(path.resolve(app.getAppPath(), "../../.env"));
    } catch {}
  // Source compatibility launches retain the previous composition. The installed-plugin entry never loads it.
  const preview =
    (typeof __JAI_CLEAN_SLATE_PACKAGE__ !== "undefined" && __JAI_CLEAN_SLATE_PACKAGE__) ||
    installedPluginConfig
      ? undefined
      : await Promise.all([
          import("@tntfx/jai-core/host"),
          import("@tntfx/jai-core/services"),
          import("@jai/providers/antigravity"),
          import("@jai/providers/account-files"),
          import("@jai/providers/chatgpt-accounts"),
          import("@jai/providers/claude"),
          import("@tntfx/jai-core/mac-tools"),
          import("@jai/memory-plugin/memory"),
          import("@jai/logger-plugin/logging"),
          import("@jai/skills-plugin/skills"),
          import("@jai/context-plugin/slots"),
          import("@jai/instructions-plugin/instructions"),
          import("@jai/accounts/planner-cache"),
        ]);
  const createEngine = preview?.[0].createEngine;
  const createCoreProviders = preview?.[1].createCoreProviders;
  const createCorePlanner = preview?.[1].createCorePlanner;
  const createAntigravity = preview?.[2].createAntigravity;
  const migrateAccountFiles = preview?.[3].migrateAccountFiles;
  const createChatGPTAccounts = preview?.[4].createChatGPTAccounts;
  const createClaude = preview?.[5].createClaude;
  const createMacTools = preview?.[6].createMacTools;
  const loadToolProfile = preview?.[6].loadToolProfile;
  const memoryByTag: typeof import("@jai/memory-plugin/memory").memoryByTag =
    preview?.[7].memoryByTag ?? ({} as typeof import("@jai/memory-plugin/memory").memoryByTag);
  const memorySystems: typeof import("@jai/memory-plugin/memory").memorySystems =
    preview?.[7].memorySystems ?? ({} as typeof import("@jai/memory-plugin/memory").memorySystems);
  const loggers = preview?.[8].loggers ?? {};
  const skillSystems = preview?.[9].skillSystems ?? {};
  const contextSystems = preview?.[10].contextSystems ?? {};
  const RENAMED_INSTRUCTIONS: Readonly<Record<string, string>> =
    preview?.[11].RENAMED_INSTRUCTIONS ?? {};
  const instructionSets = preview?.[11].instructionSets ?? {};
  const createPlannerCache = preview?.[12].createPlannerCache;
  const userDataPath = app.getPath("userData");
  const signedFixture =
    typeof __JAI_SIGNED_FIXTURE__ !== "undefined" &&
    __JAI_SIGNED_FIXTURE__ &&
    hiddenInstalledFixture &&
    installed &&
    app.commandLine.hasSwitch("user-data-dir") &&
    installedPluginConfig?.origin.protocol === "https:" &&
    ["127.0.0.1", "[::1]"].includes(installedPluginConfig.origin.hostname)
      ? (await import("./signed-marketplace-fixture.ts")).signedMarketplaceFixture(
          userDataPath,
          "jai-signed-fixture-adapter-v1",
        )
      : undefined;
  if (!installedPluginConfig) {
    const releaseProfile = ownProfile(userDataPath);
    app.once("will-quit", releaseProfile);
  }
  const dataPaths = prepareDataPaths(userDataPath);
  const themes = createThemeStore(userDataPath);
  let themeGround: { light: string; dark: string } | undefined;
  let themeRevision: string | undefined;
  let refreshThemeSurface: (() => void) | undefined;
  const syncThemeGround = (snapshot: ThemeStoreSnapshot) => {
    if (snapshot.revision !== themeRevision) {
      const selected = activeTheme(snapshot.store);
      themeGround = selected
        ? {
            light: resolveTheme(selected, "light").colors.ground,
            dark: resolveTheme(selected, "dark").colors.ground,
          }
        : undefined;
      themeRevision = snapshot.revision;
      refreshThemeSurface?.();
    }
    return snapshot;
  };
  const readTheme = () => {
    try {
      return syncThemeGround(themes.read());
    } catch {
      return syncThemeGround({
        store: emptyThemeStore(),
        recovered: true,
        revision: "unavailable",
      });
    }
  };
  readTheme();
  const themeDocument = pathToFileURL(path.join(import.meta.dirname, "renderer.html")).href;
  // The pre-paint read is synchronous; even a denied sender must receive a reply.
  electronIpcMain.on("jai:theme-read", (event) => {
    if (!trustedRenderer(event, window?.webContents, themeDocument)) {
      event.returnValue = null;
      return;
    }
    event.returnValue = readTheme();
  });
  ipcMain.handle("jai:theme-write", (_event, next, revision) =>
    syncThemeGround(themes.write(next, revision)),
  );
  ipcMain.handle("jai:theme-pick", async () => {
    const picked = await dialog.showOpenDialog(window, {
      title: "Add Theme",
      properties: ["openFile"],
      filters: [{ name: "JAI Themes", extensions: ["jaitheme"] }],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const file = await open(
      picked.filePaths[0],
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size > THEME_MAX_BYTES)
        throw new Error("Choose a theme file up to 64 KB.");
      const bytes = Buffer.alloc(THEME_MAX_BYTES + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > THEME_MAX_BYTES || bytesRead !== stats.size)
        throw new Error("Theme file changed. Choose it again.");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  });

  const openExternal = (url) => shell.openExternal(url);
  // JAI keeps its subscription sign-ins in its own data folder. On start it imports the previous JAI's files from
  // ~/.jai (each group once), but only for the real data folder: a launch with --user-data-dir must never fork the real refresh tokens.
  const accountsPath = path.join(userDataPath, "accounts");
  const previousAccountsPath = path.join(homedir(), ".jai");
  const defaultProfile =
    app.getName() === "jai-desktop" &&
    userDataPath === path.join(app.getPath("appData"), app.getName());
  const importLegacy =
    !installedPluginConfig && defaultProfile && app.commandLine.hasSwitch("jai-import-legacy");
  if (importLegacy)
    await migrateAccountFiles!({ from: previousAccountsPath, to: accountsPath }).catch((error) =>
      console.error(error),
    );
  const chatgptAccounts = installedPluginConfig
    ? undefined
    : createChatGPTAccounts!({
        home: accountsPath,
        applicationName: app.getName() === "jai-desktop" ? "JAI" : app.getName(),
        openExternal,
        protection: {
          seal: async (plaintext) => {
            if (!(await safeStorage.isAsyncEncryptionAvailable()))
              throw new Error("Secure storage is unavailable.");
            return (await safeStorage.encryptStringAsync(plaintext)).toString("base64");
          },
          open: async (ciphertext) => {
            if (!(await safeStorage.isAsyncEncryptionAvailable()))
              throw new Error("Secure storage is unavailable.");
            return (await safeStorage.decryptStringAsync(Buffer.from(ciphertext, "base64"))).result;
          },
        },
      });
  await chatgptAccounts
    ?.secureStore()
    .catch(() => console.warn("ChatGPT sign-in secure migration is pending."));
  // One Claude Code folder per Claude account JAI added; the Terminal's own sign-in is listed too.
  // --jai-claude-tools=structured goes back to asking Claude for tool calls in a structured reply, for comparing the two.
  const claude = installedPluginConfig
    ? undefined
    : createClaude!({
        accountsHome: path.join(accountsPath, "claude"),
        nativeTools: app.commandLine.getSwitchValue("jai-claude-tools") !== "structured",
      });
  // The old JAI's keys in the macOS Keychain are read only by the real data folder, so a --user-data-dir instance never spends on them.
  const readLegacy = importLegacy ? undefined : async () => null;
  const keyStore = installedPluginConfig
    ? undefined
    : createRouterKeyStore({ userDataPath, safeStorage, readLegacy });
  // Filled from what the tool providers declare, once they are registered below.
  const toolSecrets = new Set<string>();
  const toolKeyStore = installedPluginConfig
    ? undefined
    : createToolKeyStore({ userDataPath, safeStorage, readLegacy }, toolSecrets);
  const notifications = createSystemNotifications({
    window: () => window,
    // A click on a banner brings JAI forward as the menu bar icon does: it is made the active app.
    show: showWindow,
    // Ghost mode pauses the macOS banners: the system draws them, so protection cannot hide them.
    paused: () => engine.getSettings().ghostMode === true,
    onPaused: (notice) => sendToWindow("jai:notice-paused", notice),
    supported: () => Notification.isSupported(),
    create: (options) => new Notification(options),
    send: (event) => {
      if (window && !window.isDestroyed()) window.webContents.send("jai:notification-open", event);
    },
  });
  // Google accounts likewise: the Terminal's Antigravity CLI sign-in, and one folder per account JAI added.
  const google = installedPluginConfig
    ? undefined
    : createAntigravity!({
        workspaceRoot: dataPaths.workspaces,
        accountsHome: path.join(accountsPath, "google"),
        askPermission: async ({ title, detail, cwd, signal }) => {
          if (!window || window.isDestroyed() || signal.aborted) return false;
          // Behind other apps the sheet waits unseen: a notification says so. It is answered on the sheet, never from the notification.
          notifications.post({
            key: "permission",
            title: "Permission needed",
            body: "Antigravity wants to run a tool.",
          });
          const { response } = await dialog.showMessageBox(window, {
            type: "question",
            message: "Allow this Antigravity tool action?",
            detail: `Workspace: ${cwd}\n\n${title}\n\n${detail}`,
            buttons: ["Deny", "Allow once"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            signal,
          });
          notifications.clear("permission");
          // A toast shown for it while Ghost mode paused the banner goes with the sheet.
          sendToWindow("jai:notice-cleared", "permission");
          return response === 1 && !signal.aborted;
        },
      });
  const providers = installedPluginConfig
    ? undefined
    : createCoreProviders!({ accounts: chatgptAccounts!, getKey: keyStore!.getKey });
  const keyedRouters = providers?.keyedRouters;
  if (providers) {
    subscriptionAuth = providers.subscriptionAuth;
    transport = providers.transport;
  }
  const profile =
    !installedPluginConfig && app.commandLine.hasSwitch("jai-tool-profile")
      ? await loadToolProfile!(app.commandLine.getSwitchValue("jai-tool-profile"))
      : {};
  // --jai-file-tools offers read_file, edit_file and search_files beside Bash, for comparing the two tool surfaces.
  let partsChanged: (() => void) | undefined;
  const bashPermissions = createShellPermissions(
    async ({ kind, command, cwd, signal }) => {
      if (!window || window.isDestroyed() || signal.aborted) return false;
      const enable = kind === "enable";
      const { response } = await dialog.showMessageBox(window, {
        type: "question",
        message: enable ? "Enable the Bash tool for this session?" : "Allow this Bash tool call?",
        detail: enable
          ? "Approved commands run with your macOS permissions, including access to files and the network. You can revoke Bash access from the Tools menu."
          : `Working folder: ${cwd}\n\nCommand:\n${command}`,
        buttons: ["Deny", enable ? "Enable Bash" : "Allow once"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return response === 1 && !signal.aborted;
    },
    () => partsChanged?.(),
  );
  const toolRegistry = installedPluginConfig
    ? undefined
    : createMacTools!({
        approveShellCommand: bashPermissions.approve,
        workspaceRoot: dataPaths.workspaces,
        getSecret: (id) => toolKeyStore!.getKey(id),
        fileTools: app.commandLine.hasSwitch("jai-file-tools"),
        // A background job that ends by itself wakes the chat that started it (docs/adr/0001-pluggable-harness.md, Bash).
        wakeOnEnd: true,
        // A command that takes longer than 30 seconds goes on as a background job instead of being killed.
        keepRunning: true,
        ...profile,
      });
  for (const { providers } of toolRegistry?.families() ?? [])
    for (const { settings } of providers) for (const { id } of settings) toolSecrets.add(id);
  // --jai-memory fixes the memory (memory.ts) for this launch, over the choice saved in Settings > Plugins (learned@4 when nothing
  // is), by name (learned-v3) or tag (learned@3). An unknown one refuses to start.
  const memorySwitch = app.commandLine.getSwitchValue("jai-memory") || undefined;
  const memoryOverride = !memorySwitch
    ? undefined
    : Object.hasOwn(memoryByTag, memorySwitch)
      ? memorySwitch
      : Object.keys(memoryByTag).find(
          (tag) =>
            Object.hasOwn(memorySystems, memorySwitch) &&
            memoryByTag[tag] === memorySystems[memorySwitch],
        );
  if (memorySwitch && !memoryOverride) throw new Error(`Unknown memory: ${memorySwitch}`);
  // How a plain chat's instruction files are sent (instructions.ts) is chosen in Settings > Plugins; APP_INSTRUCTIONS (jai@1) when
  // nothing is saved. --jai-instructions=<id>@<version> fixes it for this launch, over the saved choice; --jai-persona, its name before
  // the rename, still works for one release, with a renamed tag read as its new one. An unknown one refuses to start, as the engine does.
  const switchValue =
    app.commandLine.getSwitchValue("jai-instructions") ||
    app.commandLine.getSwitchValue("jai-persona") ||
    undefined;
  const instructionsSwitch =
    switchValue && Object.hasOwn(RENAMED_INSTRUCTIONS, switchValue)
      ? RENAMED_INSTRUCTIONS[switchValue]
      : switchValue;
  if (instructionsSwitch && !Object.hasOwn(instructionSets, instructionsSwitch))
    throw new Error(
      `Unknown instructions: ${instructionsSwitch}. Known: ${Object.keys(instructionSets).join(", ")}`,
    );
  // What JAI records of each reply (logging.ts) is chosen in Settings > Plugins; APP_LOGGER (file@1) when nothing is saved.
  // --jai-log=<id>@<version> fixes it for this launch, over the saved choice. An unknown one refuses to start, as the engine does.
  const logSwitch = app.commandLine.getSwitchValue("jai-log") || undefined;
  if (logSwitch && !Object.hasOwn(loggers, logSwitch))
    throw new Error(`Unknown logger: ${logSwitch}. Known: ${Object.keys(loggers).join(", ")}`);
  // Which skills a chat has (skills.ts) is chosen in Settings > Plugins, APP_SKILLS (workspace@2) when nothing is saved;
  // --jai-skills=<id>@<version> fixes it for this launch.
  const skillsSwitch = app.commandLine.getSwitchValue("jai-skills") || undefined;
  // How Automatic chooses a model and an effort (ADR 0001, Router): cards@1 unless Settings > Plugins saved keywords@1;
  // --jai-router=<id>@<version> fixes it for this launch.
  const routerSwitch = app.commandLine.getSwitchValue("jai-router") || undefined;
  // How a chat's history is kept and compacted (docs/context-choice-plan.md): JAI's own unless Settings > Plugins saved Claude Code
  // or Codex; --jai-context=<id>@<version> fixes it for this launch. An unknown one refuses to start.
  const contextSwitch = app.commandLine.getSwitchValue("jai-context") || undefined;
  if (contextSwitch && !Object.hasOwn(contextSystems, contextSwitch))
    throw new Error(
      `Unknown context: ${contextSwitch}. Known: ${Object.keys(contextSystems).join(", ")}`,
    );
  if (skillsSwitch && !Object.hasOwn(skillSystems, skillsSwitch))
    throw new Error(
      `Unknown skill system: ${skillsSwitch}. Known: ${Object.keys(skillSystems).join(", ")}`,
    );
  const logsRoot = path.join(userDataPath, "logs");
  let installedPlanner: ReturnType<typeof createInstalledPlannerHost> | undefined;
  // Accounts (docs/planner-plan.md, part 1): Settings > Accounts' Google and Microsoft accounts, one token each in one store.
  const accountStore = createAccountTokenStore({ userDataPath, safeStorage });
  const accounts = createHostAccounts(() => engine, {
    googleClient: () => googleClient(process.env, path.join(userDataPath, "google-oauth.json")),
    microsoftClient: () =>
      microsoftClient(process.env, path.join(userDataPath, "microsoft-oauth.json")),
    openExternal,
    store: accountStore,
    // The first Gmail sign-in, which the build before this one saved in its own folder; read here, never written.
    ...(!installedPluginConfig
      ? {
          legacyStore: createGoogleTokenStore({ userDataPath, safeStorage }),
          legacyRecord: {
            get: () => engine.schedules.legacyEmailAccount(),
            set: (address: string) => engine.schedules.setLegacyEmailAccount(address),
          },
        }
      : {}),
    changed: ({ provider }) => {
      if (window && !window.isDestroyed()) {
        publish("jai:accounts-change", { provider });
        // What was read for an account that went is dropped, and the cards in the Planner's chat draw again.
        void (installedPlanner?.refresh() ?? planner?.accountsChanged())?.then(() => {
          if (window && !window.isDestroyed()) publish("jai:planner-change");
        });
        // A schedule's account notice and the editor's menu follow the accounts.
        publish("jai:schedules-change", { type: "accounts", scheduleId: null });
      }
    },
    signedIn: (result) => {
      // Only mail that comes after a sign-in starts a run. One that kept the older sign-in changes nothing.
      if (result.provider === "google") schedulesHost?.signedIn(result.address, result.historyId);
      else if (!result.kept) schedulesHost?.signedIn(result.address, undefined, "microsoft");
    },
  });
  // The Planner (docs/planner-plan.md, part 2): reads events and todos from those accounts and keeps what it read, for the engine's tools
  // and for the cards in the Planner's chat. It makes the chats' changes, to events, todos and mail, and never sends.
  // Apple Reminders (docs/reminders-plan.md): only the installed app reads the Mac's. A run from source takes a fake helper, or none.
  const fakeReminders = installed ? undefined : process.env.JAI_REMINDERS_HELPER;
  const remindersBinary = installed
    ? path.join(import.meta.dirname, "reminders-helper")
    : fakeReminders;
  // Darwin 23 is macOS 14, the first with the call the helper makes.
  const remindersFit =
    process.platform === "darwin" &&
    Number(release().split(".")[0]) >= 23 &&
    Boolean(remindersBinary && existsSync(remindersBinary));
  const reminders = createReminders({
    helper: remindersFit ? helperRunner(remindersBinary!) : null,
    why: installed || fakeReminders ? "unavailable" : "source",
    settings: {
      get: () => engine.getSettings().reminders,
      set: (next) => void engine.setSetting("reminders", next),
    },
    reset: resetReminders(
      installed,
      createBundleIdReader({ execFile, execPath: process.execPath }),
    ),
    // The cards and panes in the Planner read their todos again.
    changed: () => {
      if (window && !window.isDestroyed()) publish("jai:planner-change");
    },
  });
  if (installedPluginConfig) {
    installedPlanner = createInstalledPlannerHost({
      engine: () => engine,
      accounts,
      organizer: () => {
        const item = installedHost?.marketplace
          .listInstalled()
          .lineages.find(
            (lineage) => lineage.status === "ready" && lineage.manifest.kinds.includes("organizer"),
          );
        return item ? installedHost?.organizer(item.lineage) : undefined;
      },
      reminders,
      changed: () => {
        if (window && !window.isDestroyed()) publish("jai:planner-change");
      },
    });
    await installedPlanner.refreshAccounts();
  }
  let pathPermissions: ReturnType<typeof createPathPermissions>;
  if (installedPluginConfig) {
    installedHost = await startInstalledDesktop({
      config: installedPluginConfig,
      fromSource: !installed,
      profile: userDataPath,
      workspaceRoot: dataPaths.workspaces,
      bootstrap: path.join(import.meta.dirname, "plugin-utility-bootstrap.cjs"),
      safeStorage,
      openExternal,
      fetch: globalThis.fetch,
      now: signedFixture?.now,
      installerFault: signedFixture?.fault,
      approveShellCommand: bashPermissions.approve,
      allowOutsidePath: async (request) => {
        if (
          request.operation !== "read" &&
          request.operation !== "image" &&
          request.operation !== "upload" &&
          request.operation !== "upload-attachment"
        )
          return false;
        return Boolean(
          pathPermissions &&
          (await pathPermissions.allowedFile(request.canonical, request.execution.chatId, true)) ===
            request.canonical,
        );
      },
      engine: {
        workspaceKnowledge: createWorkspaceKnowledge({ home: homedir() }),
        environmentDefault: APP_ENVIRONMENT,
        systemFacts: () => systemFacts(app),
        ...engineBrowserOptions(() => browserManager),
      },
      planner: installedPlanner?.planner,
      onUnavailable: (id) => console.warn(`Installed plugin unavailable: ${id}`),
      onChanged: () => {
        publish("jai:marketplace-changed");
        partsChanged?.();
      },
      askOperationPermission: async (request) => {
        if (signedFixture) return !request.signal.aborted && signedFixture.allow(request.operation);
        if (hiddenInstalledFixture || !window || window.isDestroyed() || request.signal.aborted)
          return false;
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: `Allow ${request.label} to ${request.effect === "read" ? "read data" : request.effect === "delete" ? "delete data" : request.effect === "reaches-others" ? "reach others" : "make a change"}?`,
          detail: `${request.pluginId} · ${request.operation}`,
          buttons: ["Deny", "Allow Once"],
          defaultId: 0,
          cancelId: 0,
          signal: request.signal,
        });
        return answer.response === 1 && !request.signal.aborted;
      },
      confirmSignIn: async ({ label, pluginId, site, signal }) => {
        if (signedFixture) return !signal.aborted && signedFixture.allow("signIn.finish");
        if (hiddenInstalledFixture || !window || window.isDestroyed() || signal.aborted)
          return false;
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: `Open ${site} to sign in?`,
          detail: `${label} (${pluginId}) chose this site, and gets access to the account you use there. JAI doesn’t check the site.`,
          buttons: ["Cancel", "Open Browser"],
          defaultId: 0,
          cancelId: 0,
          signal,
        });
        return answer.response === 1 && !signal.aborted;
      },
      askNativePermission: async (request) => {
        if (signedFixture) return false;
        if (hiddenInstalledFixture || !window || window.isDestroyed() || request.signal.aborted)
          return false;
        const answer = await dialog.showMessageBox(window, {
          type: "question",
          message: request.title,
          detail: `${request.detail}\n\nWorking folder: ${request.cwd}`,
          buttons: ["Deny", "Allow Once"],
          defaultId: 0,
          cancelId: 0,
        });
        return answer.response === 1 && !request.signal.aborted;
      },
    });
    engine = installedHost.engine;
    transport = installedHost.transport;
    marketplacePoll = setInterval(
      () => {
        void installedHost?.marketplace
          .refresh()
          .then((result) => publish("jai:marketplace-changed", { catalog: result.catalog }))
          .catch(() => publish("jai:marketplace-changed"));
      },
      3 * 60 * 60 * 1000,
    );
    marketplacePoll.unref();
    let rendererSession = randomUUID();
    registerMarketplaceIpc({
      ipc: ipcMain,
      marketplace: installedHost.marketplace,
      intents: nativeInstallIntents,
      sessionFor: () => rendererSession,
      readiness: () => installedHost!.readiness(),
      modelSetting: (lineage, setting) => installedHost!.modelSettings(lineage, setting),
      pluginAccount: (lineage, request) => installedHost!.pluginAccount(lineage, request),
      pluginSetting: (lineage, id, value) => installedHost!.setPluginSetting(lineage, id, value),
      discoverySettings: (lineage, hash) => installedHost!.discovery.settings(lineage, hash),
      discoveryChange: (input) => installedHost!.changeDiscovery(input),
      pickLocal: async (mode) => {
        if (signedFixture) return signedFixture.pickLocal();
        if (!window || window.isDestroyed()) return null;
        const result = await dialog.showOpenDialog(window, {
          title: mode === "folder" ? "Choose Plugin Folder" : "Import Plugin",
          properties: [mode === "folder" ? "openDirectory" : "openFile"],
          ...(mode === "archive"
            ? { filters: [{ name: "JAI Plugin or Pack", extensions: ["jaiplugin", "jaipack"] }] }
            : {}),
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      pickOffline: async () => {
        if (signedFixture) return signedFixture.pickOffline();
        if (!window || window.isDestroyed()) return null;
        const result = await dialog.showOpenDialog(window, {
          title: "Import Marketplace Plugin or Pack",
          message:
            "Select the downloaded archives, signed catalog, delegation, revocations and matching signature files together.",
          properties: ["openFile", "multiSelections"],
          filters: [
            {
              name: "Marketplace Archives and Proofs",
              extensions: ["jaiplugin", "jaipack", "json", "sig"],
            },
          ],
        });
        return result.canceled ? null : result.filePaths;
      },
    });
    app.on("web-contents-created", (_event, contents) => {
      contents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => {
        if (contents !== window?.webContents || !isMainFrame) return;
        installedHost!.marketplace.cancel(rendererSession);
        installedHost!.cancelSignIn();
        nativeInstallIntents.detach(rendererSession);
        rendererSession = randomUUID();
      });
    });
    if (installed && app.getName() === "jai-desktop") app.setAsDefaultProtocolClient("jai");
  } else
    engine = createEngine!({
      dbPath: dataPaths.database,
      transport,
      toolRegistry,
      workspaceKnowledge: createWorkspaceKnowledge({ home: homedir() }),
      ...(memoryOverride ? { memoryOverride } : {}),
      ...(logSwitch ? { loggerOverride: logSwitch } : {}),
      ...(skillsSwitch ? { skillsOverride: skillsSwitch } : {}),
      ...(routerSwitch ? { routerOverride: routerSwitch } : {}),
      ...(contextSwitch ? { contextOverride: contextSwitch } : {}),
      logsRoot,
      // The Planner's reads (calendar_read, todo_read): the host is made below, with the accounts; a call waits for nothing before then.
      planner: () => planner!.capability(),
      // The facts sent with messages until Settings > Prompt says otherwise, and what Electron knows of them.
      environmentDefault: APP_ENVIRONMENT,
      systemFacts: () => systemFacts(app),
      ...(instructionsSwitch ? { instructionsOverride: instructionsSwitch } : {}),
      // Every chat and agent browses in the app's pane. The manager is made later, with the window: the engine asks for
      // it only when a tool call runs. The engine says which chats stopped and why; the manager decides which of them lose their tab.
      ...engineBrowserOptions(() => browserManager),
    });
  // Daily-use log: one line per reply with its route, timings and sizes. It never holds message text.
  const usageLog = path.join(userDataPath, "usage-log.jsonl");
  const logReply = (record) =>
    appendFile(usageLog, JSON.stringify(record) + "\n").catch((error) =>
      console.error("usage log", error.message),
    );
  // Replies cut off by a crash or a forced quit are found when the engine starts, so they are logged here.
  for (const record of engine.recoveredReplies) logReply(record);
  engine.on("reply", logReply);
  engine.on("reflection", logReply);
  ipcMain.handle("jai:settings", () => engine.getSettings());
  ipcMain.handle("jai:setting-set", (_event, key, value) => {
    // The default accounts change only through the accounts' own calls, which check the account.
    if (key === "accountDefaults") throw new Error("Unknown setting");
    return engine.setSetting(key, value);
  });
  // Retention of the logs folder: once after the window loads (below), then a check every hour that runs it once a day.
  setInterval(() => engine?.pruneLogs(), 60 * 60 * 1000).unref();
  // Settings > Plugins: the logger in use, the default, the launch switch, the File caps and what the logs folder holds.
  ipcMain.handle("jai:logger-status", async () => {
    const { value, defaultTag, override, unknownSaved, caps, saved, writeError } =
      await engine.loggerStatusAsync();
    return {
      value,
      defaultTag,
      ...(override ? { launchSwitch: override } : {}),
      ...(unknownSaved ? { unknownSaved } : {}),
      caps,
      saved: saved ?? { bytes: 0, days: 0 },
      ...(writeError ? { writeError } : {}),
    };
  });
  // What lowering a File cap would remove now, so Settings can ask first.
  ipcMain.handle("jai:logs-over-caps", (_event, caps) => {
    const pick = (key: string) =>
      caps && typeof caps === "object" && typeof caps[key] === "number" ? { [key]: caps[key] } : {};
    return engine.logsOverCaps({ ...pick("keepDays"), ...pick("fileMB"), ...pick("totalMB") });
  });
  // Show Logs in Finder: the whole folder from Settings, or one chat's folder of day files from its menu.
  ipcMain.handle("jai:chat-has-logs", async (_event, chatId) =>
    typeof chatId === "string" ? (await engine.chatLogFolder(chatId)) !== null : false,
  );
  ipcMain.handle("jai:show-logs", async (_event, chatId) => {
    const folder =
      typeof chatId === "string"
        ? await engine.chatLogFolder(chatId)
        : existsSync(logsRoot)
          ? logsRoot
          : null;
    if (!folder) return false;
    return (await shell.openPath(folder)) === "";
  });
  // Settings > Plugins: the memory in use, the default, the launch switch as it was typed, and the ones there are.
  ipcMain.handle("jai:memory-status", () => {
    const { value, defaultTag, unknownSaved, available } = engine.memoryStatus();
    return {
      value,
      defaultTag,
      available,
      ...(memorySwitch ? { launchSwitch: memorySwitch } : {}),
      ...(unknownSaved ? { unknownSaved } : {}),
    };
  });
  // Settings > Plugins: the skill system in use, the default, the launch switch and the ones there are.
  ipcMain.handle("jai:skills-status", () => {
    const { value, defaultTag, override, unknownSaved, available } = engine.skillsStatus();
    return {
      value,
      defaultTag,
      available,
      ...(override ? { launchSwitch: override } : {}),
      ...(unknownSaved ? { unknownSaved } : {}),
    };
  });
  // Settings > Plugins: the router in use (how Automatic chooses), the default, the launch switch and the ones there are.
  ipcMain.handle("jai:router-status", () => {
    const { value, defaultTag, override, unknownSaved, available } = engine.routerStatus();
    return {
      value,
      defaultTag,
      available,
      ...(override ? { launchSwitch: override } : {}),
      ...(unknownSaved ? { unknownSaved } : {}),
    };
  });
  // Settings > Plugins: the context choice in use (how a chat's history is kept and compacted), the default, the launch switch
  // and the ones there are.
  ipcMain.handle("jai:context-status", () => {
    const { value, defaultTag, override, unknownSaved } = engine.contextStatus();
    return {
      value,
      defaultTag,
      available: Object.keys(engine.contextSlots),
      ...(override ? { launchSwitch: override } : {}),
      ...(unknownSaved ? { unknownSaved } : {}),
    };
  });
  // Settings > Plugins: the Instructions choice in use and why, the scope, and the files every chat gets.
  ipcMain.handle("jai:instructions-status", () => instructionsStatusFor(engine, homedir()));
  ipcMain.handle("jai:prompt-status", () => engine.promptStatus());
  const core = bindNeutralCore(engine, (event) => publish("jai:change", event));
  ipcMain.handle("jai:core-hello", (_event, version) => {
    try {
      return { ok: true, value: orderedHost.open(version, ipcMain.capabilities()) };
    } catch (error) {
      return sessionError(error);
    }
  });
  ipcMain.handle("jai:core-snapshot", (_event, sessionId, ids) => {
    try {
      return { ok: true, value: orderedHost.snapshot(sessionId, () => core.snapshot(ids)) };
    } catch (error) {
      return sessionError(error);
    }
  });
  const { chat, chatHandler } = core;
  changes = core.changes;
  engine.on("jobs", (chatId) => {
    if (window && !window.isDestroyed()) publish("jai:jobs-change", chatId);
  });
  // A turn ended: an agent tab whose chat stopped working says so (the strip stops showing the agent as driving).
  engine.on("idle", () => browserManager?.refreshAgents());
  accounts.register((channel, fn) => ipcMain.handle(channel, fn));
  // Accounts added before there was a default or a stored colour get theirs, so cards drawn from the history have them.
  void accounts.settle().catch(() => {});
  reminders.register((channel, fn) => ipcMain.handle(channel, fn));
  if (installedPlanner)
    registerPlanner(installedPlanner.window, (channel, fn) => ipcMain.handle(channel, fn));
  else {
    planner = createCorePlanner!(() => engine, accounts, {
      reminders,
      cache: createPlannerCache!({ dir: path.join(userDataPath, "planner") }),
      changed: () => {
        if (window && !window.isDestroyed()) publish("jai:planner-change");
      },
    });
    registerPlanner(planner, (channel, fn) => ipcMain.handle(channel, fn));
  }
  // The Planner page opens its chat, with today's card written first when it is a new day (without a model call).
  ipcMain.handle("jai:planner-open", () => {
    const zone = macZone();
    const chatId = engine.plannerChatId();
    engine.plannerTodayCard(today(zone), zone);
    return chatId;
  });
  pathPermissions = createPathPermissions({
    folder: (chatId) => engine.workspaceBinding(chatId).folder ?? null,
    confirm: async (canonical) => {
      const answer = await dialog.showMessageBox(window, {
        type: "question",
        title: "Open file outside working folder?",
        message: "Allow JAI to read this file?",
        detail: canonical,
        buttons: ["Cancel", "Allow"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      return answer.response === 1;
    },
  });
  // Schedules (docs/schedules-plan.md): the clock, the Mac's wakes, Gmail, the login item and the window's calls.
  schedulesHost = createSchedulesHost({
    engine,
    // Automatic system wake is deferred for the public preview.
    wake: createMacWake({ clientPath: null }),
    accounts: {
      migrate: accounts.migrate,
      legacyAddress: accounts.legacyAddress,
      google: accounts.google,
      microsoft: accounts.microsoft,
    },
    gmailCursorFile: path.join(userDataPath, "gmail-cursor.json"),
    // A run from source is Electron's app: it never becomes a login item.
    loginItem: installed
      ? {
          state: () => {
            const { status, openAtLogin } = app.getLoginItemSettings();
            if (
              status === "enabled" ||
              status === "not-registered" ||
              status === "requires-approval" ||
              status === "not-found"
            )
              return status;
            return openAtLogin ? "enabled" : "not-registered";
          },
          set: (open) => app.setLoginItemSettings({ openAtLogin: open }),
        }
      : null,
    openLoginItems: async () => {
      try {
        await shell.openExternal(
          "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
        );
        return { ok: true };
      } catch {
        return { ok: false, reason: "System Settings did not open." };
      }
    },
    notify: (notice) => notifications.post(notice),
    send: (event) => {
      if (window && !window.isDestroyed()) publish("jai:schedules-change", event);
    },
    powerMonitor,
    // "prevent-app-suspension" stops idle sleep and leaves the display free to sleep.
    keepAwake: (on) => {
      if (on) runBlocker ??= powerSaveBlocker.start("prevent-app-suspension");
      else if (runBlocker !== undefined) {
        powerSaveBlocker.stop(runBlocker);
        runBlocker = undefined;
      }
    },
  });
  schedulesHost.register((channel, fn) => {
    if (channel !== "jai:schedule-create" && channel !== "jai:schedule-update") {
      ipcMain.handle(channel, fn);
      return;
    }
    ipcMain.handle(channel, async (event, ...args) => {
      const index = channel === "jai:schedule-create" ? 0 : 1;
      const input = args[index];
      if (input && typeof input === "object" && Object.hasOwn(input, "folder")) {
        const existing =
          index === 1 && typeof args[0] === "string"
            ? engine.schedules.get(args[0]).schedule.folder
            : null;
        args[index] = {
          ...input,
          folder: await pathPermissions.allowedFolder(input.folder, existing),
        };
      }
      return fn(event, ...args);
    });
  });
  ipcMain.handle("jai:list", () => engine.listChats());
  ipcMain.handle("jai:list-summaries", () => chat.listChatSummaries());
  ipcMain.handle("jai:create", (_event, title, placement) => chat.createChat(title, placement));
  ipcMain.handle("jai:get", (_event, id) => chat.getChat(id));
  ipcMain.handle("jai:tool-activity", (_event, id) => chat.toolActivity(id));
  ipcMain.handle("jai:tool-detail", (_event, chatId, callId) => chat.toolDetail(chatId, callId));
  ipcMain.handle("jai:choose-folder", async () => {
    const selection = pathPermissions.selection();
    const result = await dialog.showOpenDialog(window, {
      title: "Choose a working folder",
      properties: ["openDirectory"],
    });
    return result.canceled || !result.filePaths[0]
      ? null
      : pathPermissions.selectFolder(result.filePaths[0], selection);
  });
  ipcMain.handle(
    "jai:chat-workspace",
    chatHandler(async (_event, id, folder) => {
      const current = await engine.chatWorkspace(id);
      return engine.setChatWorkspace(
        id,
        await pathPermissions.allowedFolder(folder, current.own ? current.folder : null),
      );
    }),
  );
  ipcMain.handle("jai:chat-rename", (_event, id, name) => chat.renameChat(id, name));
  ipcMain.handle("jai:chat-delete", (_event, id) => chat.deleteChat(id));
  ipcMain.handle("jai:chat-delete-schedule", (_event, id) => chat.scheduleChatDelete(id));
  ipcMain.handle("jai:chat-delete-undo", (_event, id) => chat.undoChatDelete(id));
  ipcMain.handle("jai:agents", (_event, id) => engine.listAgents(id));
  ipcMain.handle("jai:jobs", (_event, chatId) => engine.listJobsAsync(chatId));
  ipcMain.handle("jai:job-output", (_event, chatId, jobId) => engine.jobOutputAsync(chatId, jobId));
  ipcMain.handle("jai:stop-job", (_event, chatId, jobId) => engine.stopJob(chatId, jobId));
  ipcMain.handle("jai:archive-job", (_event, chatId, jobId) =>
    engine.archiveJobAsync(chatId, jobId),
  );
  ipcMain.handle("jai:stop-agent", (_event, id) => engine.stopAgent(id));
  ipcMain.handle("jai:archive-agent", (_event, id) => engine.archiveAgent(id));
  // The Browser strip's Stop: any chat's tab, the chat's own or an agent's.
  ipcMain.handle("jai:stop-turn", (_event, id) => engine.stopTurn(id));
  ipcMain.handle("jai:stop-reply", (_event, id, replyId) => chat.stopReply(id, replyId));
  ipcMain.handle("jai:queue-send-now", (_event, id, eventId) => chat.sendQueuedNow(id, eventId));
  ipcMain.handle("jai:queue-undo-send-now", (_event, id, eventId) =>
    chat.undoSendQueuedNow(id, eventId),
  );
  ipcMain.handle("jai:queue-edit", (_event, id, eventId, text) =>
    chat.editQueued(id, eventId, text),
  );
  ipcMain.handle("jai:queue-hold", (_event, id, eventId, held) =>
    chat.holdQueued(id, eventId, held),
  );
  ipcMain.handle("jai:queue-remove", (_event, id, eventId) => chat.removeQueued(id, eventId));
  ipcMain.handle("jai:queue-restore", (_event, id, eventId) => chat.restoreQueued(id, eventId));
  ipcMain.handle("jai:queue-resume", (_event, id) => chat.resumeQueue(id));
  ipcMain.handle("jai:resume-inbox", (_event, id) => engine.resumeInbox(id));
  ipcMain.handle("jai:mark-chat-used", (_event, id) => chat.markChatUsed(id));
  ipcMain.handle("jai:draft", (_event, id, text) => chat.saveDraft(id, text));
  ipcMain.handle("jai:draft-refs", (_event, id, refs) => chat.saveDraftRefs(id, refs));
  ipcMain.handle("jai:skills", (_event, id) => engine.listSkills(assertValidId(id, "chatId")));
  ipcMain.handle("jai:preferred-route", (_event, id, route) => chat.setPreferredRoute(id, route));
  ipcMain.handle("jai:preferred-effort", (_event, id, effort) =>
    chat.setPreferredEffort(id, effort),
  );
  const attachmentIpc = createAttachmentIpcHandlers({
    engine,
    pickFiles: async () => {
      const result = await dialog.showOpenDialog(window, {
        title: "Attach files",
        properties: ["openFile", "multiSelections"],
        filters: ATTACHMENT_DIALOG_FILTERS,
      });
      return result.canceled ? [] : result.filePaths;
    },
    resizeThumbnail: resizeImageThumbnail,
  });
  ipcMain.handle("jai:attachment-pick", (_event, chatId) => attachmentIpc.pickAttachments(chatId));
  ipcMain.handle("jai:attachment-add-bytes", (_event, chatId, payload) =>
    attachmentIpc.addAttachmentBytes(chatId, payload),
  );
  ipcMain.handle(
    "jai:attachment-remove",
    chatHandler((_event, chatId, attachmentId) =>
      attachmentIpc.removeAttachment(chatId, attachmentId),
    ),
  );
  ipcMain.handle("jai:attachment-preview", (_event, chatId, attachmentId, mode) =>
    attachmentIpc.previewAttachment(chatId, attachmentId, mode),
  );
  ipcMain.handle("jai:send", (_event, id, text, preferred, options) =>
    chat.send(id, text, preferred, options),
  );
  ipcMain.handle("jai:routes", () => transport.routes());
  ipcMain.handle("jai:route-cooldowns", () => transport.cooldowns());
  ipcMain.handle("jai:layout", () => chat.layout());
  const githubRefs = createGitHubRefs({
    resolveFolder: (chatId) => engine.workspaceBinding(chatId).folder,
    run: (file, args, { timeoutMs, env }) =>
      new Promise((resolve, reject) => {
        execFile(
          file,
          args,
          { timeout: timeoutMs, env: env as NodeJS.ProcessEnv | undefined, maxBuffer: 2_000_000 },
          (error, stdout) =>
            error ? reject(Object.assign(error, { stdout })) : resolve({ stdout }),
        );
      }),
  });
  ipcMain.handle("jai:chat-repo", (_event, chatId) => githubRefs.chatRepo(String(chatId)));
  ipcMain.handle("jai:github-ref-status", (_event, refs) => githubRefs.status(refs));
  ipcMain.handle("jai:github-ref-card", (_event, ref) => githubRefs.card(ref));
  ipcMain.handle("jai:open-link", async (_event, href) => {
    // Only web and mail links leave the app, and only through the system's default handler.
    let url;
    try {
      url = new URL(String(href));
    } catch {
      return false;
    }
    if (!["http:", "https:", "mailto:"].includes(url.protocol)) return false;
    await shell.openExternal(url.href);
    return true;
  });
  const openTargets = createOpenTargets({
    home: homedir(),
    openExternal: (url) => shell.openExternal(url),
    openPath: (target) => shell.openPath(target),
    showItemInFolder: (target) => shell.showItemInFolder(target),
    run: (file, args) =>
      new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 10_000 }, (error) => (error ? reject(error) : resolve()));
      }),
    output: (file, args) =>
      new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 10_000 }, (error, stdout) =>
          error ? reject(error) : resolve(String(stdout)),
        );
      }),
    resolveFolder: (chatId) => {
      try {
        return engine.workspaceBinding(chatId).folder ?? null;
      } catch {
        return null;
      }
    },
  });
  const chatIdOrNull = (value: unknown) => (typeof value === "string" && value ? value : null);
  ipcMain.handle("jai:link-browsers", () => openTargets.browsers());
  ipcMain.handle("jai:open-link-with", (_event, href, browser) =>
    openTargets.openLinkWith(href, browser),
  );
  ipcMain.handle("jai:path-status", (_event, chatId, paths) =>
    openTargets.status(chatIdOrNull(chatId), paths),
  );
  ipcMain.handle("jai:open-path", (_event, chatId, target) =>
    openTargets.open(chatIdOrNull(chatId), target),
  );
  ipcMain.handle("jai:reveal-path", (_event, chatId, target) =>
    openTargets.reveal(chatIdOrNull(chatId), target),
  );
  // A file link's click and its Open With menu: only for the main window's own page.
  const ownPage = (event: Electron.IpcMainInvokeEvent) => {
    if (!isTrustedSender(event, window?.webContents)) throw new Error("Not allowed");
  };
  ipcMain.handle("jai:locate-path", (event, viewChatId, chatId, target) => {
    ownPage(event);
    return openTargets.locate(chatIdOrNull(viewChatId), chatIdOrNull(chatId), target);
  });
  ipcMain.handle("jai:path-apps", (event, chatId, target) => {
    ownPage(event);
    return openTargets.apps(chatIdOrNull(chatId), target);
  });
  ipcMain.handle("jai:open-path-with", (event, chatId, target, app) => {
    ownPage(event);
    return openTargets.openWith(chatIdOrNull(chatId), target, app);
  });
  ipcMain.handle("jai:notify", (event, notice) => {
    ownPage(event);
    return notifications.post(notice, { fromPage: true });
  });
  ipcMain.handle("jai:notify-clear", (event, key) => {
    ownPage(event);
    notifications.clear(key);
  });
  // The Files pane's reads: a folder's entries, a file's contents, git's status. Read only, and only for the main window's own page.
  files = createFiles({
    resolveFolder: (chatId) => {
      try {
        return engine.workspaceBinding(chatId).folder ?? null;
      } catch {
        return null;
      }
    },
  });
  registerFilesIpc(
    ipcMain,
    files,
    (event) => isTrustedSender(event, window?.webContents),
    createPdfAssets(path.join(import.meta.dirname, "pdfjs")),
    pathPermissions.allowedFile,
  );
  if (process.platform === "darwin") {
    const act = createFileActions({
      resolveFolder: (chatId) => engine.workspaceBinding(chatId).folder ?? null,
      moveProgram: path.join(import.meta.dirname, "file-move"),
      trash: (absolute) => shell.trashItem(absolute),
      changed: (root) => files?.clearSearch(root),
    });
    ipcMain.handle("jai:file-action", (event, request: unknown) => {
      ownPage(event);
      return act(request);
    });
  }
  bindPdfWorker(session.defaultSession);
  const htmlPreviews = createHtmlPreviews(() => session.fromPartition(previewPartition));
  ipcMain.handle("jai:files-html", async (event, chatId, target) => {
    ownPage(event);
    const real = await files?.realPath(chatId, target);
    const allowed = real && (await pathPermissions.allowedFile(real, chatId));
    return allowed ? htmlPreviews.address(allowed) : null;
  });
  // The Terminal pane opens a user-controlled shell. Native approval lasts for its chat and page.
  const terminalPermissions = createTerminalPermissions(async ({ folder, shell, signal }) => {
    if (!window || window.isDestroyed() || signal.aborted) return false;
    const displayPath = (value: string) =>
      JSON.stringify(value).replace(
        /\p{Bidi_Control}/gu,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      message: "Open Terminal for this chat?",
      detail: `This shell runs with your operating-system permissions.\n\nFolder: ${displayPath(folder)}\nShell: ${displayPath(shell)}\n\nAccess lasts until this window's page closes or reloads.`,
      buttons: ["Cancel", "Allow Terminal"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    });
    return response === 1 && !signal.aborted;
  });
  terminals = createTerminals({
    approve: async (request) => {
      try {
        engine.workspaceBinding(request.chatId);
      } catch {
        return false;
      }
      return terminalPermissions.approve(request);
    },
    resolveFolder: (chatId) => engine.workspaceBinding(chatId).folder ?? null,
    loadPty: loadNodePty,
    ttyPids,
    send: (channel, payload) => {
      if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
    },
  });
  registerTerminalIpc(ipcMain, terminals, (event) => isTrustedSender(event, window?.webContents));
  // A chat deleted for good ends its shells; the scheduled delete (which has an undo) does not.
  engine.on("change", (event) => {
    if (event.type === "deleted" && "removed" in event && Array.isArray(event.removed)) {
      for (const chatId of event.removed as string[]) terminalPermissions.revokeChat(chatId);
      void terminals?.closeChats(event.removed as string[]);
    }
  });
  // The Browser pane: its engine, its IPC (every call checks that the main window's own page is asking) and the menu bar that reaches it.
  const sendToWindow = publish;
  // Ghost mode: the window (and the pane's views in it) is left out of screenshots, screen sharing and recordings.
  const ghostOn = () => engine.getSettings().ghostMode === true;
  const applyGhost = () => {
    if (window && !window.isDestroyed()) window.setContentProtection(ghostOn());
  };
  // Keep JAI on Top (the menu bar menu): above other apps, a full-screen one included, only while it is on.
  const onTop = () => engine.getSettings().keepOnTop === true;
  const applyOnTop = () => {
    if (process.platform === "darwin" && window && !window.isDestroyed())
      window.setAlwaysOnTop(onTop(), "floating");
  };
  let lastMenu = "";
  let askingBackgroundConsent = false;
  // A menu for a part that is not there is not drawn. Read when the parts change, since the menu is looked at far more often.
  const readChatGPT = () =>
    !installedHost ||
    installedHost.marketplace
      .listInstalled()
      .lineages.some(
        (item) => item.desired === "on" && sourceNames(item.manifest).providers.includes("codex"),
      );
  let hasChatGPT = readChatGPT();
  // The update notice (update-check.ts): the official app asks GitHub once a day and only says that there is a newer version.
  const version = app.getVersion();
  if (
    checksForUpdates({
      cleanSlatePackage,
      installed,
      name: app.getName(),
      hiddenFixture: hiddenInstalledFixture,
      version,
    })
  )
    updateCheck = createUpdateCheck({
      file: path.join(userDataPath, "update-check.json"),
      version,
      ghost: ghostOn,
      // A click on it only brings the window forward: the page knows no notice by this key.
      announce: (found) =>
        notifications.post({
          key: "update-available",
          title: "Update available",
          body: `JAI ${found} is available. See the Help menu.`,
        }),
      changed: () => refreshMenu(),
    });
  const refreshMenu = () => {
    const state = menuState(browserManager);
    const ghost = ghostOn();
    const updates = updateCheck?.menu((address) => void openExternal(address).catch(() => {}));
    const key = JSON.stringify({
      ...state,
      ghost,
      updates,
      backgroundConsent: engine.chatGPTBackgroundConsent,
      bash: bashPermissions.enabled,
      chatGPT: hasChatGPT,
    });
    if (key === lastMenu) return;
    lastMenu = key;
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        buildMenuTemplate({
          send: (command: BrowserCommand) => {
            // The tab on show's size: the manager's to set, with nothing for the app's page to do.
            if (command.startsWith("device:")) {
              browserManager?.pickShownDevice(command.slice(7));
              return;
            }
            // A web page may have the keyboard: a pane or a tab asked for from the menu gives it back to the app's page first.
            if (
              command === "new-tab" ||
              command === "notifications" ||
              command.startsWith("toggle-")
            )
              keyboard.give();
            sendToWindow("jai:browser-command", command);
          },
          state,
          // Only while there is access to take back.
          revokeBash: bashPermissions.enabled ? bashPermissions.revoke : undefined,
          help: {
            updates,
            show: () => {
              if (!window || window.isDestroyed()) return;
              void dialog
                .showMessageBox(window, {
                  type: "info",
                  message: "JAI Help",
                  detail:
                    "For setup, updates and troubleshooting, see README.md and SUPPORT.md in the JAI source repository. For private support or security reports, contact jai@tntfx.io. The Help menu can copy technical version information without chats, files, account details or keys.",
                  buttons: ["Close"],
                })
                .catch(() => {});
            },
            copyDiagnostics: () =>
              clipboard.writeText(
                [
                  `JAI ${app.getVersion()}`,
                  `Platform: ${process.platform} ${release()} (${process.arch})`,
                  `Electron: ${process.versions.electron}`,
                  `Node: ${process.versions.node}`,
                ].join("\n"),
              ),
          },
          chatGPTBackground: (hasChatGPT || engine.chatGPTBackgroundConsent) && {
            allowed: engine.chatGPTBackgroundConsent,
            toggle: () => {
              if (engine.chatGPTBackgroundConsent) {
                engine.setChatGPTBackgroundConsent(false);
                refreshMenu();
                return;
              }
              if (askingBackgroundConsent || !window || window.isDestroyed()) return;
              askingBackgroundConsent = true;
              void dialog
                .showMessageBox(window, {
                  type: "question",
                  message: "Allow ChatGPT background work for this session?",
                  detail:
                    "Schedules, agents and automatic follow-up requests may use your selected ChatGPT plan without a new message from you. Incoming email cannot trigger ChatGPT and JAI will not switch to billed API keys for this work. You can revoke this permission from the Providers menu.",
                  buttons: ["Deny", "Allow for this session"],
                  defaultId: 0,
                  cancelId: 0,
                  noLink: true,
                })
                .then(({ response }) => {
                  if (response === 1 && !appQuitting) engine.setChatGPTBackgroundConsent(true);
                })
                .catch(() => {
                  /* No consent if a sheet is unavailable or cancelled. */
                })
                .finally(() => {
                  askingBackgroundConsent = false;
                  lastMenu = "";
                  refreshMenu();
                });
            },
          },
          ghost: {
            on: ghost,
            toggle: () => {
              // A second answer to one press changes nothing, and Electron has flipped the item's check: it is drawn again.
              if (pressGhost()) return;
              lastMenu = "";
              refreshMenu();
            },
          },
        }) as Electron.MenuItemConstructorOptions[],
      ),
    );
  };
  partsChanged = () => {
    if (appQuitting) return;
    hasChatGPT = readChatGPT();
    refreshMenu();
  };
  // An agent's navigation in a view shown in the pane takes the keyboard from the composer; the manager hands it back through this. Only
  // while the app is the active one: giving focus to the page of an app in the background would bring its window to the front.
  const keyboard = appKeyboard(() => window);
  const views = createViewHost({
    electron: { BrowserWindow, WebContentsView },
    window: () => window,
    // The host is made before the manager, so the manager is found when a dialog arrives. Without one the page is answered quietly: it
    // is never left waiting for a dialog nobody will ask about.
    onPageDialog: ({ contents, dialog, answer }) => {
      if (browserManager) browserManager.pageDialog(contents, dialog, answer);
      else answer(...quietAnswer(dialog.type));
    },
    // A click in a corner of a page (a cover) takes the keyboard from the page or the composer; the manager says who gets it back.
    keyboard: { give: () => browserManager?.cornerFocused() },
  });
  viewHost = views;
  // One name for everything that opens the Browser's cookies: the dev run (`electron .`) has its own, since it does not encrypt them.
  const partition = browserPartition(process.defaultApp);
  // The addresses visited, for every chat and tab: `browser-history.json` in the user-data folder. Only main has it: the manager is given
  // the two ways to tell it of a page and no way to read it back, so nothing an agent can call reaches it.
  const history = (browserHistory = createBrowserHistory({
    fs: { readFile: (file) => readFile(file, "utf8"), writeFile, rename, rm, stat, readdir },
    file: path.join(userDataPath, "browser-history.json"),
    partition,
    // A code only: never an address, a title or a path.
    onError: (code) => console.error(`browser-history.json: ${code}`),
  }));
  // HTML files on this Mac the person opens in the Browser, served from a scheme of their own in a session of their own, closed to the
  // network (browser-local.ts).
  const localPages = createLocalPages({
    key: localKey(path.join(userDataPath, "browser-local-key")),
    session: () => session.fromPartition(localPartition) as unknown as LocalSession,
  });
  const manager = (browserManager = createBrowserManager({
    partition,
    history: {
      visit: (url, title) => history.visit(url, title),
      retitle: (url, title) => history.retitle(url, title),
    },
    // The app that opens a link of another scheme (mailto:, zoommtg: …), for JAI's card that asks before it opens.
    appForLink: (link) => app.getApplicationNameForProtocol(link).replace(/\.app$/i, ""),
    openApp: (link) => void shell.openExternal(link).catch(() => {}),
    local: localPages,
    getSession: (name) => session.fromPartition(name) as unknown as SessionLike,
    createView: views.createView,
    placeView: views.placeView,
    removeView: views.removeView,
    pointingShield: views.pointingShield,
    // The two corners over the bottom of the page on show, which is square: the container's rounded bottom is drawn by them.
    corners: views.corners,
    // An agent's tab is kept while its chat works a turn that has used it (or a call is running); the manager decides that from this and
    // from its own record of the calls, so nothing more is said here. A person's views have nothing of the app's to protect them but
    // being the shown tab, which the manager knows.
    chatWorking: (chatId) => engine.isChatRunning(chatId),
    // The memory the web views' own processes hold, from Electron's metrics; over the limit, the sweep closes the one used longest ago.
    memoryBytes: (processIds) => processBytes(app.getAppMetrics(), processIds),
    memoryLimitBytes: viewMemoryLimit(totalmem()),
    // Found once, when an agent's tab is made: the chat whose pane will show it.
    chatTitle: (chatId) => engine.getChat(chatId).title,
    rootChatId: (chatId) => rootChatOf(chatId, (id) => engine.getChat(id).parentChatId),
    zoomFactor: () => window.webContents.getZoomFactor(),
    emit: (event) => {
      sendToWindow("jai:browser-event", event);
      if (event.type === "state") refreshMenu();
    },
    background: () => (nativeTheme.shouldUseDarkColors ? "#39393b" : "#ffffff"),
    forwardKey: (key) => sendToWindow("jai:browser-key", key),
    // A page's alert or confirm in a person's tab is answered quietly while the window is minimized or hidden.
    windowShown: () => windowOnScreen(window, app),
    // The sheet for a file chooser the person caused in an agent's tab, which the debugger keeps from opening a panel of its own.
    chooseFiles: (request) => openFilesSheet(dialog, window, request),
    // The sites' icons: asked for in the browser's own session, with no cookies, no referrer and nothing kept.
    icons: createIcons((url) =>
      net.request({
        url,
        session: browserSession,
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      }),
    ),
    // Every download is saved into the person's Downloads folder without asking, under a name that is not taken (a link counts as taken),
    // and marked as a file from the Internet by /usr/bin/xattr (argument list, no shell; at most four at a time). A file that has no mark is removed.
    downloads: {
      folder: app.getPath("downloads"),
      // Only "no such file" means free: any other answer fails the download rather than risk writing over a name.
      exists: createExists(lstatSync),
      stat: createStat(lstatSync),
      ...createXattr(execFile),
      remove: (file) => rm(file, { force: true }),
    },
    keyboard,
  }));
  // A site in a person's tab that asks for a certificate gets the one they choose on JAI's card; an invalid certificate is accepted on this
  // Mac (acceptsInvalidCertificate) and where the person chose Continue to the site.
  app.on("select-client-certificate", (event, contents, url, list, callback) => {
    manager.chooseClientCertificate(
      event,
      contents,
      url,
      list,
      callback as (certificate?: unknown) => void,
    );
  });
  app.on(
    "certificate-error",
    (event, contents, url, _error, certificate, callback, isMainFrame) => {
      manager.answerCertificateError(event, contents, url, isMainFrame, callback, certificate);
    },
  );
  // The Browser's cookie store, which the Chrome cookie import writes into.
  const browserSession = session.fromPartition(partition);
  // The Chrome cookie import. Copies of Chrome's cookie file go in a private folder of the system temporary one, and a crash can leave one:
  // those older than ten minutes are removed now.
  const chromeCookies = createChromeCookies({
    fs: { copyFile, mkdtemp, rm, readdir, lstat, stat },
    tmpRoot: tmpdir(),
    openDatabase: (file) => new DatabaseSync(file),
    now: () => Date.now(),
    uid: process.getuid?.() ?? -1,
  });
  void chromeCookies.sweep().catch(() => {});
  cookieImport = createCookieImport({
    chromeProfilesEnv: {
      home: homedir(),
      readFile: (file) => readFile(file),
      exists: createFileExists((file) => stat(file)),
    },
    chromeCookies,
    keychain: createSecurityRunner(spawn, process.env),
    cookies: browserSession.cookies as unknown as ImportCookies,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    emit: (progress) => {
      const safe = cookieProgressForWindow(progress);
      if (safe) sendToWindow("jai:cookies-progress", safe);
    },
    // Codes and counts only: never a site, a cookie or a path.
    log: (code, counts) =>
      console.log(`cookie import: ${code}${counts ? ` ${JSON.stringify(counts)}` : ""}`),
    // `process.defaultApp` also picks the partition: a run from source has no cookie encryption.
    encrypted: !process.defaultApp,
  });
  const browserIpc = createBrowserIpc({
    manager,
    history,
    cookies: cookieImport,
    mainContents: () => window?.webContents,
    browsers: () => openTargets.browsers(),
    openLinkWith: (href, browser) => openTargets.openLinkWith(href, browser),
    writeClipboard: (text) => clipboard.writeText(text),
    popupMenu: (items, at) =>
      new Promise((resolve) => {
        let chosen: string | null = null;
        const rows = (list: typeof items): Electron.MenuItemConstructorOptions[] =>
          list.flatMap((item) => [
            ...(item.separatorBefore ? [{ type: "separator" as const }] : []),
            {
              label: item.label,
              enabled: item.enabled,
              ...(item.checked === undefined
                ? {}
                : { type: "radio" as const, checked: item.checked }),
              ...(item.submenu
                ? { submenu: rows(item.submenu) }
                : {
                    click: () => {
                      chosen = item.id;
                    },
                  }),
            },
          ]);
        const menu = Menu.buildFromTemplate(rows(items));
        const zoom = window.webContents.getZoomFactor();
        menu.popup({
          window,
          x: Math.round(at.x * zoom),
          y: Math.round(at.y * zoom),
          callback: () => setTimeout(() => resolve(chosen), 30),
        });
      }),
  });
  registerBrowserIpc(ipcMain, browserIpc, refreshMenu);
  refreshMenu();
  // Ghost mode (docs/design/ghost-mode.md): the window is protected; ⇧⌘J, the View menu, the menu bar icon and Settings switch it; the macOS
  // banners are paused. One press may be answered by the global shortcut and the menu's accelerator at once: it counts once.
  const trayIcons = path.join(import.meta.dirname, "tray");
  let startGhost = () => {};
  const trayImage = (file: string) => {
    const image = nativeImage.createFromPath(path.join(trayIcons, file));
    image.setTemplateImage(true);
    return image;
  };
  const birdUrl = (file: string) =>
    `data:image/png;base64,${readFileSync(path.join(trayIcons, file.replace(".png", "@2x.png"))).toString("base64")}`;
  const hud = createGhostHud({
    create: () =>
      new BrowserWindow({
        show: false,
        width: 220,
        height: 64,
        frame: false,
        transparent: true,
        hasShadow: false,
        focusable: false,
        skipTaskbar: true,
        resizable: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      }),
    birds: () => ({ on: birdUrl("jai-ghostTemplate.png"), off: birdUrl("jaiTemplate.png") }),
    jaiInFront: () => Boolean(window && !window.isDestroyed() && window.isFocused()),
  });
  const pressGhost = singleToggle(() => engine.setSetting("ghostMode", !ghostOn()));
  /** A press of ⇧⌘J in any app answers with the HUD, unless JAI is in front, where the switch, the menu's check and the toolbar already change. */
  const pressShortcut = () => {
    if (pressGhost()) void hud.show(ghostOn()).catch(() => {});
  };
  // A picture of the screen (docs/design/fullscreen-overlay.md): the composer's Attach screen and the menu bar icon's Ask About This Screen.
  const screenCapture = createScreenCapture({
    access: () => systemPreferences.getMediaAccessStatus("screen"),
    sources: (thumbnailSize) =>
      desktopCapturer.getSources({ types: ["screen"], thumbnailSize, fetchWindowIcons: false }),
  });
  const screenFlow = createScreenIpc({
    capture: screenCapture,
    engine,
    mainContents: () => window?.webContents,
    windowDisplay: () => screen.getDisplayMatching(window.getBounds()),
    pointerDisplay: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()),
    windowVisible: () => Boolean(window && !window.isDestroyed() && window.isVisible()),
    // JAI's window leaves the picture without leaving the screen's layout or the keyboard: it is made clear for the moment the system
    // takes the picture, and given a moment to be gone from what the system composes.
    stepAside: async () => {
      window.setOpacity(0);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return () => {
        if (!window.isDestroyed()) window.setOpacity(1);
      };
    },
    show: showWindow,
    // The page reads what the menu path left when it is told, and again as it starts, so a window that was still loading misses nothing.
    poke: () => {
      if (!window || window.isDestroyed()) return;
      const contents = window.webContents;
      if (contents.isLoading())
        contents.once("did-finish-load", () => sendToWindow("jai:screen-ask", null));
      else sendToWindow("jai:screen-ask", null);
    },
  });
  registerScreenIpc(ipcMain, screenFlow);
  // Quit JAI asks only while chats or agents are working (quit-guard.ts); a Mac that is shutting down is never asked.
  quitGuard = createQuitGuard({
    work: () => countWork(engine.quitCheckChats(), (id) => engine.listAgents(id)),
    confirm: async (detail) => {
      // The question is a window of the system's: JAI is brought forward first, or it could wait unseen behind another app.
      if (process.platform === "darwin") app.focus({ steal: true });
      const options = {
        type: "question" as const,
        message: "Quit JAI?",
        detail,
        buttons: ["Cancel", "Quit JAI"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      };
      const { response } =
        window && !window.isDestroyed() && window.isVisible()
          ? await dialog.showMessageBox(window, options)
          : await dialog.showMessageBox(options);
      return response === 1;
    },
  });
  powerMonitor.on("shutdown", () => {
    quitConfirmed = true;
  });
  const menuBarIcon = createGhostTray({
    image: trayImage,
    create: (image) => new Tray(image as Electron.NativeImage),
    menu: (items) => Menu.buildFromTemplate(items as Electron.MenuItemConstructorOptions[]),
    ghost: ghostOn,
    onTop,
    toggleOnTop: () => engine.setSetting("keepOnTop", !onTop()),
    windowVisible: () => Boolean(window && !window.isDestroyed() && window.isVisible()),
    screenReady: () => systemPreferences.getMediaAccessStatus("screen") === "granted",
    askScreen: () => void screenFlow.ask(),
    toggleGhost: () => void pressGhost(),
    openWindow: () => showWindow(),
    hideWindow: () => {
      if (window && !window.isDestroyed()) window.hide();
    },
    openSettings: () => {
      showWindow();
      sendToWindow("jai:open-settings", null);
    },
    quit: () => app.quit(),
  });
  const ghostShortcut = createGhostShortcut({
    globalShortcut,
    toggle: pressShortcut,
    changed: () => sendToWindow("jai:ghost-status", { shortcut: ghostShortcut.registered() }),
  });
  ipcMain.handle("jai:ghost-status", () => ({ shortcut: ghostShortcut.registered() }));
  let lastGhost = ghostOn();
  const applyGhostSettings = () => {
    const settings = engine.getSettings();
    applyGhost();
    applyOnTop();
    // Banners already up when the mode turns on are closed (one moved to Notification Center may stay).
    if (settings.ghostMode === true && !lastGhost) notifications.closeAll();
    // The check that Ghost mode held off.
    if (settings.ghostMode !== true && lastGhost) void updateCheck?.check();
    lastGhost = settings.ghostMode === true;
    menuBarIcon.refresh();
    refreshMenu();
    sendToWindow("jai:settings-changed", settings);
  };
  engine.on("settings", applyGhostSettings);
  // Once the window is made (below): the icon follows it, and the shortcut and the icon start. The icon is always there, from here to quit.
  // It is rebuilt when JAI comes back to the front too, since Screen Recording may have been changed in System Settings meanwhile.
  startGhost = () => {
    window.on("show", () => menuBarIcon.refresh());
    window.on("hide", () => menuBarIcon.refresh());
    window.on("focus", () => menuBarIcon.refresh());
    ghostShortcut.register();
    menuBarIcon.show();
  };
  app.on("will-quit", () => {
    ghostShortcut.unregister();
    menuBarIcon.destroy();
    hud.dispose();
  });
  // Settings > Permissions: what macOS lets the commands of JAI's agents reach, and the two things the window may do about it. Only the
  // window's own page can call it (permissions-ipc.ts); the engine and the tools an agent calls are given nothing of it.
  registerPermissionsIpc(
    ipcMain,
    createPermissionsIpc({
      permissions: createPermissions({
        systemPreferences,
        openExternal,
        execFile,
        fs: { opendir },
        reminders,
        home: homedir(),
        bundleId: createBundleIdReader({ execFile, execPath: process.execPath }),
        // A run from source (`electron .`) is Electron's app, not JAI's: its bundle id must never reach `tccutil`.
        fromSource: Boolean(process.defaultApp),
        relaunch: () => app.relaunch(),
        // The page asked first (Reopen JAI… names what it stops), so quitting does not ask again.
        quit: () => {
          quitConfirmed = true;
          app.quit();
        },
      }),
      mainContents: () => window?.webContents,
    }),
  );
  // Undo on a change card: a click only, no tool reaches it.
  ipcMain.handle(
    "jai:planner-undo",
    chatHandler((_event, chatId, callId) => {
      if (typeof chatId !== "string" || typeof callId !== "string") throw new Error("Invalid undo");
      return engine.undoPlannerChange(chatId, callId);
    }),
  );
  ipcMain.handle("jai:decision-answer", (_event, id, option) => chat.answerDecision(id, option));
  ipcMain.handle("jai:folder-create", async (_event, name, parentId, folder) =>
    chat.createFolder(name, parentId, await pathPermissions.allowedFolder(folder)),
  );
  ipcMain.handle("jai:folder-rename", (_event, id, name) => chat.renameFolder(id, name));
  ipcMain.handle("jai:folder-remove", (_event, id) => chat.removeFolder(id));
  ipcMain.handle("jai:folder-restore", (_event, id) => chat.restoreFolder(id));
  ipcMain.handle("jai:folder-move", (_event, id, before, parentId) =>
    chat.moveFolder(id, before, parentId),
  );
  ipcMain.handle("jai:folder-workspace", async (_event, id, folder) => {
    const current = await engine.folderWorksIn(id);
    return engine.setFolderWorkspace(
      id,
      await pathPermissions.allowedFolder(folder, current.own ? current.folder : null),
    );
  });
  ipcMain.handle("jai:folder-works-in", (_event, id) => engine.folderWorksIn(id));
  ipcMain.handle("jai:chat-works-in", (_event, id) => engine.chatWorkspace(id));
  ipcMain.handle("jai:chat-move", (_event, id, folderId, before) =>
    chat.moveChat(id, folderId, before),
  );
  if (installedHost) {
    const host = installedHost;
    const providerLineage = (id: string) => {
      const lineage = host.lineageForProvider(id);
      if (!lineage) throw new Error("Install and connect the provider from Marketplace.");
      return lineage;
    };
    ipcMain.handle("jai:provider-status", async () => {
      const subscriptions = await host.transport.subscriptionStatuses();
      const keyed: ProviderStatus[] = [];
      for (const provider of ["openrouter", "orcarouter"]) {
        const lineage = host.lineageForProvider(provider);
        if (lineage) {
          const result = await host.modelSettings(lineage, { kind: "status" });
          if (Array.isArray(result)) keyed.push(...(result as ProviderStatus[]));
        }
      }
      return [...subscriptions, ...keyed];
    });
    ipcMain.handle("jai:provider-sign-in", async (_event, id, accountId) => {
      if (typeof id !== "string" || (accountId !== undefined && !validAccountId(accountId)))
        throw new Error("Invalid provider account");
      return host.modelSettings(providerLineage(id), { kind: "signIn", accountId });
    });
    ipcMain.handle("jai:provider-sign-out", async (_event, id, accountId) => {
      if (typeof id !== "string" || !validAccountId(accountId))
        throw new Error("Invalid provider account");
      return host.modelSettings(providerLineage(id), { kind: "signOut", accountId });
    });
    ipcMain.handle("jai:chatgpt-accounts", async () => {
      const lineage = host.lineageForProvider("codex");
      if (!lineage) return [];
      const accounts = (await host.modelSettings(lineage, {
        kind: "listAccounts",
      })) as ProviderAccountSummary[];
      return accounts.map((account) => ({
        id: account.id,
        name: account.label || account.email || "ChatGPT",
        connected: account.connected,
        inUse: Boolean(account.inUse),
      }));
    });
    ipcMain.handle("jai:chatgpt-use-account", async (_event, accountId, chatId, replyId) => {
      if (!validAccountId(accountId)) throw new Error("Choose a ChatGPT account");
      await host.modelSettings(providerLineage("codex"), { kind: "useAccount", accountId });
      if (typeof chatId === "string" && typeof replyId === "string")
        engine.sendAgain(chatId, replyId);
    });
    ipcMain.handle("jai:provider-save-key", async (_event, id, input) => {
      const key = typeof input === "string" ? input.trim() : "";
      if (typeof id !== "string" || !/^[!-~]{1,1024}$/.test(key))
        throw new Error("Enter a valid API key");
      return host.modelSettings(providerLineage(id), { kind: "saveKey", key });
    });
    ipcMain.handle("jai:provider-remove-key", async (_event, id) => {
      if (typeof id !== "string") throw new Error("Unknown provider");
      return host.modelSettings(providerLineage(id), { kind: "removeKey" });
    });
    const toolLineage = (key: string) => {
      const item = host.marketplace
        .listInstalled()
        .lineages.find(
          (entry) =>
            entry.status === "ready" &&
            entry.manifest.kinds.includes("tool") &&
            entry.manifest.settings.some(
              (setting) => setting.id === key && setting.type === "secret",
            ),
        );
      if (!item) throw new Error("Install the tool from Marketplace.");
      return item.lineage;
    };
    const toolKeys = {
      getKey: host.toolKey,
      setKey: async (key: string, value: string) =>
        host.setPluginSetting(toolLineage(key), key, value),
      removeKey: async (key: string) => host.setPluginSetting(toolLineage(key), key, null),
    };
    ipcMain.handle("jai:tool-plugins", () => toolPluginsView(engine, toolKeys));
    ipcMain.handle("jai:tool-plugin-choose", (_event, _family, tag) => {
      if (typeof tag !== "string") throw new Error("Invalid tool choice");
      const item = host.marketplace
        .listInstalled()
        .lineages.find(
          (entry) =>
            entry.status === "ready" &&
            entry.manifest.choices.some((choice) => choice.kind === "tool" && choice.tag === tag),
        );
      if (!item) throw new Error("Tool choice unavailable");
      return host.marketplace.changeChoice({ lineage: item.lineage, kind: "tool", tag });
    });
    ipcMain.handle("jai:tool-secret-save", (_event, key, value) => {
      if (typeof key !== "string" || typeof value !== "string")
        throw new Error("Invalid tool setting");
      return toolKeys.setKey(key, value.trim());
    });
    ipcMain.handle("jai:tool-secret-remove", (_event, key) => {
      if (typeof key !== "string") throw new Error("Invalid tool setting");
      return toolKeys.removeKey(key);
    });
  } else {
    ipcMain.handle("jai:provider-status", async () => {
      const statuses = await providerStatuses({ transport, keyedRouters: keyedRouters! });
      // Claude Code signs in outside JAI. Refresh the model list after checking its login.
      transport.invalidateRoutes();
      return statuses;
    });
    const planWelcomeFile = path.join(userDataPath, "chatgpt-plan-welcome");
    let planWelcomeShown = existsSync(planWelcomeFile);
    ipcMain.handle("jai:provider-sign-in", async (_event, provider, profileId) => {
      if (!subscriptionProviders.has(provider)) throw new Error("Unknown subscription provider.");
      if (profileId !== undefined && !validAccountId(profileId))
        throw new Error("Invalid account.");
      await transport.signIn(subscriptionAuth, provider, profileId);
      if (
        provider === "codex" &&
        !planWelcomeShown &&
        window &&
        !window.isDestroyed() &&
        (await chatgptAccounts!.list()).some((account) => account.connected)
      ) {
        planWelcomeShown = true;
        const welcome = await dialog
          .showMessageBox(window, {
            type: "info",
            message: "You’re using your ChatGPT plan",
            detail:
              "Eligible model requests use your ChatGPT plan. Review usage and limits in your ChatGPT account settings. Background work requires separate permission.",
            buttons: ["Got it", "Manage usage"],
          })
          .catch(() => null);
        if (!welcome) {
          planWelcomeShown = false;
          return;
        }
        await writeFile(planWelcomeFile, "shown\n", { mode: 0o600, flag: "wx" }).catch(() => {});
        if (welcome.response === 1)
          await openExternal("https://chatgpt.com/settings/usage").catch(() => {});
      }
    });
    // Signing out removes the account with its credentials; the same call removes one that is already signed out.
    const signOutAccount = new Map<string, (profileId: string) => Promise<unknown>>([
      ["codex", chatgptAccounts!.removeAccount],
      ["claude", claude!.removeAccount],
      ["antigravity", google!.removeAccount],
    ]);
    ipcMain.handle("jai:provider-sign-out", async (_event, provider, profileId) => {
      const signOut = signOutAccount.get(provider);
      if (!signOut || !validAccountId(profileId))
        throw new Error("Choose a provider account to sign out.");
      await signOut(profileId);
      transport.forgetAccount(provider, profileId);
    });
    ipcMain.handle("jai:chatgpt-accounts", async () =>
      (await chatgptAccounts!.list()).map((a) => ({
        id: a.id,
        name: a.label || a.email || "ChatGPT",
        connected: a.connected,
        inUse: Boolean(a.inUse),
      })),
    );
    // The user's pick, and only theirs: the account every turn runs on (docs/chatgpt-account-plan.md). With a chat and its ended reply,
    // that reply is sent again on it.
    ipcMain.handle("jai:chatgpt-use-account", async (_event, profileId, chatId, replyId) => {
      if (!validAccountId(profileId)) throw new Error("Choose an OpenAI account.");
      await chatgptAccounts!.useAccount(profileId);
      transport.invalidateRoutes();
      try {
        // Before accountChanged, so this reply is not also picked up as one waiting for its limit.
        if (typeof chatId === "string" && typeof replyId === "string")
          engine.sendAgain(chatId, replyId);
      } finally {
        void engine.accountChanged();
      }
    });
    ipcMain.handle("jai:provider-save-key", async (_event, provider, input) => {
      if (!routerProviders.has(provider)) throw new Error("Unknown API key provider.");
      const key = typeof input === "string" ? input.trim() : "";
      if (!/^[!-~]{1,1024}$/.test(key)) throw new Error("Enter a valid API key.");
      await keyedRouters!.validateKey(provider, key);
      await keyStore!.setKey(provider, key);
      transport.invalidateRoutes();
    });
    ipcMain.handle("jai:provider-remove-key", async (_event, provider) => {
      await keyStore!.removeKey(provider);
      transport.invalidateRoutes();
    });
    installToolPlugins(ipcMain, engine, toolKeyStore!);
  }
  // Dictation (docs/voice-plan.md): the window's page may have the microphone, for audio only, and nothing may have the camera; main runs the
  // on-device speech helper. Only the window's own page can call it (speech.ts).
  installMediaPermission(session.defaultSession, () => window?.webContents);
  dictation = createDictation({
    // Built by `pnpm build` next to main.js (scripts/build-speech-helper.mjs), and shipped in the package.
    helper: new SpeechHelper({ binary: path.join(import.meta.dirname, "speech-helper") }),
    mainContents: () => window?.webContents,
  });
  registerDictationIpc(ipcMain, dictation);
  // Opened at login for its schedules, JAI stays out of sight until it is clicked.
  const openedAtLogin = installed && app.getLoginItemSettings().wasOpenedAtLogin === true;
  const mac = process.platform === "darwin";
  const osRelease = release();
  const surfaceSupported = supportsWindowSurface(process.platform, osRelease);
  const readDisplaySurface = () => ({
    dark: nativeTheme.shouldUseDarkColors,
    reduceTransparency: surfaceSupported && nativeTheme.prefersReducedTransparency,
    increaseContrast: surfaceSupported && nativeTheme.shouldUseHighContrastColors,
    themeGround,
  });
  const initialDisplay = readDisplaySurface();
  const initialSurface = windowSurfaceFor(process.platform, initialDisplay, osRelease);
  window = new BrowserWindow({
    // Shown only once it is protected (Ghost mode) and set to show over full-screen apps (below), so no frame of it is ever captured.
    show: false,
    focusable: !hiddenInstalledFixture,
    width: 1100,
    height: 760,
    minWidth: 680,
    minHeight: 500,
    title: "JAI",
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 13, y: 12 },
    backgroundColor: windowBackgroundColor(process.platform, initialDisplay, osRelease),
    ...(mac
      ? {
          visualEffectState: "followWindow",
          ...(initialSurface === "vibrant" ? { vibrancy: "sidebar" } : {}),
        }
      : process.platform === "win32" && initialSurface === "vibrant"
        ? { backgroundMaterial: "mica" }
        : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // For the Files pane's HTML pages alone: every webview is checked as it attaches (html-preview.ts).
      webviewTag: true,
    },
  });
  htmlPreviews.guard(window.webContents);
  applyGhost();
  if (process.platform === "darwin") {
    // JAI is visible on every Space, including a full-screen app's, until it is hidden (docs/design/fullscreen-overlay.md). The
    // process-type switch this call does by default is skipped: it hides the window and the Dock, and JAI is to stay a regular app.
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // Over the window of a full-screen app, which is not in JAI's Space, the level keeps JAI above it when that app is clicked; only while
    // Keep JAI on Top is on.
    applyOnTop();
  }
  if (!openedAtLogin) showWindow();
  startGhost();
  // Closing the window hides it: JAI keeps running for its schedules until it quits (⌘Q).
  window.on("close", (event) => {
    if (appQuitting) return;
    event.preventDefault();
    window?.hide();
  });
  window.on("closed", () => {
    core.changes.dispose();
    dictation?.cancel();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) orderedHost.close();
  });
  window.webContents.on("render-process-gone", () => orderedHost.close());
  const mainWindow = window;
  const pagePath = path.join(import.meta.dirname, "renderer.html");
  const pageUrl = pathToFileURL(pagePath).href;
  const surface = createWindowSurface({
    platform: process.platform,
    osRelease,
    initial: initialDisplay,
    read: readDisplaySurface,
    setBackgroundColor: (color) => mainWindow.setBackgroundColor(color),
    setVibrancy: (material) => mainWindow.setVibrancy(material),
    setBackgroundMaterial: (material) => mainWindow.setBackgroundMaterial(material),
    publish: (state) => sendToWindow("jai:window-surface", state),
  });
  refreshThemeSurface = surface.refresh;
  ipcMain.handle("jai:window-surface", (event) => {
    if (!isTrustedSender(event, mainWindow.webContents) || event.senderFrame?.url !== pageUrl)
      throw new Error("Invalid window surface request");
    return surface.current();
  });
  ipcMain.handle("jai:window-theme", (event, value: unknown) => {
    if (
      !isTrustedSender(event, mainWindow.webContents) ||
      event.senderFrame?.url !== pageUrl ||
      !isWindowTheme(value)
    )
      throw new Error("Invalid window theme");
    nativeTheme.themeSource = value;
    surface.refresh();
  });
  nativeTheme.on("updated", surface.refresh);
  mainWindow.on("focus", surface.refresh);
  mainWindow.on("show", surface.refresh);
  const accessibility = mac
    ? systemPreferences.subscribeWorkspaceNotification(
        "NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification",
        surface.refresh,
      )
    : undefined;
  // Electron does not promise an updated event for Reduce Transparency or Windows Transparency effects. Recheck only on a visible window.
  const displayCheck = surfaceSupported
    ? setInterval(() => {
        if (mainWindow.isVisible() && !mainWindow.isMinimized()) surface.refresh();
      }, 1000).unref()
    : undefined;
  mainWindow.once("closed", () => {
    ipcMain.removeHandler("jai:window-surface");
    ipcMain.removeHandler("jai:window-theme");
    nativeTheme.removeListener("updated", surface.refresh);
    refreshThemeSurface = undefined;
    if (accessibility !== undefined)
      systemPreferences.unsubscribeWorkspaceNotification(accessibility);
    clearInterval(displayCheck);
  });
  // A reload or a crash of the window's page leaves no pane to say where a native view goes: none may stay up over the new page.
  // The page that started a cookie import is gone with its sheet, which was to show the macOS prompt's guidance and the result: the import
  // stops after the site it is on (a wait for the Keychain ends at once). Its cancel is a no-op when none runs.
  // A waiting message the page had open for editing is not held for an editor that is gone (docs/design/message-queue.md).
  watchMainPage(window.webContents, () => {
    browserManager?.hideViews();
    cookieImport?.cancel();
    engine.releaseQueueHolds();
    // A dictation belongs to the page that started it: a reload or crash ends it and frees the microphone's helper.
    dictation?.cancel();
    // A status git is still working out is for a page that is not there any more.
    files?.cancelAllGit();
    pathPermissions.clear();
    // The shells and their native access grants belong to the page that created them.
    terminalPermissions.revoke();
    void terminals?.closeAll();
  });
  // A page that went (a crash, or killed from outside) is loaded again; one that goes again at once is not, and the window says so.
  recoverMainPage(window.webContents, {
    giveUp: () => void window?.loadURL(stoppedPage).catch(() => {}),
  });
  // A minimized or hidden window hides the person's tab: a dialog that is open there is answered quietly.
  watchWindow(window, () => browserManager?.windowChanged());
  // The holder window of the agent's views is never shown, and it would keep the app from seeing its last window close.
  window.on("closed", () => viewHost?.closeHolder());
  // ⌘Z reaches the page as a request too: it undoes a deleted chat when no text field has focus; text fields keep their own undo.
  window.webContents.on("before-input-event", (_event, input) => {
    if (
      input.type === "keyDown" &&
      input.key.toLowerCase() === "z" &&
      (input.meta || input.control) &&
      !input.shift &&
      !input.alt
    )
      publish("jai:undo");
  });
  await window.loadFile(pagePath);
  setTimeout(() => engine?.pruneLogs({ force: true }), 0).unref();
  // Deliver events a restart left undelivered after the window and listeners are ready.
  engine.recover();
  schedulesHost.start();
  updateCheck?.start();
}

// Only the process owning this data directory may perform interrupted-run recovery.
// The Files pane's HTML pages (html-preview.ts) and the Browser's local pages (browser-local.ts): a scheme is only privileged when said so
// before the app is ready, and in one call (a second call replaces the first).
protocol.registerSchemesAsPrivileged([previewPrivileges, localPrivileges]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A second launch of JAI, or a click on its Dock icon or opening it again from Finder, Spotlight or Launchpad while it runs, shows the
  // window.
  app.on("second-instance", (_event, argv) => {
    if (installedPluginConfig) for (const arg of argv) nativeInstallIntents.offer(arg);
    showWindow();
  });
  app.on("activate", showWindow);
  app
    .whenReady()
    .then(start)
    .catch(async (error) => {
      console.error(error);
      // The start failed, so quitting asks nothing more.
      quitConfirmed = true;
      try {
        await showStartFailure(error, {
          suppressed: hiddenInstalledFixture,
          quitting: appQuitting,
          focus: () => {
            if (process.platform === "darwin") app.focus({ steal: true });
          },
          version: app.getVersion(),
          dataFolder: app.getPath("userData"),
          showMessageBox: (options) => dialog.showMessageBox(options),
          openPath: (folder) => shell.openPath(folder),
          writeClipboard: (text) => clipboard.writeText(text),
        });
      } catch (failure) {
        console.error(failure);
      } finally {
        app.quit();
      }
    });
  let quitting = false;
  let cleanupComplete = false;
  app.on("before-quit", (event) => {
    if (cleanupComplete) return;
    event.preventDefault();
    if (quitting) return;
    // Work is running: the question comes first, before anything is stopped. Cancel leaves JAI as it was.
    if (!quitConfirmed) {
      const answer = quitGuard?.check();
      if (answer) {
        void answer.then((quit) => {
          if (!quit) return;
          quitConfirmed = true;
          app.quit();
        });
        return;
      }
    }
    quitting = true;
    appQuitting = true;
    clearInterval(marketplacePoll);
    updateCheck?.stop();
    schedulesHost?.stop();
    changes?.dispose();
    dictation?.cancel();
    files?.cancelAllGit();
    void terminals?.closeAll();
    subscriptionAuth?.cancelSignIns();
    // A cookie import that is running is cancelled (after the site it is on, if it has begun to set cookies) and waited for, but not for long.
    const importStopped = withCap(
      Promise.resolve(cookieImport?.stop()).catch((error) => console.error(error)),
      2000,
    );
    // The addresses visited are written once the import has stopped; a slow disk holds the quit for little. Its time begins once the import
    // is done, so that a slow import leaves it its own.
    const historyFlushed = importStopped.then(() =>
      withCap(
        Promise.resolve(browserHistory?.flush()).catch((error) => console.error(error)),
        2000,
      ),
    );
    // A download that is whole and is being marked as from the Internet keeps its mark: it is waited for, but not for long.
    const marked = withCap(
      Promise.resolve(browserManager?.sealed()).catch((error) => console.error(error)),
      2000,
    );
    browserManager?.dispose();
    Promise.all([
      marked,
      Promise.resolve(installedHost ? installedHost.close() : engine?.shutdown()).catch((error) =>
        console.error(error),
      ),
      historyFlushed,
      importStopped,
    ]).finally(() => {
      cleanupComplete = true;
      app.quit();
    });
  });
  // Closing the window hides it and JAI keeps running (replies, agents, schedules and notices go on): only Quit JAI ends it. With no
  // listener, Electron quits when every window is gone, so there is one that does nothing.
  app.on("window-all-closed", () => {});
}
