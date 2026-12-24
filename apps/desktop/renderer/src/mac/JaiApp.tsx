import { OVERLAY, isOpen } from "./overlays";
import { benchRender } from "./bench";
import * as React from "react";
import type { Ref } from "@jai/plugin-api/refs";
import type { OfficialChatSnapshot } from "@jai/chat-state/ordered-session";
import { addRef, newRefId, setAttachHandler, setOpenChat } from "./refStore";
import { screenChat, setScreenChat } from "./screenChat";
import { ListChecks } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import {
  ChatSidebar,
  type SidebarFolder,
  type SidebarLayout,
  type SidebarStore,
} from "./ChatSidebar";
import { WorkingFolderDialog, WorksIn, type WorkingFolderTarget } from "./WorkingFolder";
import { inheritedFolder } from "./folderPaths";
import { UndoToast } from "./UndoToast";
import { JaiMenu } from "./JaiMenu";
import { MacFrame } from "./MacFrame";
import { GitHubRepoContext } from "./ChatTranscript";
import { ChatSessionView, forgetScrollPosition } from "./ChatSessionView";
import { RouteDetails } from "./RouteDetails";
import { SessionShellContext, type SessionShell } from "./SessionShell";
import { AgentRefsContext, type AgentRefs, type Received } from "./AgentRefs";
import {
  JobHost,
  AgentsListHost,
  JobRefsContext,
  listedJobs,
  useJobsValue,
  type JobRefs,
} from "./JobsHost";
import { createJobsStore, type JobsAPI } from "./jobsStore";
import {
  chatStore,
  useChatSummaries,
  useChatSummary,
  type Chat,
  type ChatEvent,
} from "./chatStore";
import { useChatAttention } from "./chatAttention";
import { thumbStore } from "./thumbStore";
import { agentStore, useChatAgents } from "./agentStore";
import {
  ChatIdContext,
  LinkRouteContext,
  OpenChatContext,
  PathRouteContext,
  type LinkRoute,
} from "./LinkMenu";
import {
  ScheduleChatHost,
  askAboutRun,
  scheduleChatTab,
  shownScheduleChat,
} from "./ScheduleChatHost";
import { PlannerHost, shownPlannerChat } from "./PlannerHost";
import { PlannerEntry, type PlannerView } from "./Planner";
import { CalendarPaneHost, TodosPaneHost, type CalendarAt } from "./PlannerPanesHost";
import { NO_PREFS, PlannerActionsContext } from "./PlannerCards";
import { PlannerEditing } from "./PlannerEditing";
import type { PlannerDrag } from "./Planner";
import { ensureChat } from "./ScheduleChatHost";
import { ScheduleRunsHost, scheduleRunsTab } from "./ScheduleRunsHost";
import type { PlannerPrefs } from "@jai/plugin-api/contracts";
import { createNotificationRules, type Deed } from "./notificationRules";
import { createNotificationCenter, type NotifyAPI } from "./notificationCenter";
import { NotificationHost } from "./NotificationHost";
import type { Located } from "./filePaths";
import { BrowserHost, type BrowserAPI } from "./BrowserHost";
import { BrowserSheetsProvider } from "./BrowserSheets";
import { OpenPermissionsContext } from "./ComposerMic";
import type { DictationAPI } from "./useDictation";
import { createLinkRoute } from "./linkRoute";
import { closeChatTabs, createBrowserTabs, tabsToClose, workingIn } from "./browserTabs";
import type { FileLinkAPI } from "./filePaths";
import type { RefCard, RefStatus } from "./githubRefs";
import { AttachmentPreviewDialog, type TranscriptAttachment } from "./AttachmentUI";
import {
  CLIENT_MAX_UPLOAD_BYTES,
  cleanIpcErrorMessage,
  toTranscriptAttachment,
} from "./attachmentHelpers";
import {
  InspectorPane,
  PaneActions,
  agentsTab,
  browserTab,
  calendarTab,
  filesTab,
  terminalTab,
  todosTab,
  type PaneTab,
} from "./InspectorPanes";
import { FilesHost } from "./FilesHost";
import { splitMin } from "./filesRules";
import { TerminalHost } from "./TerminalHost";
import { createTerminalRegistry, type TerminalRegistry } from "./terminalRegistry";
import type { TermAPI } from "./terminalApi";
import { readTerminalTheme } from "./terminalTheme";
import { loadChunk } from "./chunks";
import { useChatInspectorWidth } from "./inspectorWidths";
import {
  inspectorOpenKey,
  newTabTarget,
  paneIds,
  paneShortcut,
  type PaneId,
} from "./inspectorRules";
import type { FilesAPI } from "./filesApi";
import { AgentPaneHost } from "./AgentHost";
import { listOrder, type ArchiveFocus, type WorkListView } from "./AgentPane";
import { archiveTarget } from "./workList";
import { RunBack, RunOrigin, SchedulesEntry } from "./Schedules";
import {
  OPEN_SCHEDULE_EVENT,
  useRunOfChat,
  SchedulesHost,
  hasScheduleChat,
  runOfChat,
  useSchedulesOverview,
  type SchedulesView,
} from "./SchedulesHost";
import { agentCards, type ListedAgent } from "./agentCards";
import { Spotlight } from "./Spotlight";
import { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import { PluginsDialog, type PluginsView } from "./PluginsDialog";
import { SetupPage, SourceSetupPage } from "./SetupPage";
import { SettingsDialog, type AppSettings, type ProviderSettingsAPI } from "./SettingsDialog";
import { MarketplaceReviewDialog } from "./Marketplace";
import { useMarketplace } from "./useMarketplace";
import { InstalledCapabilitiesContext, useMarketplaceCapabilities } from "./InstalledCapabilities";
import type { MarketplaceAPI } from "./marketplace-types";
import { countWork } from "./Permissions";
import {
  focusMessageField,
  screenProblemOf,
  setScreenProblem,
  type ScreenAPI,
} from "./ComposerScreen";
import type {
  AttachmentSummary,
  ChatSummary,
  ChatWorkspace,
  Route,
  RouteCooldown,
  ToolActivityEntry,
  ToolDetail,
} from "@jai/plugin-api/contracts";
import type { AccountChoiceAPI } from "./OtherAccount";
import { KeptPanes } from "./KeptPanes";
import { onScreen, returnTo } from "./visible";

/** Whether the panes kept for this group still have someone to belong to. */
const paneGroupExists = (group: string) =>
  group === "planner" || group.startsWith("schedule:") || Boolean(chatStore.getSummary(group));

const paneTabById: Record<PaneId, PaneTab> = {
  agents: agentsTab,
  browser: browserTab,
  files: filesTab,
  terminal: terminalTab,
};
// A chat with no agents has its inspector closed until it is asked for, so that has its own remembered choice (the key is the one the
// Browser alone used to have).
const noAgentsKey = "jai-inspector-open-browser";
const readNoAgentsOpen = () => {
  try {
    return localStorage.getItem(noAgentsKey) === "true";
  } catch {
    return false;
  }
};
const browserWidth = 420;
const terminalWidth = 420;
// The Planner's Calendar and Todos panes, as the boards draw them; dragged wider, the calendar is the full grid.
const plannerPaneWidth = 400;
// Whether the inspector is open on the Planner's page: open the first time, its own choice from then on.
const plannerPaneKey = "jai-planner-inspector-open";
const filesWidth = 600;
const inspectorKey = "jai-inspector-open";
const readInspectorOpen = () => {
  try {
    return localStorage.getItem(inspectorKey) !== "false";
  } catch {
    return true;
  }
};
type Agent = ListedAgent;
type API = Omit<ProviderSettingsAPI, "routes"> & {
  marketplace?: MarketplaceAPI;
  /** The menu bar icon's Settings…: the window is shown, and this opens Settings. */
  onOpenSettings?(callback: () => void): () => void;
  /** Attach screen, and the menu bar icon's Ask About This Screen (docs/design/fullscreen-overlay.md). */
  screen?: ScreenAPI;
  /** A notice the main process raised itself while Ghost mode paused its macOS banner: shown as a toast. */
  onPausedNotice?(
    callback: (notice: { key: string; title: string; body?: string; kind?: string }) => void,
  ): () => void;
  /** The main process settled one of those (a permission sheet was answered): its toast goes. */
  onNoticeCleared?(callback: (key: string) => void): () => void;
  openLink(href: string): Promise<boolean>;
  chatRepo(chatId: string): Promise<string | null>;
  githubRefStatus(
    refs: { owner: string; name: string; number: number }[],
  ): Promise<Record<string, RefStatus | null>>;
  githubRefCard(ref: { owner: string; name: string; number: number }): Promise<RefCard | null>;
  toolActivity(chatId: string): Promise<ToolActivityEntry[]>;
  toolDetail(chatId: string, callId: string): Promise<ToolDetail | null>;
  chooseFolder(): Promise<string | null>;
  setChatWorkspace(id: string, folder: string | null): Promise<Chat>;
  listChats(): Promise<Chat[]>;
  /** Every chat's summary (no transcript), in one call. */
  listChatSummaries(): Promise<ChatSummary[]>;
  renameChat(id: string, name: string): Promise<Chat>;
  deleteChat(id: string): Promise<void>;
  scheduleChatDelete(id: string): Promise<{ id: string; undoUntil: string }>;
  undoChatDelete(id: string): Promise<Chat>;
  onUndo(callback: () => void): () => void;
  windowSurface?(): Promise<unknown>;
  windowTheme?(value: "system" | "light" | "dark"): Promise<void>;
  themeRead?(): import("@tntfx/jai-theme").ThemeStoreSnapshot | null;
  themeWrite?(
    next: import("@tntfx/jai-theme").ThemeStore,
    revision: string,
  ): Promise<import("@tntfx/jai-theme").ThemeStoreSnapshot>;
  themePick?(): Promise<string | null>;
  onWindowSurface?(callback: (value: unknown) => void): () => void;
  createChat(title?: string, placement?: { folderId?: string; folderName?: string }): Promise<Chat>;
  markChatUsed(id: string): Promise<string>;
  getChat(id: string): Promise<Chat>;
  saveDraft(id: string, text: string): Promise<void>;
  saveDraftRefs(id: string, refs: readonly Ref[]): Promise<void>;
  listSkills(id: string): Promise<{ name: string; description: string }[]>;
  setPreferredRoute(id: string, route: string): Promise<void>;
  setPreferredEffort(id: string, effort: string): Promise<void>;
  send(
    id: string,
    text: string,
    preferred: string,
    options?: { attachmentIds?: string[]; now?: boolean; refs?: readonly Ref[] },
  ): Promise<Chat>;
  pickAttachments(chatId: string): Promise<{ added: AttachmentSummary[]; errors: string[] }>;
  addAttachmentBytes(
    chatId: string,
    payload: { filename: string; bytes: Uint8Array; mimeTypeHint?: string },
  ): Promise<AttachmentSummary>;
  removeAttachment(chatId: string, attachmentId: string): Promise<Chat>;
  previewAttachment(
    chatId: string,
    attachmentId: string,
    mode: "thumb" | "full",
  ): Promise<{ summary: AttachmentSummary; mimeType: string; bytes?: Uint8Array; text?: string }>;
  routes(): Promise<Route[]>;
  routeCooldowns(): Promise<RouteCooldown[]>;
  layout(): Promise<SidebarLayout>;
  createFolder(
    name: string,
    parentId: string | null,
    folder: string | null,
  ): Promise<SidebarLayout>;
  setFolderWorkspace(id: string, folder: string | null): Promise<SidebarLayout>;
  restoreFolder(id: string): Promise<SidebarLayout>;
  /** Where a chat's commands run, and where a folder's chats do. */
  chatWorkspace(id: string): Promise<ChatWorkspace>;
  folderWorksIn(id: string): Promise<ChatWorkspace>;
  renameFolder(id: string, name: string): Promise<SidebarLayout>;
  removeFolder(id: string): Promise<SidebarLayout>;
  answerDecision(id: string, option: number): Promise<Chat>;
  listAgents(chatId: string): Promise<Agent[]>;
  stopAgent(chatId: string): Promise<unknown>;
  /** An ended agent leaves its chat's Agents list (docs/design/agent-remove.md). */
  archiveAgent(chatId: string): Promise<unknown>;
  /** The Browser strip's Stop, for any chat: whether something was stopped (false: nothing was running). */
  stopTurn(chatId: string): Promise<boolean>;
  stopReply(id: string, replyId: string): Promise<boolean>;
  /** A chat's waiting messages (docs/design/message-queue.md). */
  sendQueuedNow(id: string, eventId: string): Promise<Chat>;
  undoSendQueuedNow(id: string, eventId: string): Promise<Chat>;
  editQueued(id: string, eventId: string, text: string): Promise<Chat>;
  holdQueued(id: string, eventId: string, held: boolean): Promise<void>;
  removeQueued(id: string, eventId: string): Promise<Chat>;
  restoreQueued(id: string, eventId: string): Promise<Chat>;
  resumeQueue(id: string): Promise<Chat>;
  resumeInbox(id: string): Promise<unknown>;
  moveFolder(id: string, before?: string, parentId?: string | null): Promise<SidebarLayout>;
  moveChat(id: string, folderId: string, before?: string): Promise<SidebarLayout>;
  recoverCore?(ids: string[], apply: (snapshot: OfficialChatSnapshot) => void): Promise<void>;
  onCoreRecovery?(callback: () => void): () => void;
  onChange(
    callback: (event: ChatEvent & { layout?: SidebarLayout; agents?: Agent[] }) => void,
  ): () => void;
};
declare global {
  interface Window {
    jai: API &
      NotifyAPI &
      FileLinkAPI &
      FilesAPI &
      JobsAPI &
      TermAPI &
      AccountChoiceAPI & { browser?: BrowserAPI; dictation?: DictationAPI };
  }
}
/** How long something moved or removed can be undone: as long as a deleted chat. */
const undoMs = 10_000;
const engineStore: SidebarStore = {
  load: () => window.jai.layout(),
  createFolder: (name, parentId, folder) =>
    window.jai.createFolder(name, parentId ?? null, folder ?? null),
  restoreFolder: (id) => window.jai.restoreFolder(id),
  renameFolder: (id, name) => window.jai.renameFolder(id, name),
  removeFolder: (id) => window.jai.removeFolder(id),
  moveFolder: (id, before, parentId) => window.jai.moveFolder(id, before, parentId),
  moveChat: (id, folderId, before) => window.jai.moveChat(id, folderId, before),
};

/** A chat's saved logs (Settings > Plugins > Logger): whether it has any, and Show Logs in Finder. */
const chatLogs = {
  has: (id: string) => window.jai.chatHasLogs(id),
  show: (id: string) => void window.jai.showLogs(id),
};
const chooseFolder = () => window.jai.chooseFolder();

/** A page of the main area that is not a chat (Planner, Schedules); a chat's page is under its id. */
const isPage = (group: string) => group.startsWith("page:");

/** Shallow-plus-nested equality for small IPC record lists (routes, cooldowns) without serializing every unchanged list. */
function sameRecords<T extends object>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as Record<string, unknown>;
    const y = b[i] as Record<string, unknown>;
    if (x === y) continue;
    const xKeys = Object.keys(x);
    if (xKeys.length !== Object.keys(y).length) return false;
    for (const key of xKeys) {
      const xv = x[key];
      const yv = y[key];
      if (Object.is(xv, yv)) continue;
      if (typeof xv === "object" && xv !== null && typeof yv === "object" && yv !== null) {
        if (JSON.stringify(xv) !== JSON.stringify(yv)) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

export function JaiApp() {
  if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchRender("JaiApp");
  // The shell reads summaries, which have no transcript. The open chat's full copy is read by the one component that draws it
  // (`ChatSessionView`): a reply that streams draws that and not this.
  const allSummaries = useChatSummaries();
  // A schedule's runs are chats the list leaves out (docs/design/schedules.md): they open from their schedule.
  const summaries = React.useMemo(
    () => allSummaries.filter((summary) => !summary.scheduleId && !summary.planner),
    [allSummaries],
  );
  // The chat picked in the list. It stays picked while the Planner's page is up, and is what leaving the page goes back to.
  const [picked, setActive] = React.useState("");
  const pickedRef = React.useRef(picked);
  pickedRef.current = picked;
  // Schedules in the main area, in place of a chat; null while a chat is on show.
  const [schedulesView, setSchedulesView] = React.useState<SchedulesView | null>(null);
  const schedulesViewRef = React.useRef(schedulesView);
  schedulesViewRef.current = schedulesView;
  // The Planner's page in the main area, in place of a chat (and of Schedules): its own chat, drawn by PlannerHost.
  const [plannerOpen, setPlannerOpen] = React.useState(false);
  const plannerOpenRef = React.useRef(plannerOpen);
  plannerOpenRef.current = plannerOpen;
  // The Planner's own chat, read the first time its page is up: its Browser, Agents, Files and Terminal panes are the inspector's there.
  const [plannerChat, setPlannerChat] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!plannerOpen || plannerChat) return;
    let live = true;
    const api = (window as unknown as { jai: { planner?: { open(): Promise<string> } } }).jai
      .planner;
    api
      ?.open()
      .then(async (id) => {
        await ensureChat(id);
        if (live) setPlannerChat(id);
      })
      // The page says why the chat can't be opened (PlannerHost.tsx).
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [plannerOpen, plannerChat]);
  // The chat whose things are on screen, the inspector's panes included.
  const active = plannerOpen && plannerChat ? plannerChat : picked;
  const panesReady = !plannerOpen || Boolean(plannerChat);
  React.useEffect(() => {
    if (schedulesView) setPlannerOpen(false);
  }, [schedulesView]);
  // The range the Planner's Calendar pane is on, kept while the window lives: a day view of today until it is moved.
  const [plannerAt, setPlannerAt] = React.useState<CalendarAt>({ view: "day" });
  const schedulesOverview = useSchedulesOverview();
  const attention = useChatAttention(summaries, active);
  const [settings, setSettings] = React.useState<AppSettings>();
  const [routes, setRoutes] = React.useState<Route[]>([]);
  const [cooldowns, setCooldowns] = React.useState<RouteCooldown[]>([]);
  const [resumingInbox, setResumingInbox] = React.useState<string | null>(null);
  const [stoppingReply, setStoppingReply] = React.useState<string | null>(null);
  const [resumingQueue, setResumingQueue] = React.useState<string | null>(null);
  const [dialog, setDialog] = React.useState<
    | { kind: "settings"; section?: "permissions" | "accounts" }
    | {
        kind: "plugins";
        view?: PluginsView;
        tab?: "installed" | "catalog";
        only?: "provider" | "tool";
      }
    | { kind: "route"; chatId: string; messageId: string }
    | null
  >(null);
  const returnFocus = React.useState(returnTo)[0];
  const [revision, setRevision] = React.useState(0);
  // The chat or the folder whose working folder is being chosen, and where the open chat works.
  const [workingFolder, setWorkingFolder] = React.useState<WorkingFolderTarget | null>(null);
  const [worksIn, setWorksIn] = React.useState<{ id: string; at: ChatWorkspace } | null>(null);
  const [folders, setFolders] = React.useState<SidebarFolder[]>([]);
  const [inspectorOpen, setInspectorOpen] = React.useState(readInspectorOpen);
  // The pane of the inspector last shown in each chat, kept while the window lives; a chat with none is on its first tab, the Agents.
  const [panes, setPanes] = React.useState<Record<string, string>>({});
  // Whether the person picked a pane since choosing this chat. Only then may the Terminal take the keyboard.
  const [paneChat, setPaneChat] = React.useState(active);
  const [panePicked, setPanePicked] = React.useState(false);
  if (paneChat !== active) {
    setPaneChat(active);
    setPanePicked(false);
  }
  // An agent's work opens in the Agents pane of the chat that started it.
  // Each chat keeps the agent it has open, as it keeps its pane: another chat does not close it.
  const [openAgents, setOpenAgents] = React.useState<Record<string, string | null>>({});
  // What the agent on show sent this chat, when it was opened from that card.
  const agentFocus = React.useRef<string | "back" | null>(null);
  // Background jobs (docs/design/jobs.md): the list is read into a store of its own, so a running job does not redraw the app.
  const jobs = React.useMemo(() => createJobsStore(() => window.jai), []);
  React.useEffect(() => () => jobs.dispose(), [jobs]);
  React.useEffect(() => jobs.watch(active), [jobs, active]);
  const [openJobs, setOpenJobs] = React.useState<Record<string, string | null>>({});
  // And the report that agent was opened with, from its card: it is that chat's agent's.
  const [reports, setReports] = React.useState<Record<string, Received | null>>({});
  const received = reports[active] ?? null;
  const openAgentId = openAgents[active] ?? null;
  const openJobId = openJobs[active] ?? null;
  const inChat =
    <T,>(set: React.Dispatch<React.SetStateAction<Record<string, T | null>>>) =>
    (next: React.SetStateAction<T | null>) =>
      set((all) => {
        const chat = activeRef.current;
        const value =
          typeof next === "function"
            ? (next as (had: T | null) => T | null)(all[chat] ?? null)
            : next;
        return { ...all, [chat]: value };
      });
  const setOpenAgentId = inChat(setOpenAgents);
  const setOpenJobId = inChat(setOpenJobs);
  const setReceived = inChat(setReports);
  const jobFocus = React.useRef<string | "back" | null>(null);
  const [jobErrors, setJobErrors] = React.useState<Record<string, string>>({});
  const jobRunning = useJobsValue(jobs, () =>
    jobs.of(active).jobs.some((job) => job.state === "running"),
  );
  // Only whether it is there: the view reads the job itself, so a running one does not redraw the app each second.
  const jobShown = useJobsValue(jobs, () =>
    jobs.of(active).jobs.some((job) => job.id === openJobId && !job.archived),
  );
  const [agentStopErrors, setAgentStopErrors] = React.useState<Record<string, string>>({});
  const stoppingAgents = React.useRef(new Set<string>());
  // Where focus goes once an agent just archived has left the list (AgentPane.tsx).
  const archiveFocus = React.useRef<ArchiveFocus["current"]>(null);
  const workListView = React.useMemo<WorkListView>(
    () => ({ expanded: false, scrollTop: 0 }),
    [active],
  );
  // An agent was archived in this stay in the chat: the Agents tab stays, empty or not, until another chat is opened.
  const [archivedHere, setArchivedHere] = React.useState(false);
  // Why an agent could not be archived, by agent: kept apart from Stop's, which go once their agent has ended.
  const [archiveErrors, setArchiveErrors] = React.useState<Record<string, string>>({});
  /** The way back in the agent's pane: it takes focus when a Stop that had it goes. */
  const agentBack = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    try {
      localStorage.setItem(inspectorKey, String(inspectorOpen));
    } catch {
      /* storage is optional */
    }
  }, [inspectorOpen]);
  const [noAgentsOpen, setNoAgentsOpen] = React.useState(readNoAgentsOpen);
  React.useEffect(() => {
    try {
      localStorage.setItem(noAgentsKey, String(noAgentsOpen));
    } catch {
      /* storage is optional */
    }
  }, [noAgentsOpen]);
  const [locationRequest, setLocationRequest] = React.useState(0);
  const [newTabRequest, setNewTabRequest] = React.useState(0);
  // Notifications: the rules say what is news, the center what is a toast; what an action does is `deeds`, filled in below.
  const [notificationFocus, setNotificationFocus] = React.useState(0);
  const deeds = React.useRef<(deed: Deed) => void>(() => {});
  const [notifications] = React.useState(() => ({
    rules: createNotificationRules(),
    center: createNotificationCenter({
      api: () => window.jai,
      // A schedule's chat in the inspector is on screen too (docs/design/schedule-chat.md).
      active: () => screenChat() ?? "",
      run: (deed) => deeds.current(deed),
    }),
  }));
  const [error, setError] = React.useState("");
  // The menu bar icon's Ask About This Screen (docs/design/fullscreen-overlay.md): main took the picture before JAI showed and tells the page;
  // the page opens a new chat, takes the picture into it (or says why there is none) and puts the cursor in the message. The chat that was
  // open, and its draft, stay where they were. Not before the chats are read: the first chat would be put on show over it.
  const booted = React.useRef(false);
  // True once the chats have been read: before that an empty list means nothing, and after it there may be no chat at all.
  const [chatsRead, setChatsRead] = React.useState(false);
  const screenAsk = React.useRef<() => void>(() => {});
  // A question card is disabled from the click until the engine reports the question closed.
  const [answering, setAnswering] = React.useState<string | null>(null);
  const mountedRef = React.useRef(true);
  const [previewItem, setPreviewItem] = React.useState<TranscriptAttachment | null>(null);
  const fullPreviewUrlRef = React.useRef<string | null>(null);
  const previewRequestIdRef = React.useRef(0);
  const [validationErrors, setValidationErrors] = React.useState<Record<string, string>>({});
  const [pendingIngests, setPendingIngests] = React.useState<Record<string, number>>({});
  const activeRef = React.useRef("");
  // Everything still in its undo window, latest last; the toast and ⌘Z act on the latest one that hasn't expired.
  const [undos, setUndos] = React.useState<
    { id: string; message: string; until: number; undo: () => Promise<void> }[]
  >([]);
  const undoCount = React.useRef(0);
  const [now, setNow] = React.useState(() => Date.now());
  const undo = undos.filter((entry) => entry.until > now).at(-1) ?? null;
  // Chats whose latest send the engine has taken ('started' or 'queued'): a later rejection is the turn's, not the send's.
  const acked = React.useRef<Set<string>>(new Set());
  const navigation = useWorkspaceNavigation({
    blocked: Boolean(dialog) || Boolean(workingFolder) || Boolean(previewItem) || !chatsRead,
    onSettings: (trigger) => {
      returnFocus.current = trigger;
      setDialog({ kind: "settings" });
    },
  });
  const refreshRoutes = React.useCallback(async () => {
    try {
      const available = await window.jai.routes();
      const cooling = await window.jai.routeCooldowns();
      // The same lists keep their identity: a new one would draw every chat that is kept (the shell value holds them).
      setRoutes((current) => (sameRecords(current, available) ? current : available));
      setCooldowns((current) => (sameRecords(current, cooling) ? current : cooling));
    } catch (e) {
      setRoutes((current) => (current.length ? [] : current));
      setCooldowns((current) => (current.length ? [] : current));
      setError(String((e as Error).message || e));
    }
  }, []);
  const marketplace = useMarketplace(window.jai?.marketplace, refreshRoutes);
  const openPlugins = React.useCallback(
    (
      trigger: HTMLElement | null = null,
      tab?: "installed" | "catalog",
      only?: "provider" | "tool",
    ) => {
      returnFocus.current = trigger ?? (document.activeElement as HTMLElement | null);
      setDialog({ kind: "plugins", tab, only });
    },
    [returnFocus],
  );
  const openPluginsHere = React.useCallback(() => openPlugins(), [openPlugins]);
  const capabilities = useMarketplaceCapabilities(marketplace, settings?.router, openPluginsHere);
  // A link from the Marketplace website opens the dialog that reviews it; closing that dialog with the link unread drops it.
  const pluginsOpen = dialog?.kind === "plugins";
  const pluginsWereOpen = React.useRef(false);
  React.useEffect(() => {
    if (marketplace.intent) setDialog({ kind: "plugins" });
  }, [marketplace.intent]);
  React.useEffect(() => {
    if (pluginsWereOpen.current && !pluginsOpen && marketplace.intent)
      void marketplace.closeIntent(marketplace.intent);
    pluginsWereOpen.current = pluginsOpen;
  }, [pluginsOpen, marketplace]);
  React.useEffect(() => {
    if (!capabilities.planner) {
      setPlannerOpen(false);
      setPlannerChat(null);
    }
  }, [capabilities.planner]);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Nothing of the chats, thumbnails or agents is released here: they belong to the window, not to this mount, so a mount that is
      // undone and done again keeps them.
      mountedRef.current = false;
      if (fullPreviewUrlRef.current) {
        URL.revokeObjectURL(fullPreviewUrlRef.current);
        fullPreviewUrlRef.current = null;
      }
    };
  }, []);
  const folderMoved = React.useRef<(chatId: string) => void>(() => {});
  React.useEffect(() => {
    let live = true;
    const unsub = window.jai.onChange((event) => {
      const { chatId, type, layout, agents: list, pending, removed } = event;
      // A chat that moved its working folder: the title bar, Files and Terminal follow.
      if (type === "workspace") folderMoved.current(chatId);
      const { rules, center } = notifications;
      if (type === "turn") {
        // A run's reply is told by main, once, when it fails or waits for the person (schedules-host.ts).
        if (chatStore.getSummary(chatId)?.scheduleId) return;
        center.apply(rules.turn(event as Parameters<typeof rules.turn>[0]));
        return;
      }
      if (type === "announcement") {
        center.apply(
          rules.announcement(event as unknown as Parameters<typeof rules.announcement>[0]),
        );
        return;
      }
      if (event.chat) center.apply(rules.chat(event.chat, event.chat.status === "running"));
      if (type === "agents" && list) center.apply(rules.agents(chatId, list));
      if (type === "deleted" && !pending) center.apply(rules.forget(chatId));
      // The store takes everything that is about a chat: its summary, its full copy if it has one, drafts, deltas, a deletion.
      const result = chatStore.applyEvent(event);
      if (type !== "deleted" && type !== "restored" && chatStore.isPendingDelete(chatId)) return;
      if (type === "deleted") {
        agentStore.forget(chatId);
        thumbStore.forgetChat(chatId);
        setValidationErrors((previous) => {
          if (!(chatId in previous)) return previous;
          const next = { ...previous };
          delete next[chatId];
          return next;
        });
        setPendingIngests((previous) => {
          if (!(chatId in previous)) return previous;
          const next = { ...previous };
          delete next[chatId];
          return next;
        });
        forgetScrollPosition(chatId);
        acked.current.delete(chatId);
        // Undo can still bring the chat back with its page: the tabs go with the removal, not with the scheduled delete.
        closeChatTabs(browserTabs, window.jai.browser, { chatId, pending, removed });
        for (const gone of tabsToClose({ chatId, pending, removed }))
          terminalsRef.current?.forgetChat(gone);
        const next = chatStore.fallbackChat();
        setActive((current) => (current === chatId ? (next ?? "") : current));
        if (pickedRef.current === chatId) {
          pickedRef.current = next ?? "";
          if (activeRef.current === chatId) activeRef.current = next ?? "";
        }
        setRevision((value) => value + 1);
        return;
      }
      if (type === "folders") {
        if (layout) setFolders(layout.folders);
        return;
      }
      if (type === "agents") {
        if (list) agentStore.set(chatId, list);
        return;
      }
      if (result.handled !== "chat" || !event.chat) return;
      if (type === "completed" || type === "error") void refreshRoutes();
      if (type === "started" || type === "queued") acked.current.add(chatId);
    });
    let recovering = false;
    let recoveryQueued = false;
    const recoverOnce = async () => {
      let first = chatStore.fallbackChat();
      if ("recoverCore" in window.jai && window.jai.recoverCore) {
        await window.jai.recoverCore(chatStore.loadedIds(), (snapshot) => {
          if (!live) return;
          first = chatStore.reconcileSnapshot(snapshot);
          setFolders(snapshot.layout.folders);
        });
        if (!live) return;
        // An empty profile has no chat: the setup page is shown until the person starts one.
        first = chatStore.fallbackChat();
        if (first) void chatStore.loadChat(first).catch(() => {});
      } else {
        // Renderer fixtures can supply the original in-memory bridge.
        void window.jai
          .layout()
          .then((layout) => {
            if (live) setFolders(layout.folders);
          })
          .catch(() => {});
        const opened = await chatStore.boot({ createIfEmpty: false });
        first = chatStore.fallbackChat();
        if (first && first !== opened) void chatStore.loadChat(first).catch(() => {});
      }
      if (!live) return;
      notifications.rules.seed(chatStore.getSummaries());
      const wasBooted = booted.current;
      setActive((current) =>
        wasBooted && current && chatStore.getSummary(current) ? current : (first ?? ""),
      );
      booted.current = true;
      setChatsRead(true);
      screenAsk.current();
      const settings = await window.jai.getSettings();
      if (!live || recoveryQueued) return;
      setSettings(settings);
      setError((current) =>
        current === "Connection interrupted. Refreshing chat." ? "" : current,
      );
      for (const id of chatStore.loadedIds())
        void window.jai
          .listAgents(id)
          .then((list) => agentStore.set(id, list))
          .catch(() => {});
      void refreshRoutes();
    };
    const recover = async () => {
      if (!live) return;
      if (recovering) {
        recoveryQueued = true;
        return;
      }
      recovering = true;
      try {
        // A gap can arrive during the settings reads after the snapshot. Do not lose its request.
        for (let attempt = 0; live && attempt < 3; attempt++) {
          recoveryQueued = false;
          try {
            await recoverOnce();
          } catch (error) {
            if (live) setError(String((error as Error).message || error));
          }
          if (!recoveryQueued) return;
        }
        if (live && recoveryQueued)
          setError("Connection interrupted. Reopen the window to refresh.");
      } finally {
        recovering = false;
        // The sidebar may have asked for the layout while the recovery ran, and been refused: it asks again, however the recovery ended.
        if (live) setRevision((value) => value + 1);
      }
    };
    const offRecovery =
      "onCoreRecovery" in window.jai
        ? window.jai.onCoreRecovery?.(() => {
            if (live) setError("Connection interrupted. Refreshing chat.");
            void recover();
          })
        : undefined;
    if (!recovering) void recover();
    const timer = setInterval(refreshRoutes, 30000);
    window.addEventListener("focus", refreshRoutes);
    return () => {
      live = false;
      unsub();
      offRecovery?.();
      clearInterval(timer);
      window.removeEventListener("focus", refreshRoutes);
    };
  }, [refreshRoutes]);
  // The chats on screen are never evicted from the store, and their thumbnails never dropped for the cap.
  // So are the chats whose pages stay mounted (KeptPanes): a kept transcript that lost its copy would be drawn empty.
  const keptChats = React.useRef<string[]>([]);
  React.useLayoutEffect(() => {
    chatStore.setPinned([active, picked, plannerChat, ...keptChats.current]);
    thumbStore.setPinned([active, picked, plannerChat, ...keptChats.current]);
  }, [active, picked, plannerChat]);
  const plannerChatRef = React.useRef(plannerChat);
  plannerChatRef.current = plannerChat;
  const pinKept = React.useCallback((groups: string[]) => {
    keptChats.current = groups;
    const ids = [activeRef.current, pickedRef.current, plannerChatRef.current, ...groups];
    chatStore.setPinned(ids);
    thumbStore.setPinned(ids);
  }, []);
  const summariesRef = React.useRef(allSummaries);
  summariesRef.current = allSummaries;
  // A chat that was deleted gives up its page; Planner and Schedules are not chats.
  const pageExists = React.useCallback(
    (group: string) =>
      group === "page:planner"
        ? capabilities.planner
        : isPage(group) || summariesRef.current.some((c) => c.id === group),
    [capabilities.planner],
  );
  /**
   * Reads a chat's transcript when it is not in the store (deduplicated there). A choice of the chat that is open already comes
   * through here too, which is how a read that failed is tried again. The store keeps the failure, and the transcript's place shows it.
   */
  const hydrate = React.useCallback((id: string) => {
    chatStore.loadChat(id).catch(() => {});
  }, []);
  const activeSummary = useChatSummary(active);
  // A schedule's run: what started it and the way back, in the title bar (docs/design/schedules.md).
  const runOfActive = useRunOfChat(
    activeSummary?.scheduleId ? active : null,
    routes,
    schedulesOverview.revision,
  );
  React.useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);
  React.useEffect(() => {
    if (!active) return;
    let live = true;
    window.jai
      .listAgents(active)
      .then((list) => {
        if (live) agentStore.set(active, list);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [active]);
  const activeAgents = useChatAgents(active);
  React.useEffect(() => {
    previewRequestIdRef.current += 1;
    setPreviewItem(null);
    if (fullPreviewUrlRef.current) {
      URL.revokeObjectURL(fullPreviewUrlRef.current);
      fullPreviewUrlRef.current = null;
    }
  }, [active]);
  const closeAttachmentPreview = React.useCallback(() => {
    previewRequestIdRef.current += 1;
    setPreviewItem(null);
    if (fullPreviewUrlRef.current) {
      URL.revokeObjectURL(fullPreviewUrlRef.current);
      fullPreviewUrlRef.current = null;
    }
  }, []);
  const openAttachmentPreview = React.useCallback(
    (chatId: string, item: TranscriptAttachment, trigger: HTMLElement) => {
      returnFocus.current = trigger;
      if (fullPreviewUrlRef.current) {
        URL.revokeObjectURL(fullPreviewUrlRef.current);
        fullPreviewUrlRef.current = null;
      }
      const reqId = ++previewRequestIdRef.current;
      setPreviewItem(
        item.kind === "image"
          ? item
          : { ...item, excerptNote: item.excerptNote ?? "Loading preview…" },
      );
      window.jai.previewAttachment(chatId, item.id, "full").then(
        (res) => {
          if (!mountedRef.current || previewRequestIdRef.current !== reqId) return;
          if (res.summary.kind === "image" && res.bytes?.byteLength) {
            const url = URL.createObjectURL(
              new Blob([new Uint8Array(res.bytes)], { type: res.mimeType || res.summary.mimeType }),
            );
            if (fullPreviewUrlRef.current) URL.revokeObjectURL(fullPreviewUrlRef.current);
            fullPreviewUrlRef.current = url;
            setPreviewItem(toTranscriptAttachment(res.summary, url));
            return;
          }
          setPreviewItem({
            ...toTranscriptAttachment(res.summary, item.thumbnailUrl),
            previewText: res.text ?? "",
            excerptNote:
              res.summary.kind === "pdf"
                ? res.text
                  ? "Extracted text sent to the model."
                  : "No text could be extracted from this PDF."
                : undefined,
          });
        },
        (err) => {
          if (!mountedRef.current || previewRequestIdRef.current !== reqId) return;
          setPreviewItem({ ...item, excerptNote: cleanIpcErrorMessage(err) });
        },
      );
    },
    [],
  );
  // Where the open chat works. Asked again when anything that decides it changes, and when the window comes back: a folder can be moved
  // or thrown away in Finder meanwhile.
  const openId = activeSummary?.id;
  const worksInRead = React.useRef(0);
  const readWorksIn = React.useCallback(() => {
    if (!openId || typeof window.jai.chatWorkspace !== "function") return;
    // Only the newest answer counts: one that asked about an earlier place can come last (a disk that sleeps).
    const read = ++worksInRead.current;
    window.jai
      .chatWorkspace(openId)
      .then((at) => {
        if (mountedRef.current && worksInRead.current === read) setWorksIn({ id: openId, at });
      })
      .catch(() => {});
  }, [openId]);
  folderMoved.current = (chatId) => {
    if (chatId === openId) readWorksIn();
  };
  React.useEffect(() => {
    readWorksIn();
    window.addEventListener("focus", readWorksIn);
    return () => window.removeEventListener("focus", readWorksIn);
  }, [readWorksIn, folders, activeSummary?.workspacePath, activeSummary?.folderId]);
  const openChatFolder = async (id: string, trigger: HTMLElement | null) => {
    returnFocus.current = trigger;
    try {
      const [at, layout] = await Promise.all([window.jai.chatWorkspace(id), window.jai.layout()]);
      const chat = chatStore.getSummary(id);
      if (!chat) return;
      setWorkingFolder({
        kind: "chat",
        id,
        name: chat.title,
        path: chat.workspacePath ?? null,
        inherited: inheritedFolder(
          layout.folders,
          layout.folders.find((f) => layout.items[f.id]?.includes(id))?.id,
        ),
        missing: at.missing,
      });
    } catch (e) {
      setError(cleanIpcErrorMessage(e));
    }
  };
  const openFolderWorkspace = async (
    folder: { id: string; name: string },
    trigger: HTMLElement | null,
  ) => {
    returnFocus.current = trigger;
    try {
      const [at, layout] = await Promise.all([
        window.jai.folderWorksIn(folder.id),
        window.jai.layout(),
      ]);
      const current = layout.folders.find((f) => f.id === folder.id);
      if (!current) return;
      setWorkingFolder({
        kind: "folder",
        id: current.id,
        name: current.name,
        path: current.workspacePath ?? null,
        inherited: inheritedFolder(layout.folders, current.parentId),
        missing: at.missing,
      });
    } catch (e) {
      setError(cleanIpcErrorMessage(e));
    }
  };
  // The GitHub repository that a bare #233 in this chat means, from its folder's origin remote. Asked again only when the chat or its folder changes.
  const [repo, setRepo] = React.useState<string | null>(null);
  const repoFolder =
    activeSummary?.workspacePath ??
    (worksIn && worksIn.id === activeSummary?.id ? worksIn.at.folder : null);
  React.useEffect(() => {
    let live = true;
    if (!activeSummary?.id || typeof window.jai.chatRepo !== "function") {
      setRepo(null);
      return;
    }
    window.jai
      .chatRepo(activeSummary.id)
      .then((found) => {
        if (live) setRepo(found);
      })
      .catch(() => {
        if (live) setRepo(null);
      });
    return () => {
      live = false;
    };
  }, [activeSummary?.id, repoFolder]);
  // The functions below are handed to the chat session through the shell (SessionShell.ts): each keeps its identity for the life of
  // the window, so the shell's value changes only when something it holds does.
  /** An agent's Stop says why it failed where the agent is, in the list and in its work. */
  const stopChatAgent = (id: string) => {
    if (stoppingAgents.current.has(id)) return;
    stoppingAgents.current.add(id);
    setAgentStopErrors((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([agent]) => agent !== id)),
    );
    window.jai
      .stopAgent(id)
      .catch((e) => {
        setAgentStopErrors((previous) => ({ ...previous, [id]: cleanIpcErrorMessage(e) }));
      })
      .finally(() => stoppingAgents.current.delete(id));
  };
  const stopReply = React.useCallback(async (id: string, replyId: string) => {
    setError("");
    setStoppingReply(replyId);
    try {
      // It stays "Stopping…" until the reply ends: the engine answers once it has asked the reply to stop, not when it has. A reply
      // the engine no longer runs (false) has nothing to wait for.
      if (!(await window.jai.stopReply(id, replyId)))
        setStoppingReply((current) => (current === replyId ? null : current));
    } catch (e) {
      if (screenChat() === id) setError(String((e as Error).message || e));
      setStoppingReply((current) => (current === replyId ? null : current));
    }
  }, []);
  // A chat's waiting messages: what the engine answers is the chat as it now is. A failure says why in the open chat.
  const queueCall = React.useCallback(
    async (id: string, call: () => Promise<Chat>): Promise<boolean> => {
      setError("");
      try {
        chatStore.applyChat(await call());
        return true;
      } catch (e) {
        if (screenChat() === id) setError(cleanIpcErrorMessage(e));
        return false;
      }
    },
    [],
  );
  const resumeInbox = React.useCallback(async (id: string) => {
    setError("");
    setResumingInbox(id);
    try {
      await window.jai.resumeInbox(id);
    } catch (e) {
      // A Stop of the reply that Resume started ends it with "Stopped.": the transcript says so, and it is not an error.
      if (cleanIpcErrorMessage(e) !== "Stopped." && screenChat() === id)
        setError(String((e as Error).message || e));
    } finally {
      setResumingInbox((current) => (current === id ? null : current));
    }
  }, []);
  const selectChat = React.useCallback(
    (id: string) => {
      // A chat the window does not have (deleted since the choice was drawn) is not opened: with no summary there is no chat to show.
      if (!chatStore.getSummary(id)) return;
      setError("");
      setSchedulesView(null);
      setPlannerOpen(false);
      setActive(id);
      hydrate(id);
      window.jai
        .markChatUsed(id)
        .then((lastUsedAt) => chatStore.markUsed(id, lastUsedAt))
        .catch((e) => {
          if (activeRef.current === id) setError(String(e.message || e));
        });
    },
    [hydrate],
  );
  const newChat = async (title: string, placement?: { folderId?: string; folderName?: string }) => {
    const next = await window.jai.createChat(title, placement);
    chatStore.addChat(next);
    setError("");
    setSchedulesView(null);
    setPlannerOpen(false);
    setActive(next.id);
    setRevision((value) => value + 1);
    return next.id;
  };
  const starting = React.useRef(false);
  // The guide's Start: one chat however often it is pressed, ready to type in.
  const startChat = () => {
    if (starting.current) return;
    starting.current = true;
    void newChat("")
      .then(focusMessageField)
      .catch((e) => setError(String((e as Error).message || e)))
      .finally(() => (starting.current = false));
  };
  /** A chat from Schedules: a run's (not in the list, so it is read first), or the chat whose agent made a schedule. */
  // A schedule's own chat in the inspector beside its page (docs/design/schedule-chat.md): open by default, the choice kept.
  const [scheduleChatOpen, setScheduleChatOpenState] = React.useState(() => {
    try {
      return localStorage.getItem("jai.scheduleChat.open") !== "0";
    } catch {
      return true;
    }
  });
  const setScheduleChatOpen = React.useCallback((open: boolean) => {
    setScheduleChatOpenState(open);
    try {
      localStorage.setItem("jai.scheduleChat.open", open ? "1" : "0");
    } catch {}
  }, []);
  // Which of its two panes a schedule's page shows: Runs the first time (docs/design/schedule-detail.md), then the last one chosen.
  const [schedulePane, setSchedulePaneState] = React.useState<"runs" | "chat">(() => {
    try {
      return localStorage.getItem("jai.schedulePane") === "chat" ? "chat" : "runs";
    } catch {
      return "runs";
    }
  });
  const setSchedulePane = React.useCallback((pane: "runs" | "chat") => {
    setSchedulePaneState(pane);
    try {
      localStorage.setItem("jai.schedulePane", pane);
    } catch {}
  }, []);
  const openChatFromSchedules = React.useCallback(
    (id: string) => {
      if (chatStore.getSummary(id)) return selectChat(id);
      window.jai
        .getChat(id)
        .then((chat) => {
          chatStore.addChat(chat);
          setError("");
          setSchedulesView(null);
          setPlannerOpen(false);
          setActive(id);
        })
        .catch((e) => setError(String(e.message || e)));
    },
    [selectChat],
  );
  const [plannerPaneOpen, setPlannerPaneOpenState] = React.useState(() => {
    try {
      return localStorage.getItem(plannerPaneKey) !== "false";
    } catch {
      return true;
    }
  });
  const setPlannerPaneOpen = React.useCallback((open: boolean) => {
    setPlannerPaneOpenState(open);
    try {
      localStorage.setItem(plannerPaneKey, String(open));
    } catch {}
  }, []);
  // A pane asked for from a card: shown once the Planner's page is up, in whichever layout the window is in.
  const [paneAsked, setPaneAsked] = React.useState(false);
  const showPlannerPane = React.useCallback(
    (pane: "calendar" | "todos") => {
      if (!capabilities.planner) return;
      setSchedulesView(null);
      setPlannerOpen(true);
      setPanes((all) => ({ ...all, planner: pane }));
      setPaneAsked(true);
    },
    [capabilities.planner],
  );
  const showPlanner = React.useCallback(
    (view: PlannerView, day: string) => {
      setPlannerAt({ view, day });
      showPlannerPane("calendar");
    },
    [showPlannerPane],
  );
  const showPlannerTodos = React.useCallback(() => showPlannerPane("todos"), [showPlannerPane]);
  const setPlannerPrefs = React.useCallback((planner: PlannerPrefs) => {
    // Shown at once; the next pick starts from this one.
    setSettings((was) => (was ? { ...was, planner } : was));
    void window.jai
      .setSetting("planner", planner)
      .then(setSettings)
      .catch((e: unknown) => setError(String((e as Error)?.message ?? e)));
  }, []);
  /**
   * A chat a reply links to (jai:chat/<id>) or a notification opens: only a chat, never an agent; a schedule's own chat opens on its
   * schedule's page, beside it.
   */
  const openLinkedChat = React.useCallback(
    async (id: string) => {
      const known =
        chatStore.getSummary(id) ?? (await window.jai.getChat(id).catch(() => undefined));
      if (!known || (known.role ?? "chat") !== "chat") return;
      if ((known as { planner?: boolean }).planner) {
        setSchedulesView(null);
        setPlannerOpen(true);
        return;
      }
      const scheduleId = (known as { scheduleId?: string | null }).scheduleId;
      if (scheduleId) {
        // Null is a schedule's own chat; a failed read is not taken for one.
        const run = await runOfChat(id).catch(() => undefined);
        if (run === null) {
          setSchedulesView({ kind: "schedule", id: scheduleId });
          setSchedulePane("chat");
          setScheduleChatOpen(true);
          // After the schedule's page has drawn: before it, the frame's show is still the chat view's, which would open that chat's pane.
          setTimeout(() => navigation.frameRef.current?.showInspector(), 80);
          return;
        }
      }
      openChatFromSchedules(id);
    },
    [openChatFromSchedules, setScheduleChatOpen, setSchedulePane],
  );
  // A schedule card's Open schedule, from any transcript.
  React.useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (typeof id === "string") setSchedulesView({ kind: "schedule", id });
    };
    window.addEventListener(OPEN_SCHEDULE_EVENT, open);
    return () => window.removeEventListener(OPEN_SCHEDULE_EVENT, open);
  }, []);
  const setChatValidationError = React.useCallback((chatId: string, message: string | null) => {
    setValidationErrors((previous) => {
      if (!message) {
        if (!(chatId in previous)) return previous;
        const next = { ...previous };
        delete next[chatId];
        return next;
      }
      return { ...previous, [chatId]: message };
    });
  }, []);
  const beginIngest = React.useCallback((chatId: string) => {
    setPendingIngests((previous) => ({ ...previous, [chatId]: (previous[chatId] ?? 0) + 1 }));
  }, []);
  const endIngest = React.useCallback((chatId: string) => {
    setPendingIngests((previous) => {
      const count = previous[chatId] ?? 0;
      if (count <= 1) {
        if (!(chatId in previous)) return previous;
        const next = { ...previous };
        delete next[chatId];
        return next;
      }
      return { ...previous, [chatId]: count - 1 };
    });
  }, []);
  const pickAttachments = React.useCallback(
    async (chatId: string) => {
      setChatValidationError(chatId, null);
      beginIngest(chatId);
      try {
        const result = await window.jai.pickAttachments(chatId);
        if (result.errors.length > 0) {
          setChatValidationError(chatId, result.errors.join(" "));
        }
      } catch (e) {
        setChatValidationError(chatId, cleanIpcErrorMessage(e));
      } finally {
        endIngest(chatId);
      }
    },
    [setChatValidationError, beginIngest, endIngest],
  );
  const addFiles = React.useCallback(
    async (chatId: string, files: readonly File[] | FileList) => {
      const list = Array.from(files);
      if (!list.length) return;
      setChatValidationError(chatId, null);
      beginIngest(chatId);
      try {
        const errors: string[] = [];
        for (const file of list) {
          const filename = file.name || "pasted-file";
          if (file.size <= 0) {
            errors.push(`“${filename}” is empty.`);
            continue;
          }
          if (file.size > CLIENT_MAX_UPLOAD_BYTES) {
            errors.push(`“${filename}” exceeds the 25 MB upload limit.`);
            continue;
          }
          try {
            const buffer = await file.arrayBuffer();
            await window.jai.addAttachmentBytes(chatId, {
              filename,
              bytes: new Uint8Array(buffer),
              ...(file.type ? { mimeTypeHint: file.type } : {}),
            });
          } catch (e) {
            errors.push(cleanIpcErrorMessage(e));
          }
        }
        if (errors.length > 0) {
          setChatValidationError(chatId, errors.join(" "));
        }
      } finally {
        endIngest(chatId);
      }
    },
    [setChatValidationError, beginIngest, endIngest],
  );
  const removeAttachment = React.useCallback(async (chatId: string, attachmentId: string) => {
    try {
      const updated = await window.jai.removeAttachment(chatId, attachmentId);
      chatStore.applyChat(updated);
    } catch (e) {
      if (screenChat() === chatId) setError(cleanIpcErrorMessage(e));
    }
  }, []);
  // No chat of the person's own: the setup page is what the main area has.
  const noChat = chatsRead && !summaries.some((row) => !row.scheduleId && !row.planner);
  // A new JAI has no Schedules entry: it comes with the first schedule, which a chat can make.
  const onSchedules = schedulesView !== null || Boolean(activeSummary?.scheduleId);
  const showsSchedules =
    onSchedules ||
    schedulesOverview.failed ||
    Boolean(schedulesOverview.overview?.schedules.length);
  // The installed app is known from the start, so its page can say it is still checking.
  const onSetup =
    noChat &&
    !picked &&
    !schedulesView &&
    !plannerOpen &&
    (marketplace.settled || marketplace.enabled);
  // A chat that came from elsewhere while nothing was on show is opened: the setup page is only for no chat.
  React.useEffect(() => {
    if (chatsRead && !noChat && !picked) setActive(chatStore.fallbackChat() ?? "");
  }, [chatsRead, noChat, picked]);
  const recentChats = React.useMemo(
    () =>
      navigation.spotlight
        ? [...summaries].sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt))
        : [],
    [summaries, navigation.spotlight],
  );
  async function deleteChat(id: string) {
    const title = chatStore.getSummary(id)?.title || "chat";
    chatStore.markPendingDelete(id);
    try {
      const { undoUntil } = await window.jai.scheduleChatDelete(id);
      setNow(Date.now());
      setUndos((previous) => [
        ...previous.filter((entry) => entry.id !== id),
        {
          id,
          message: `Deleted “${title}”`,
          until: Date.parse(undoUntil),
          undo: async () => {
            const restored = await window.jai.undoChatDelete(id);
            chatStore.clearPendingDelete(id);
            chatStore.addChat(restored);
            // It was the only chat: nothing else is on show, so it is opened again.
            setActive((current) => current || restored.id);
            window.jai
              .listAgents(restored.id)
              .then((list) => agentStore.set(restored.id, list))
              .catch(() => {});
            setRevision((value) => value + 1);
          },
        },
      ]);
    } catch (e) {
      chatStore.clearPendingDelete(id);
      throw e;
    }
  }
  /** Something moved or removed: the toast says what, with the way back. */
  const undoable = React.useCallback((message: string, undo: () => Promise<void>) => {
    const at = Date.now();
    setNow(at);
    setUndos((previous) => [
      ...previous,
      { id: `undo-${++undoCount.current}`, message, until: at + undoMs, undo },
    ]);
  }, []);
  const queue = React.useMemo<SessionShell["queue"]>(
    () => ({
      sendNow: async (id, eventId) => {
        await queueCall(id, () => window.jai.sendQueuedNow(id, eventId));
      },
      undoSendNow: async (id, eventId) => {
        await queueCall(id, () => window.jai.undoSendQueuedNow(id, eventId));
      },
      edit: (id, eventId, text) => queueCall(id, () => window.jai.editQueued(id, eventId, text)),
      hold: (id, eventId, held) => {
        window.jai.holdQueued(id, eventId, held).catch(() => {});
      },
      remove: async (id, eventId) => {
        if (await queueCall(id, () => window.jai.removeQueued(id, eventId)))
          undoable("Removed from the waiting messages", async () => {
            chatStore.applyChat(await window.jai.restoreQueued(id, eventId));
          });
      },
      resume: async (id) => {
        setResumingQueue(id);
        try {
          await queueCall(id, () => window.jai.resumeQueue(id));
        } finally {
          setResumingQueue((current) => (current === id ? null : current));
        }
      },
    }),
    [queueCall, undoable],
  );
  const undoLatest = React.useCallback(async () => {
    // Chosen now, not at the last render: an entry that has just expired falls through to the next one.
    const pending = undos.filter((entry) => entry.until > Date.now()).at(-1);
    if (!pending) return;
    setNow(Date.now());
    setUndos((previous) =>
      previous.filter((entry) => entry.id !== pending.id && entry.until > Date.now()),
    );
    try {
      await pending.undo();
    } catch (e) {
      setError(cleanIpcErrorMessage(e));
    }
  }, [undos]);
  React.useEffect(() => {
    if (!undo) return;
    // When the shown entry expires, the next unexpired one (if any) takes its place.
    const timer = setTimeout(
      () => {
        const at = Date.now();
        setNow(at);
        setUndos((previous) => previous.filter((entry) => entry.until > at));
      },
      Math.max(0, undo.until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [undo]);
  React.useEffect(
    () =>
      window.jai.onUndo(() => {
        // Text fields keep ⌘Z for their own text.
        const focused = document.activeElement as HTMLElement | null;
        if (
          focused &&
          (focused.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName))
        )
          return;
        // Nor while a dialog is open: the chat would come back behind it.
        if (isOpen(OVERLAY.dialog, OVERLAY.alert)) return;
        void undoLatest();
      }),
    [undoLatest],
  );
  function openSettings(trigger: HTMLElement | null) {
    returnFocus.current = trigger;
    setDialog({ kind: "settings" });
  }
  function openPermissions() {
    returnFocus.current = null;
    setDialog({ kind: "settings", section: "permissions" });
  }
  const openAccounts = React.useCallback(() => {
    returnFocus.current = null;
    setDialog({ kind: "settings", section: "accounts" });
  }, []);
  // What the Planner's cards, in any chat, and its panes can do.
  const plannerActions = React.useMemo(
    () => ({
      openAccounts,
      available: capabilities.planner,
      openFull: capabilities.planner ? showPlanner : undefined,
      openTodos: capabilities.planner ? showPlannerTodos : undefined,
      prefs: settings?.planner ?? NO_PREFS,
      setPrefs: setPlannerPrefs,
    }),
    [
      openAccounts,
      showPlanner,
      showPlannerTodos,
      settings?.planner,
      setPlannerPrefs,
      capabilities.planner,
    ],
  );
  // Add to Chat and Ask about it: the chat the card is in, else the Planner's own, whose page the panes are on.
  const askPlanner = React.useCallback(
    (item: PlannerDrag, chatId?: string | null) => {
      void (async () => {
        const planner = (window as unknown as { jai: { planner?: { open(): Promise<string> } } })
          .jai.planner;
        const into = chatId || (await planner?.open());
        if (!into) return;
        await ensureChat(into);
        addRef(into, { id: newRefId(), ...item });
        // Asked from a pane in the narrow window: its sheet would cover the box the item went into.
        const frame = navigation.frameRef.current;
        if (!chatId && frame?.inspectorShown() && !frame.inspectorPixels()) frame.toggleInspector();
      })().catch((e: unknown) => setError(String((e as Error)?.message ?? e)));
    },
    [navigation.frameRef],
  );
  const allAgents = agentCards(activeAgents);
  const agentName = (id: string) => allAgents.find((agent) => agent.id === id)?.title;
  // The Agents list leaves out the agents the user archived; the browser's names and the working count still know them.
  const chatAgents = allAgents.filter((agent) => !agent.archived);
  const openAgent = chatAgents.find((agent) => agent.id === openAgentId);
  // An archive that failed says so while its agent has ended, and before a Stop's kept error; once it works again it says nothing.
  const agentErrors = {
    ...agentStopErrors,
    ...Object.fromEntries(
      Object.entries(archiveErrors).filter(([id]) =>
        chatAgents.some((agent) => agent.id === id && !agent.canStop),
      ),
    ),
  };
  // A Stop that failed says nothing more once its agent has ended, except that its jobs may still run.
  const ended = chatAgents.filter((agent) => !agent.canStop).map((agent) => agent.id);
  const stale = ended.filter(
    (id) => agentStopErrors[id] && !agentStopErrors[id].startsWith("Could not stop owned jobs"),
  );
  React.useEffect(() => {
    if (stale.length)
      setAgentStopErrors((previous) =>
        Object.fromEntries(Object.entries(previous).filter(([id]) => !stale.includes(id))),
      );
  }, [stale.join()]);
  /** Archive: the agent leaves the list; focus goes to the row next to it, else the list's heading. */
  const archiveChatAgent = (id: string) => {
    const agent = chatAgents.find((item) => item.id === id);
    if (!agent || agent.canStop) return;
    const chat = active;
    setArchiveErrors((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([agentId]) => agentId !== id)),
    );
    // Set before the call: the engine tells the list the agent has gone before its answer arrives.
    const target = archiveTarget("agent", listOrder(chatAgents), id);
    archiveFocus.current = target;
    setArchivedHere(true);
    window.jai
      .archiveAgent(id)
      .then(() => {
        if (activeRef.current !== chat) return;
        // From its work the list is what is left.
        if (openAgentId === id) {
          setOpenAgentId(null);
          agentFocus.current = null;
        }
      })
      .catch(() => {
        if (archiveFocus.current === target) archiveFocus.current = null;
        if (activeRef.current !== chat) return;
        setArchiveErrors((previous) => ({
          ...previous,
          [id]: "Could not archive this agent. Try again.",
        }));
      });
  };
  const openAgentWork = (id: string, sent: Received | null = null) => {
    setReceived((before) => sent && { ...sent, at: (before?.at ?? 0) + 1 });
    agentFocus.current = "back";
    setOpenJobId(null);
    setOpenAgentId(id);
  };
  const openJobView = (id: string) => {
    jobFocus.current = "back";
    setOpenAgentId(null);
    setOpenJobId(id);
  };
  const closeJob = () => {
    jobFocus.current = openJobId;
    setOpenJobId(null);
  };
  const jobError = (id: string, message?: string) =>
    setJobErrors((previous) => {
      const next = { ...previous };
      if (message) next[id] = message;
      else delete next[id];
      return next;
    });
  /** Stops one job; the reply that runs goes on. */
  const stopChatJob = (id: string) => {
    jobError(id);
    const chat = active;
    window.jai
      .stopJob(chat, id)
      .then(() => jobs.refresh(chat))
      .catch(() => jobError(id, "Could not stop this job. Try again."));
  };
  const archiveChatJob = (id: string) => {
    const chat = active;
    jobError(id);
    // The store can remove the row or close the detail before IPC answers.
    const target = archiveTarget("job", listedJobs(jobs.get().jobs), id);
    archiveFocus.current = target;
    const failed = () => {
      if (archiveFocus.current === target) archiveFocus.current = null;
      if (activeRef.current === chat) jobError(id, "Could not archive this job. Try again.");
    };
    window.jai
      .archiveJob(chat, id)
      .then((done) => {
        if (!done) return failed();
        if (activeRef.current === chat) setOpenJobId((open) => (open === id ? null : open));
      })
      .catch(failed);
  };
  const closeAgent = () => {
    agentFocus.current = openAgentId;
    setOpenAgentId(null);
  };
  // The inspector is always there: the Agents tab, also in a chat with no agents, then the Browser.
  const hasBrowser = Boolean(window.jai.browser);
  // Which remembered open choice the inspector follows: a chat that had agents keeps its pane through archiving the last one.
  const hasAgents = chatAgents.length > 0 || archivedHere;
  const paneTabs = panesReady ? paneIds(hasBrowser).map((id) => paneTabById[id]) : [];
  // On the Planner's page the Calendar and Todos panes come first, and the pane on show is the page's own.
  const dockTabs =
    plannerOpen && capabilities.planner ? [calendarTab, todosTab, ...paneTabs] : paneTabs;
  const paneKey = plannerOpen ? "planner" : active;
  const activePane = dockTabs.find((item) => item.id === panes[paneKey])?.id ?? dockTabs[0]?.id;
  const setPane = (id: string) => {
    setPanePicked(true);
    setPanes((all) => ({ ...all, [paneKey]: id }));
  };
  // What belongs to one stay in a chat goes with it. The pane does not: a chat comes back on the one it was left on.
  React.useEffect(() => {
    agentFocus.current = null;
    jobFocus.current = null;
    setJobErrors({});
    archiveFocus.current = null;
    setArchivedHere(false);
    setArchiveErrors({});
    setAgentStopErrors({});
    setFileRequest(null);
  }, [active]);
  // On a schedule's page the chat on screen is the schedule's own, in the inspector; on the list of schedules, none.
  React.useEffect(
    () =>
      setScreenChat(
        () =>
          shownScheduleChat() ??
          shownPlannerChat() ??
          (schedulesViewRef.current || plannerOpenRef.current ? null : activeRef.current),
      ),
    [],
  );
  // What the last chat said wrong is not shown beside a schedule.
  React.useEffect(() => {
    if (schedulesView || plannerOpen) setError("");
  }, [schedulesView, plannerOpen]);
  const scheduleChat =
    schedulesView?.kind === "schedule" && hasScheduleChat() ? schedulesView.id : null;
  const followsInspector = inspectorOpenKey(hasAgents) === "inspector";
  const dockedOpen = followsInspector ? inspectorOpen : noAgentsOpen;
  const setDockedOpen = followsInspector ? setInspectorOpen : setNoAgentsOpen;
  // Whether the inspector with the chat's panes is open: the Planner's page keeps a choice of its own.
  const shownOpen = plannerOpen ? plannerPaneOpen : dockedOpen;
  const frame = navigation.frameRef;
  React.useEffect(() => {
    if (!paneAsked || !plannerOpen) return;
    frame.current?.showInspector();
    // Asked again once the Planner's chat is read: coming to it closes the narrow window's sheet.
    if (panesReady) setPaneAsked(false);
  }, [paneAsked, plannerOpen, panesReady, frame]);
  const plannerPane = activePane === "calendar" || activePane === "todos";
  const showBrowser = () => {
    if (onSetup) return;
    setPane("browser");
    frame.current?.showInspector();
  };
  // Each chat keeps the inspector's width it was last given (inspectorWidths.ts).
  // A schedule's chat keeps a width of its own, apart from every chat's.
  const chatInspector = useChatInspectorWidth({
    chatId: plannerOpen ? "planner" : scheduleChat ? `schedule:${scheduleChat}` : openId,
    open: scheduleChat ? scheduleChatOpen : shownOpen,
    paneWidth:
      !scheduleChat && plannerPane
        ? plannerPaneWidth
        : scheduleChat
          ? undefined
          : activePane === "browser"
            ? browserWidth
            : activePane === "terminal"
              ? terminalWidth
              : undefined,
    frame,
  });
  // The Browser, the Terminal and the Planner's panes open at their own width, wider than the agents.
  React.useEffect(() => {
    const wanted =
      activePane === "browser"
        ? browserWidth
        : activePane === "terminal"
          ? terminalWidth
          : activePane === "calendar" || activePane === "todos"
            ? plannerPaneWidth
            : 0;
    if (!wanted || !shownOpen || schedulesViewRef.current?.kind === "schedule") return;
    const handle = requestAnimationFrame(() => {
      const pixels = frame.current?.inspectorPixels() ?? 0;
      if (pixels > 0 && pixels < wanted) frame.current?.resizeInspector(wanted);
    });
    return () => cancelAnimationFrame(handle);
  }, [activePane, shownOpen, frame]);
  // Files widens the pane while a file is open (a preview needs room), as the Browser does, and never narrows what the person set.
  const [filesWide, setFilesWide] = React.useState(false);
  // Asked once for each file opened, and not when a kept pane is shown again: the width the person set since is theirs.
  const [roomAsked, setRoomAsked] = React.useState<string | null>(null);
  const onFileOpened = React.useCallback(() => setRoomAsked(activeRef.current), []);
  React.useEffect(() => {
    if (activePane !== "files" || roomAsked !== active || !shownOpen) return;
    const handle = requestAnimationFrame(() => {
      const pixels = frame.current?.inspectorPixels() ?? 0;
      // Asked once: a sidebar that is not docked (nothing to measure) drops it.
      setRoomAsked(null);
      if (pixels <= 0) return;
      // Only a pane too narrow for the split is widened: one the person set wider is left as it is.
      if (pixels >= splitMin) return;
      frame.current?.resizeInspector(filesWidth);
      // The chat's width from now on, so that coming back finds the pane as it was left.
      chatInspector.onResize(filesWidth);
    });
    return () => cancelAnimationFrame(handle);
  }, [activePane, active, roomAsked, shownOpen, frame, chatInspector.onResize]);
  // The window's shells and their screens, made when the Terminal first shows (a chat that never opens it never loads xterm), and ended with the window.
  const terminalsRef = React.useRef<TerminalRegistry | null>(null);
  const terminals = () => {
    if (!terminalsRef.current) {
      const made: { registry?: TerminalRegistry } = {};
      const openLink = (href: string) => made.registry?.openLink(href);
      made.registry = createTerminalRegistry(
        window.jai,
        async (element) => {
          const { xtermViewFactory } = await loadChunk("xterm");
          return xtermViewFactory(readTerminalTheme, openLink)(element);
        },
        readTerminalTheme,
      );
      terminalsRef.current = made.registry;
    }
    return terminalsRef.current;
  };
  React.useEffect(() => () => terminalsRef.current?.dispose(), []);
  // The window's browser tabs, held from the start so a chat or a pane left and come back to finds them as they were.
  const browserTabs = React.useMemo(() => createBrowserTabs(), []);
  // The Browser icon in the titlebar says so while an agent works in a tab this chat's pane lists (its dot, and "an agent is working here").
  const browserWorking = React.useSyncExternalStore(browserTabs.subscribe, () =>
    workingIn(browserTabs.getState(), activeSummary?.id ?? ""),
  );
  const showAgentWork = (id: string, sent: Received | null = null) => {
    setPane("agents");
    openAgentWork(id, sent);
    frame.current?.showInspector();
  };
  const showJob = (id: string) => {
    setPane("agents");
    openJobView(id);
    frame.current?.showInspector();
  };
  // What a notification's action does. A chat that is gone is not opened, and a question answered a moment ago in the chat is no error.
  deeds.current = (deed) => {
    if (deed.do === "providers") setDialog({ kind: "plugins", view: "providers" });
    else if (deed.do === "reveal") void window.jai.revealPath(null, deed.path);
    else if (deed.do === "answer")
      void window.jai.answerDecision(deed.decisionId, deed.option).catch(() => {});
    else if (deed.do === "resume-queue") void window.jai.resumeQueue(deed.chatId).catch(() => {});
    else if (deed.do === "resume-reports") void window.jai.resumeInbox(deed.chatId).catch(() => {});
    else if (deed.do === "open-run") openChatFromSchedules(deed.chatId);
    else if (chatStore.getSummary(deed.chatId)?.scheduleId) void openLinkedChat(deed.chatId);
    // The Planner's chat has its own page, not a place in the chat list.
    else if (chatStore.getSummary(deed.chatId)?.planner) {
      setSchedulesView(null);
      setPlannerOpen(true);
    } else if (chatStore.getSummary(deed.chatId)) {
      selectChat(deed.chatId);
      // After the new chat has reset its panes.
      if (deed.do === "work") setTimeout(() => latest.current.showAgentWork(deed.agentId), 80);
    }
  };
  React.useEffect(() => {
    notifications.center.opened(active);
  }, [active, notifications]);
  // Ghost mode (docs/design/ghost-mode.md): the root says so, which fades JAI's bird in the toolbar; the app pushes the settings when one
  // changes outside this page (⇧⌘J, the View menu, the menu bar icon), and asks for Settings from the menu bar icon.
  React.useEffect(() => {
    document.documentElement.toggleAttribute("data-ghost-mode", settings?.ghostMode === true);
  }, [settings?.ghostMode]);
  React.useEffect(() => window.jai.onSettingsChanged?.((next) => setSettings(next)), []);
  // The chat the menu bar item made while its picture was still being waited for: the picture, or why there is none, goes there.
  const waitingChat = React.useRef<string | null>(null);
  screenAsk.current = () => {
    const screenApi = window.jai.screen;
    if (!screenApi || !booted.current) return;
    void screenApi.pending().then(
      async (pending) => {
        if (!pending) return;
        // A dialog that was open is put away: the new chat is what the person came for.
        setDialog(null);
        try {
          const made = waitingChat.current;
          const id =
            made && chatStore.getSummary(made) && screenProblemOf(made) === "waiting"
              ? made
              : await newChat("");
          if (pending.kind === "waiting") {
            waitingChat.current = id;
            setScreenProblem(id, "waiting");
            focusMessageField();
            return;
          }
          waitingChat.current = null;
          setScreenProblem(id, null);
          if (pending.kind === "ok") {
            const reply = await screenApi
              .attachPending(id)
              .catch(() => ({ kind: "failed" as const }));
            if (reply.kind !== "ok") setScreenProblem(id, "failed");
          } else setScreenProblem(id, pending.kind);
          focusMessageField();
        } catch (e) {
          setError(String((e as Error).message || e));
        }
      },
      () => {},
    );
  };
  React.useEffect(() => window.jai.screen?.onAsk(() => screenAsk.current()), []);
  React.useEffect(
    () => window.jai.onPausedNotice?.((notice) => notifications.center.showPaused(notice)),
    [notifications],
  );
  React.useEffect(
    () => window.jai.onNoticeCleared?.((key) => notifications.center.dismiss(key)),
    [notifications],
  );
  React.useEffect(
    () =>
      window.jai.onOpenSettings?.(() => {
        returnFocus.current = null;
        setDialog({ kind: "settings" });
      }),
    [],
  );
  React.useEffect(
    () =>
      window.jai.onNotificationOpen?.((event) =>
        // A run that failed or waits (schedules-host.ts) opens its chat.
        event.key.startsWith("run:")
          ? openChatFromSchedules(event.key.slice(4))
          : notifications.center.fromSystem(event),
      ),
    [notifications, openChatFromSchedules],
  );
  React.useEffect(
    () =>
      window.jai.browser?.onEvent((event) => {
        if (event.type === "notice" && event.kind === "saved" && event.file)
          notifications.center.apply(notifications.rules.download({ ...event, file: event.file }));
      }),
    [notifications],
  );
  // The panes' shortcuts (View menu). Under a dialog they do nothing: the shell a pane opens with would take the keyboard from it.
  const dialogUp = () =>
    isOpen(
      OVERLAY.dialogContent,
      OVERLAY.alertContent,
      OVERLAY.chatActionDialog,
      OVERLAY.sidebarDialog,
    );
  // Where the keyboard was, outside the inspector, at the last pane shortcut: hiding takes the pane away, and the keyboard goes back there.
  const paneReturn = React.useRef<HTMLElement | null>(null);
  const togglePane = (id: PaneId) => {
    if (!activeSummary || !paneTabs.some((tab) => tab.id === id) || dialogUp()) return;
    const focused = document.activeElement;
    if (
      focused instanceof HTMLElement &&
      focused !== document.body &&
      !focused.closest(".ws-inspector-dock,.ws-inspector-sheet")
    )
      paneReturn.current = focused;
    if (paneShortcut(frame.current?.inspectorShown() ?? false, activePane, id) === "hide") {
      frame.current?.toggleInspector();
      const back = paneReturn.current;
      paneReturn.current = null;
      setTimeout(() => {
        const now = document.activeElement;
        // The hidden pane may still hold the keyboard: it is kept, not taken out.
        if (back?.isConnected && (!now || now === document.body || !onScreen(now))) back.focus();
      }, 80);
      return;
    }
    setPane(id);
    frame.current?.showInspector();
  };
  const newTab = () => {
    const target = newTabTarget(frame.current?.inspectorShown() ?? false, activePane);
    if (target === "terminal") {
      if (activeSummary && !dialogUp()) {
        setPanePicked(true);
        void terminals().open(activeSummary.id);
      }
    } else if (target === "browser") {
      showBrowser();
      setTimeout(() => setNewTabRequest((value) => value + 1), 80);
    }
  };
  // A click on a file or folder link: the Files pane on it. A folder outside the shown chat's folder has no place in the tree: Finder opens it.
  const [fileRequest, setFileRequest] = React.useState<Located | null>(null);
  const showFile = (chatId: string | null, path: string) => {
    const view = activeRef.current;
    void window.jai.locatePath(view, chatId, path).then((found) => {
      if (!found || activeRef.current !== view) return;
      if (found.folder && found.relative === null) {
        // A folder with an extension may be a package, which opening would hand to its app: Finder shows it instead.
        const packaged = /[^/]\.[A-Za-z0-9]+$/.test(found.path);
        void (packaged ? window.jai.revealPath : window.jai.openPath)(chatId, path);
        return;
      }
      setFileRequest(found);
      setPane("files");
      frame.current?.showInspector();
    });
  };
  const latest = React.useRef({
    showFile,
    showBrowser,
    showAgentWork,
    showJob,
    togglePane,
    newTab,
  });
  latest.current = {
    showFile,
    showBrowser,
    showAgentWork,
    showJob,
    togglePane,
    newTab,
  };
  const pathRoute = React.useCallback(
    (chatId: string | null, path: string) => latest.current.showFile(chatId, path),
    [],
  );
  // The cards of agents in the messages (AgentRefs.tsx): the open chat's agents, and what a click does: the Agents pane on that agent's work.
  const openAgentFromMessage = React.useCallback(
    (id: string, sent?: Received) => latest.current.showAgentWork(id, sent),
    [],
  );
  const openJobFromMessage = React.useCallback((id: string) => latest.current.showJob(id), []);
  const jobRefs = React.useMemo<JobRefs>(
    () => ({ store: jobs, chatId: active, open: openJobFromMessage }),
    [jobs, active, openJobFromMessage],
  );
  const agentRefs = React.useMemo<AgentRefs>(
    () => ({
      agents: new Map(allAgents.map((agent) => [agent.id, agent])),
      open: openAgentFromMessage,
      read: openAgentFromMessage,
    }),
    [activeAgents, openAgentFromMessage],
  );
  // What a click on a web link does: the Browser pane when the app has one, else the system browser. Mail and everything else stay with the system.
  const linkRoute = React.useMemo<LinkRoute>(
    () =>
      createLinkRoute({
        browser: window.jai.browser,
        activeChat: () => activeRef.current,
        // The pane shows the tab the link opened in, even if the page does not load.
        opened: (chat, tabId, full) => {
          if (!tabId) return;
          browserTabs.show(chat, tabId);
          if (full) browserTabs.dispatch({ type: "full", tabId });
        },
        show: () => latest.current.showBrowser(),
        system: (href) => {
          void window.jai.openLink(href);
        },
      }),
    [],
  );
  React.useEffect(() => {
    const browser = window.jai.browser;
    return browser ? browserTabs.connect(browser) : undefined;
  }, [browserTabs]);
  // The menu bar's commands for the pane, and the keys a page forwards that the app uses itself. (Back, Forward, Reload and Stop Loading
  // act on the tab on show, which the pane knows: BrowserHost takes them.)
  React.useEffect(() => {
    const browser = window.jai.browser;
    if (!browser) return;
    const offCommand = browser.onCommand((command) => {
      if (command === "location") {
        latest.current.showBrowser();
        setTimeout(() => setLocationRequest((value) => value + 1), 80);
        return;
      }
      if (command === "new-tab") latest.current.newTab();
      else if (command === "toggle-browser") latest.current.togglePane("browser");
      else if (command === "toggle-files") latest.current.togglePane("files");
      else if (command === "toggle-terminal") latest.current.togglePane("terminal");
      else if (command === "notifications") setNotificationFocus((value) => value + 1);
    });
    const offKey = browser.onKey(({ key, shift }) => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          shiftKey: shift,
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    return () => {
      offCommand();
      offKey();
    };
  }, []);
  const openRouteDetails = React.useCallback((chatId: string, messageId: string) => {
    setDialog({ kind: "route", chatId, messageId });
  }, []);
  // What the open chat's session needs from the app. Nothing in it changes with a delta or a keystroke.
  // Add to Context takes an image or a PDF whole, the way a dropped file is taken.
  React.useEffect(
    () => setAttachHandler((chatId, files) => void addFiles(chatId, files)),
    [addFiles],
  );
  // A schedule's chat on screen keeps its own box for Add to Context (ScheduleChatHost).
  React.useEffect(
    () => setOpenChat(shownScheduleChat() ?? shownPlannerChat() ?? (active || undefined)),
    [active, scheduleChat, schedulePane, plannerOpen],
  );
  const addChatRef = React.useCallback((id: string) => {
    const chat = chatStore.getSummary(id);
    const into = shownScheduleChat() ?? shownPlannerChat() ?? activeRef.current;
    if (chat && into) addRef(into, { id: newRefId(), kind: "chat", chatId: id, title: chat.title });
  }, []);
  const shell = React.useMemo<SessionShell>(
    () => ({
      routes,
      cooldowns,
      settings,
      error,
      stoppingReply,
      resumingInbox,
      answering,
      pendingIngests,
      validationErrors,
      activeRef,
      acked,
      returnFocus,
      setError,
      setAnswering,
      setChatValidationError,
      stopReply,
      resumeInbox,
      queue,
      resumingQueue,
      openRouteDetails,
      openAttachmentPreview,
      pickAttachments,
      removeAttachment,
      addFiles,
      openChat: selectChat,
    }),
    [
      routes,
      cooldowns,
      settings,
      error,
      stoppingReply,
      resumingInbox,
      answering,
      pendingIngests,
      validationErrors,
      setChatValidationError,
      stopReply,
      resumeInbox,
      queue,
      resumingQueue,
      openRouteDetails,
      openAttachmentPreview,
      pickAttachments,
      removeAttachment,
      addFiles,
      selectChat,
    ],
  );
  const toasts = (
    <NotificationHost center={notifications.center} focusRequest={notificationFocus} />
  );
  const app = (
    <PlannerActionsContext.Provider value={plannerActions}>
      <PlannerEditing onAsk={askPlanner}>
        <GitHubRepoContext.Provider value={repo}>
          <ChatIdContext.Provider value={activeSummary?.id ?? null}>
            <LinkRouteContext.Provider value={linkRoute}>
              <OpenChatContext.Provider value={openLinkedChat}>
                <PathRouteContext.Provider value={pathRoute}>
                  <SessionShellContext.Provider value={shell}>
                    <AgentRefsContext.Provider value={agentRefs}>
                      <JobRefsContext.Provider value={jobRefs}>
                        {/* The Browser's sheet (Import Cookies) is held here, above both layouts of the inspector, so that neither the dock
                threshold nor a switch of chat unmounts it in the middle of an import. */}
                        <OpenPermissionsContext.Provider value={openPermissions}>
                          <BrowserSheetsProvider onPermissions={openPermissions}>
                            <MacFrame
                              active={active}
                              mode={
                                routes.length
                                  ? "connected"
                                  : cooldowns.length
                                    ? "cooldown"
                                    : "offline"
                              }
                              title={
                                schedulesView
                                  ? "Schedules"
                                  : plannerOpen
                                    ? "Planner"
                                    : activeSummary
                                      ? activeSummary.title
                                      : onSetup
                                        ? ""
                                        : "JAI"
                              }
                              titleLead={
                                !schedulesView && !plannerOpen && runOfActive ? (
                                  <RunBack
                                    schedule={runOfActive.schedule}
                                    onOpenSchedule={() =>
                                      setSchedulesView({
                                        kind: "schedule",
                                        id: runOfActive.scheduleId,
                                      })
                                    }
                                  />
                                ) : undefined
                              }
                              titleDetail={
                                !schedulesView && !plannerOpen ? (
                                  <>
                                    {openId && worksIn?.id === openId && (
                                      <WorksIn
                                        folder={worksIn.at.folder}
                                        missing={worksIn.at.missing}
                                        worktree={worksIn.at.worktree}
                                        onOpen={(trigger) => void openChatFolder(openId, trigger)}
                                      />
                                    )}
                                    {runOfActive && (
                                      <RunOrigin
                                        schedule={runOfActive.schedule}
                                        run={runOfActive.run}
                                      />
                                    )}
                                  </>
                                ) : undefined
                              }
                              inspectorOpen={
                                scheduleChat
                                  ? scheduleChatOpen
                                  : schedulesView
                                    ? false
                                    : plannerOpen
                                      ? plannerPaneOpen
                                      : dockedOpen
                              }
                              onInspectorOpenChange={
                                scheduleChat
                                  ? setScheduleChatOpen
                                  : plannerOpen
                                    ? setPlannerPaneOpen
                                    : setDockedOpen
                              }
                              inspectorSize={chatInspector.width}
                              onInspectorResize={chatInspector.onResize}
                              sheetWide={
                                !scheduleChat &&
                                (activePane === "browser" ||
                                  activePane === "terminal" ||
                                  (activePane === "files" && filesWide))
                              }
                              inspectorActions={(api) =>
                                scheduleChat ? (
                                  <PaneActions
                                    tabs={[scheduleRunsTab, scheduleChatTab]}
                                    active={schedulePane}
                                    open={api.open}
                                    onSelect={(id) => {
                                      setSchedulePane(id === "chat" ? "chat" : "runs");
                                      api.show();
                                    }}
                                    onToggle={api.toggle}
                                  />
                                ) : (
                                  <PaneActions
                                    tabs={dockTabs.map((tab) =>
                                      tab.id === "browser" && browserWorking
                                        ? { ...tab, status: "an agent is working here" }
                                        : tab.id === "agents" && jobRunning
                                          ? { ...tab, status: "a job is running" }
                                          : tab,
                                    )}
                                    active={activePane ?? ""}
                                    open={api.open}
                                    onSelect={(id) => {
                                      setPane(id);
                                      api.show();
                                    }}
                                    onToggle={api.toggle}
                                  />
                                )
                              }
                              inspector={
                                // The setup page has no right sidebar. Otherwise every pane shown for the last few chats stays
                                // mounted (KeptPanes).
                                onSetup ? undefined : (
                                  <KeptPanes
                                    group={
                                      scheduleChat
                                        ? `schedule:${scheduleChat}`
                                        : plannerOpen
                                          ? "planner"
                                          : active
                                    }
                                    id={scheduleChat ? schedulePane : (activePane ?? "agents")}
                                    exists={(group) =>
                                      group === "planner"
                                        ? capabilities.planner
                                        : paneGroupExists(group)
                                    }
                                    fallback={
                                      <InspectorPane id="files" label="Files" flush>
                                        {null}
                                      </InspectorPane>
                                    }
                                  >
                                    {scheduleChat ? (
                                      schedulePane === "runs" ? (
                                        <InspectorPane id="runs" label="Runs">
                                          <ScheduleRunsHost
                                            key={scheduleChat}
                                            scheduleId={scheduleChat}
                                            onOpenChat={openChatFromSchedules}
                                            onAskRun={(schedule, run) => {
                                              setSchedulePane("chat");
                                              setScheduleChatOpen(true);
                                              navigation.frameRef.current?.showInspector();
                                              void askAboutRun(
                                                schedule.id,
                                                schedule.name,
                                                run,
                                              ).catch((e) => setError(String(e?.message || e)));
                                            }}
                                          />
                                        </InspectorPane>
                                      ) : (
                                        <InspectorPane id="chat" label="Chat">
                                          <ScheduleChatHost
                                            key={scheduleChat}
                                            scheduleId={scheduleChat}
                                          />
                                        </InspectorPane>
                                      )
                                    ) : activePane === "calendar" ? (
                                      <InspectorPane id="calendar" label="Calendar" flush>
                                        <CalendarPaneHost at={plannerAt} onShow={setPlannerAt} />
                                      </InspectorPane>
                                    ) : activePane === "todos" ? (
                                      <InspectorPane id="todos" label="Todos" flush>
                                        <TodosPaneHost />
                                      </InspectorPane>
                                    ) : activePane === "files" && activeSummary ? (
                                      // Nothing new until the chat's folder is read: what was kept stays meanwhile.
                                      worksIn?.id !== activeSummary.id ? undefined : (
                                        <InspectorPane id="files" label="Files" flush>
                                          <FilesHost
                                            key={`${activeSummary.id}|${worksIn.at.folder ?? ""}|${worksIn.at.missing}`}
                                            chatId={activeSummary.id}
                                            folder={worksIn.at.folder}
                                            missing={worksIn.at.missing}
                                            onChooseFolder={() =>
                                              void openChatFolder(activeSummary.id, null)
                                            }
                                            onWide={setFilesWide}
                                            onOpened={onFileOpened}
                                            request={fileRequest}
                                            onRequestDone={() => setFileRequest(null)}
                                          />
                                        </InspectorPane>
                                      )
                                    ) : activePane === "terminal" && activeSummary ? (
                                      <InspectorPane id="terminal" label="Terminal" flush>
                                        <TerminalHost
                                          key={activeSummary.id}
                                          chatId={activeSummary.id}
                                          registry={terminals()}
                                          takesFocus={panePicked}
                                        />
                                      </InspectorPane>
                                    ) : activePane === "browser" && activeSummary ? (
                                      <InspectorPane id="browser" label="Browser" flush>
                                        <BrowserHost
                                          key={activeSummary.id}
                                          chatId={activeSummary.id}
                                          tabs={browserTabs}
                                          stopAgent={(id) => window.jai.stopTurn(id)}
                                          agentName={(id) =>
                                            activeAgents.find((agent) => agent.id === id)?.title ||
                                            chatStore.getSummary(id)?.title
                                          }
                                          locationRequest={locationRequest}
                                          newTabRequest={newTabRequest}
                                        />
                                      </InspectorPane>
                                    ) : (
                                      <InspectorPane id="agents" label="Agents">
                                        {jobShown && openJobId ? (
                                          <JobHost
                                            key={openJobId}
                                            store={jobs}
                                            chatId={active}
                                            jobId={openJobId}
                                            agentName={agentName}
                                            error={jobErrors[openJobId]}
                                            focus={jobFocus}
                                            onBack={closeJob}
                                            onStop={stopChatJob}
                                            onArchive={archiveChatJob}
                                          />
                                        ) : openAgent ? (
                                          <AgentPaneHost
                                            agent={openAgent}
                                            received={received}
                                            chatId={active}
                                            focus={agentFocus}
                                            backRef={agentBack}
                                            onStop={stopChatAgent}
                                            onArchive={archiveChatAgent}
                                            stopError={agentErrors[openAgent.id]}
                                            onBack={closeAgent}
                                          />
                                        ) : (
                                          <AgentsListHost
                                            key={active}
                                            store={jobs}
                                            chatId={active}
                                            agentName={agentName}
                                            agents={chatAgents}
                                            onOpen={openAgentWork}
                                            onStop={stopChatAgent}
                                            onArchive={archiveChatAgent}
                                            stopErrors={agentErrors}
                                            focus={agentFocus}
                                            archiveFocus={archiveFocus}
                                            view={workListView}
                                            jobFocus={jobFocus}
                                            jobErrors={jobErrors}
                                            onOpenJob={openJobView}
                                            onStopJob={stopChatJob}
                                            onArchiveJob={archiveChatJob}
                                          />
                                        )}
                                      </InspectorPane>
                                    )}
                                  </KeptPanes>
                                )
                              }
                              frameRef={navigation.frameRef}
                              // At the top right of the window; beside the Browser's page rather than over it, which would freeze the page.
                              overlay={
                                !scheduleChat && activePane === "browser" && shownOpen
                                  ? undefined
                                  : toasts
                              }
                              chatOverlay={
                                !scheduleChat && activePane === "browser" && shownOpen
                                  ? toasts
                                  : undefined
                              }
                              collapsedToolbar={
                                <JaiMenu
                                  onCreate={navigation.changeCreation}
                                  onPlugins={openPlugins}
                                  onSettings={openSettings}
                                />
                              }
                              sidebar={
                                <ChatSidebar
                                  store={engineStore}
                                  persistExpansion
                                  revision={revision}
                                  onToggleSidebar={() =>
                                    navigation.frameRef.current?.toggleSidebar()
                                  }
                                  chooseFolder={chooseFolder}
                                  onChatFolder={openChatFolder}
                                  chatLogs={chatLogs}
                                  onFolderWorkspace={openFolderWorkspace}
                                  onUndoable={undoable}
                                  mode={routes.length ? "workspace" : "offline"}
                                  chats={summaries}
                                  active={schedulesView || plannerOpen ? "" : active}
                                  top={
                                    <div className="sc-entry-block">
                                      {noChat && (
                                        <Button
                                          type="button"
                                          variant="ghost"
                                          className="pl-plain sc-entry"
                                          data-active={
                                            (!picked && !schedulesView && !plannerOpen) || undefined
                                          }
                                          onClick={() => {
                                            setSchedulesView(null);
                                            setPlannerOpen(false);
                                            setActive("");
                                          }}
                                        >
                                          <ListChecks size={16} aria-hidden="true" />
                                          <span>Guide</span>
                                        </Button>
                                      )}
                                      {capabilities.planner && (
                                        <PlannerEntry
                                          active={plannerOpen}
                                          onClick={() => {
                                            setSchedulesView(null);
                                            setPlannerOpen(true);
                                          }}
                                        />
                                      )}
                                      {showsSchedules ? (
                                        <SchedulesEntry
                                          active={onSchedules}
                                          dot={schedulesOverview.overview?.attention}
                                          onClick={() => setSchedulesView({ kind: "list" })}
                                        />
                                      ) : (
                                        (noChat || capabilities.planner) && (
                                          <hr className="sc-rule" />
                                        )
                                      )}
                                    </div>
                                  }
                                  onRename={async (id, name) => {
                                    const renamed = await window.jai.renameChat(id, name);
                                    chatStore.applyChat(renamed);
                                  }}
                                  onDelete={deleteChat}
                                  onAddToContext={addChatRef}
                                  onSelect={selectChat}
                                  onNew={newChat}
                                  creation={navigation.creation}
                                  onCreationChange={navigation.changeCreation}
                                  creationFinalFocus={navigation.creationFocus}
                                  onPlugins={openPlugins}
                                  onSettings={openSettings}
                                  statusFor={attention}
                                />
                              }
                            >
                              {/* The page in the main area stays mounted when another takes its place (a chat's transcript, its draft and
                                  where it is scrolled to; the Planner; Schedules), so nothing is saved and put back (AGENTS.md, UI). */}
                              <KeptPanes
                                group={
                                  schedulesView
                                    ? "page:schedules"
                                    : plannerOpen
                                      ? "page:planner"
                                      : picked
                                }
                                id="page"
                                exists={pageExists}
                                free={isPage}
                                onKept={pinKept}
                              >
                                {schedulesView ? (
                                  <SchedulesHost
                                    view={schedulesView}
                                    onView={setSchedulesView}
                                    onOpenChat={openChatFromSchedules}
                                    routes={routes}
                                    defaultRoute={activeSummary?.preferredRoute ?? "automatic"}
                                    chooseFolder={chooseFolder}
                                    onOpenPermissions={openPermissions}
                                    onOpenAccounts={openAccounts}
                                  />
                                ) : plannerOpen ? (
                                  <PlannerHost />
                                ) : activeSummary ? (
                                  // Its own chat and repository: a hidden chat is drawn again for what the open one is.
                                  <ChatIdContext.Provider value={activeSummary.id}>
                                    <GitHubRepoContext.Provider value={repo}>
                                      <ChatSessionView chatId={active} />
                                    </GitHubRepoContext.Provider>
                                  </ChatIdContext.Provider>
                                ) : onSetup ? (
                                  marketplace.enabled ? (
                                    <SetupPage
                                      market={marketplace}
                                      error={error}
                                      onBrowse={(trigger, only) =>
                                        openPlugins(trigger, "catalog", only)
                                      }
                                      onStart={startChat}
                                    />
                                  ) : (
                                    <SourceSetupPage
                                      connected={routes.length + cooldowns.length > 0}
                                      error={error}
                                      onOpenProviders={(trigger) => {
                                        returnFocus.current = trigger;
                                        setDialog({ kind: "plugins", view: "providers" });
                                      }}
                                      onStart={startChat}
                                    />
                                  )
                                ) : undefined}
                              </KeptPanes>
                              <WorkingFolderDialog
                                target={workingFolder}
                                chooseFolder={chooseFolder}
                                onSave={async (target, path) => {
                                  if (target.kind === "chat")
                                    chatStore.applyChat(
                                      await window.jai.setChatWorkspace(target.id, path),
                                    );
                                  else {
                                    await window.jai.setFolderWorkspace(target.id, path);
                                    setRevision((value) => value + 1);
                                  }
                                  readWorksIn();
                                }}
                                onClose={() => setWorkingFolder(null)}
                                finalFocus={returnFocus}
                              />
                              <Spotlight
                                open={navigation.spotlight}
                                onClose={navigation.closeSpotlight}
                                chats={recentChats}
                                onSelectChat={selectChat}
                                onCreate={navigation.createFromSpotlight}
                                finalFocus={navigation.creation ? false : navigation.spotlightFocus}
                              />
                              <SettingsDialog
                                open={dialog?.kind === "settings"}
                                onClose={() => setDialog(null)}
                                initialSection={
                                  dialog?.kind === "settings" ? dialog.section : undefined
                                }
                                api={window.jai}
                                onAutomaticChanged={setSettings}
                                finalFocus={returnFocus}
                                working={() =>
                                  countWork(chatStore.getSummaries(), agentStore.all())
                                }
                              />
                              <PluginsDialog
                                open={pluginsOpen}
                                onClose={() => setDialog(null)}
                                api={window.jai}
                                marketplace={marketplace.enabled ? marketplace : undefined}
                                onProvidersChanged={refreshRoutes}
                                initialView={dialog?.kind === "plugins" ? dialog.view : undefined}
                                only={dialog?.kind === "plugins" ? dialog.only : undefined}
                                initialTab={
                                  dialog?.kind === "plugins" && dialog.tab
                                    ? dialog.tab
                                    : marketplace.installedRead &&
                                        !marketplace.installed.lineages.length
                                      ? "catalog"
                                      : "installed"
                                }
                                finalFocus={returnFocus}
                              />
                              {marketplace.enabled && (
                                <>
                                  <MarketplaceReviewDialog market={marketplace} />
                                </>
                              )}
                              <AttachmentPreviewDialog
                                attachment={previewItem}
                                onClose={closeAttachmentPreview}
                                finalFocus={returnFocus}
                              />
                              <Dialog
                                open={dialog?.kind === "route"}
                                onOpenChange={(open) => {
                                  if (!open) setDialog(null);
                                }}
                              >
                                <DialogContent finalFocus={returnFocus}>
                                  <DialogHeader>
                                    <DialogTitle>Route details</DialogTitle>
                                    <DialogDescription>
                                      The model and provider used for this reply.
                                    </DialogDescription>
                                  </DialogHeader>
                                  {dialog?.kind === "route" && (
                                    <RouteDetails
                                      chatId={dialog.chatId}
                                      messageId={dialog.messageId}
                                    />
                                  )}
                                  <DialogFooter>
                                    <DialogClose render={<Button />}>Done</DialogClose>
                                  </DialogFooter>
                                </DialogContent>
                              </Dialog>
                              <div className="undo-toast-host" role="status">
                                {undo && (
                                  <UndoToast
                                    message={undo.message}
                                    onUndo={() => {
                                      void undoLatest();
                                    }}
                                  />
                                )}
                              </div>
                            </MacFrame>
                          </BrowserSheetsProvider>
                        </OpenPermissionsContext.Provider>
                      </JobRefsContext.Provider>
                    </AgentRefsContext.Provider>
                  </SessionShellContext.Provider>
                </PathRouteContext.Provider>
              </OpenChatContext.Provider>
            </LinkRouteContext.Provider>
          </ChatIdContext.Provider>
        </GitHubRepoContext.Provider>
      </PlannerEditing>
    </PlannerActionsContext.Provider>
  );
  return (
    <InstalledCapabilitiesContext.Provider value={capabilities}>
      {app}
    </InstalledCapabilitiesContext.Provider>
  );
}
