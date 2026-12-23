import * as React from "react";
import {
  CircleUserRound,
  KeyRound,
  LogIn,
  Monitor,
  Plug2,
  Plus,
  Puzzle,
  ScrollText,
  RefreshCw,
  ShieldCheck,
  Shuffle,
  Trash2,
} from "lucide-react";
import { MarketplacePanel } from "./Marketplace";
import { useInstalledCapabilities } from "./InstalledCapabilities";
import type { MarketplaceController } from "./useMarketplace";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import { Button } from "@jai/ui/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@jai/ui/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@jai/ui/components/ui/dialog";
import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import {
  isRemovedPickerModel,
  matchesModelKey,
  modelKey,
  pickerModelRoutes,
} from "@jai/plugin-api/models";
import type { PlannerPrefs } from "@jai/plugin-api/contracts";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from "@jai/ui/components/ui/sidebar";
import { TooltipProvider } from "@jai/ui/components/ui/tooltip";
import { ModelSelect, modelLabel } from "./ModelSelect";
import {
  PermissionsSettings,
  type PermissionsAPI,
  type ScheduleAccessAPI,
  type Working,
} from "./Permissions";
import {
  LoggerRow,
  bytesLabel,
  fileDefaults,
  sizeLabel,
  type FileOptionKey,
  type FileSettings,
  type LoggerRowState,
} from "./Logger";
import { SkillsRow } from "./Skills";
import { ContextRow } from "./Context";
import { PromptSettings, promptFields } from "./PromptSettings";
import {
  ENVIRONMENT_FIELDS,
  OWN_INSTRUCTIONS_CAP,
  type EnvironmentField,
  type PromptStatus,
} from "@jai/plugin-api/environment";
import { RouterRow } from "./Router";
import { ThemeSettings } from "@jai/ui/components/ui/theme-settings";
import { emptyThemeStore } from "@tntfx/jai-theme";
import {
  applyThemeMode,
  getThemeAppearance,
  refreshThemeAppearance,
  saveThemeAppearance,
  subscribeThemeAppearance,
} from "./themeAppearance";
import { GHOST_LOAD_FAILED, GHOST_SAVE_FAILED, GhostModeRow, ModeRow } from "./AppearanceRows";
import { type LessonKey, MemoryRow } from "./Memory";
import { InstructionsRow, type InstructionsRowState } from "./Instructions";
import { IconAction } from "./IconAction";
import { KeyEditor } from "./KeyEditor";
import { SwitchToolQuestion, ToolPluginRow, type ToolPluginView } from "./ToolPlugins";
import {
  NoPluginMatch,
  PluginGroup,
  PluginNotice,
  PluginSearchField,
  PluginsPaneProvider,
  usePluginsPaneState,
  type PluginsPaneInitial,
} from "./PluginsPane";
import { AccountsSettings, accountsAccess } from "./Accounts";
import { cleanIpcErrorMessage } from "./attachmentHelpers";

export type SubscriptionProvider = "antigravity" | "codex" | "claude";
export type RouterProvider = "openrouter" | "orcarouter";
type ProviderId = SubscriptionProvider | RouterProvider;
export type ProviderStatus = {
  id: ProviderId;
  status: "connected" | "signed-out" | "unavailable" | "checking";
  detail?: string;
  account?: string;
  email?: string;
  profileId?: string;
  inUse?: boolean;
  needsConsent?: boolean;
  signInAvailable?: boolean;
  canSignOut?: boolean;
  /** Removing it leaves its CLI signed in (Claude Code in Terminal). */
  keepsCliSignIn?: boolean;
};

export type SettingsSection =
  | "appearance"
  | "accounts"
  | "providers"
  | "automatic"
  | "plugins"
  | "prompt"
  | "permissions";

export type AppSettings = {
  automaticQuick: string | null;
  automaticReasoning: string | null;
  learnFromWork: boolean;
  useLessons: boolean;
  /** Settings > Appearance: JAI's window is left out of screenshots, screen sharing and recordings. */
  ghostMode?: boolean;
  /** The Planner's calendars menu: what is hidden and the colours picked, or null before any choice. */
  planner?: PlannerPrefs | null;
  /** Settings > Plugins: the saved logger, or null for the app's default, and the File logger's caps. */
  logger?: string | null;
  logKeepDays?: number;
  logFileMB?: number;
  logTotalMB?: number;
  /** Settings > Plugins: the saved Instructions choice, or null for the app's default. */
  instructions?: string | null;
  instructionsScope?: "global" | "local";
  /** Settings > Plugins: the saved skill system, or null for the default. */
  skills?: string | null;
  /** Settings > Plugins: the saved router, or null for the default. */
  router?: string | null;
  /** Settings > Plugins: the saved context choice, or null for the default. */
  context?: string | null;
  /** Settings > Plugins: the saved memory, or null for the default. */
  memory?: string | null;
  /** Settings > Prompt: the fields sent with messages (null for the app's default) and the person's own instructions. */
  environment?: EnvironmentField[] | null;
  ownInstructions?: string | null;
};
/** What Settings > Plugins > Memory shows (main.ts `jai:memory-status`). */
export type MemoryStatus = SkillsStatus;
/** What Settings > Plugins > Skills shows (main.ts `jai:skills-status`). */
export type SkillsStatus = {
  value: string;
  defaultTag: string;
  available: string[];
  launchSwitch?: string;
  unknownSaved?: string;
};
/** What Settings > Plugins > Logger shows (main.ts `jai:logger-status`). */
export type LoggerStatus = {
  value: string;
  defaultTag: string;
  launchSwitch?: string;
  unknownSaved?: string;
  caps: FileSettings;
  saved: { bytes: number; days: number };
  writeError?: string;
};
/** What Settings > Plugins shows: the instructions in use and why, the scope, and the files every chat gets (main.ts `jai:instructions-status`). */
export type InstructionsStatus = {
  value: string;
  defaultTag: string;
  scope: "global" | "local";
  launchSwitch?: string;
  unknownSaved?: string;
  /** Null when the files couldn't be looked for. */
  files: { path: string; note?: string }[] | null;
  skipped: { path: string; reason: string }[];
};
type SettingsRoute = {
  id: string;
  account?: string;
  provider: string;
  model: string;
  displayName?: string;
  billing?: string;
  managedSession?: boolean;
  userTurnOnly?: boolean;
  chatPickOnly?: boolean;
};

export type ProviderSettingsAPI = {
  providerStatus(): Promise<ProviderStatus[]>;
  signInProvider(id: SubscriptionProvider, profileId?: string): Promise<void>;
  signOutProviderAccount(provider: SubscriptionProvider, profileId: string): Promise<void>;
  useChatGPTAccount?(profileId: string): Promise<void>;
  saveProviderKey(id: RouterProvider, key: string): Promise<void>;
  removeProviderKey(id: RouterProvider): Promise<void>;
  getSettings(): Promise<AppSettings>;
  /** Ghost mode: whether ⇧⌘J is held for every app (false: another app has it), asked when Settings opens. */
  ghostStatus?(): Promise<{ shortcut: boolean }>;
  /** The app pushes the settings when one changes elsewhere (the shortcut, the View menu, the menu bar icon), and whether ⇧⌘J is held. */
  onSettingsChanged?(callback: (settings: AppSettings) => void): () => void;
  onGhostStatus?(callback: (status: { shortcut: boolean }) => void): () => void;
  setSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): Promise<AppSettings>;
  routes(): Promise<SettingsRoute[]>;
  /** Settings > Plugins, the tool families (main.ts `jai:tool-plugins`). */
  toolPlugins?(): Promise<ToolPluginView[]>;
  chooseToolPlugin?(family: string, key: string): Promise<void>;
  saveToolSecret?(id: string, value: string): Promise<void>;
  removeToolSecret?(id: string): Promise<void>;
  loggerStatus(): Promise<LoggerStatus>;
  /** What lowering the File caps to these would remove now: files, bytes and days. */
  logsOverCaps(
    caps: Partial<FileSettings>,
  ): Promise<{ files: number; bytes: number; days: number }>;
  /** Opens the logs folder in Finder, or one chat's folder of day files. */
  showLogs(chatId?: string): Promise<boolean>;
  chatHasLogs(chatId: string): Promise<boolean>;
  instructionsStatus(): Promise<InstructionsStatus>;
  /** Settings > Prompt (main.ts `jai:prompt-status`). */
  promptStatus?(): Promise<PromptStatus>;
  skillsStatus(): Promise<SkillsStatus>;
  routerStatus?(): Promise<SkillsStatus>;
  /** Settings > Plugins > Context (main.ts `jai:context-status`). */
  contextStatus?(): Promise<SkillsStatus>;
  memoryStatus(): Promise<MemoryStatus>;
  /** Settings > Permissions: what macOS lets the commands of JAI's agents reach, and the main process's answers (permissions.ts). */
  permissions: PermissionsAPI;
};

/** Settings > Permissions, For schedules: the app's schedule calls, when it has them. */
function scheduleAccess(api: object): ScheduleAccessAPI | undefined {
  const schedules = (api as { schedules?: Partial<ScheduleAccessAPI> }).schedules;
  return typeof schedules?.loginItem === "function" && typeof schedules.wakeOff === "function"
    ? (schedules as ScheduleAccessAPI)
    : undefined;
}

const labels: Record<ProviderId, string> = {
  antigravity: "Google",
  claude: "Anthropic",
  codex: "ChatGPT",
  openrouter: "OpenRouter",
  orcarouter: "OrcaRouter",
};
const initialStatuses: ProviderStatus[] = (Object.keys(labels) as ProviderId[]).map((id) => ({
  id,
  status: "checking",
}));
const statusLabels: Record<ProviderStatus["status"], string> = {
  connected: "Connected",
  "signed-out": "Signed out",
  unavailable: "Unavailable",
  checking: "Checking…",
};

type Appearance = "system" | "light" | "dark";
const appearanceKey = "jai-appearance";

function getAppearance(): Appearance {
  try {
    const value = localStorage.getItem(appearanceKey);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

function applyAppearance(media: MediaQueryList) {
  const appearance = getAppearance();
  applyThemeMode(appearance === "system" ? (media.matches ? "dark" : "light") : appearance);
}

function reportWindowTheme(appearance: Appearance) {
  void window.jai?.windowTheme?.(appearance)?.catch((error: unknown) => {
    console.error("Could not set the window theme", error);
  });
}

export function initializeAppearance() {
  const root = document.documentElement;
  let receivedLive = false;
  const applySurface = (surface: unknown) => {
    if (surface === "vibrant" || surface === "solid") root.dataset.surface = surface;
  };
  window.jai?.onWindowSurface?.((surface) => {
    receivedLive = true;
    applySurface(surface);
  });
  void window.jai
    ?.windowSurface?.()
    .then((surface) => {
      if (!receivedLive) applySurface(surface);
    })
    .catch((error: unknown) => {
      console.error("Could not read the window surface", error);
    });
  reportWindowTheme(getAppearance());
  const media = matchMedia("(prefers-color-scheme: dark)");
  applyAppearance(media);
  media.addEventListener("change", () => applyAppearance(media));
}

const previewThemes = { store: emptyThemeStore(), recovered: false, revision: "preview" };
const noThemeSubscription = () => () => {};
const getPreviewThemes = () => previewThemes;

function AppearanceSettings({ preview, api }: { preview: boolean; api: ProviderSettingsAPI }) {
  const [appearance, setAppearance] = React.useState<Appearance>(() =>
    preview ? "system" : getAppearance(),
  );
  const themes = React.useSyncExternalStore(
    preview ? noThemeSubscription : subscribeThemeAppearance,
    preview ? getPreviewThemes : getThemeAppearance,
  );
  // Ghost mode is a saved setting the app applies; null while it loads or if loading failed. It may be changed elsewhere while this is
  // open (⇧⌘J, the View menu, the menu bar icon): the app pushes the settings, and they are read again.
  const [ghost, setGhost] = React.useState<boolean | null>(preview ? false : null);
  const [held, setHeld] = React.useState(false);
  const [ghostError, setGhostError] = React.useState("");
  const latest = React.useRef(0);
  React.useEffect(() => {
    if (preview) return;
    let current = true;
    const take = (stored: AppSettings) => {
      if (!current) return;
      setGhost(Boolean(stored.ghostMode));
    };
    api.getSettings().then(take, () => {
      if (current) setGhostError(GHOST_LOAD_FAILED);
    });
    api.ghostStatus?.().then(
      (status) => current && setHeld(!status.shortcut),
      () => {},
    );
    const offSettings = api.onSettingsChanged?.(take);
    const offStatus = api.onGhostStatus?.((status) => current && setHeld(!status.shortcut));
    return () => {
      current = false;
      offSettings?.();
      offStatus?.();
    };
  }, [api, preview]);
  const save = (on: boolean) => {
    if (preview) return setGhost(on);
    const mine = ++latest.current;
    setGhostError("");
    api.setSetting("ghostMode", on).then(
      (stored) => {
        if (mine === latest.current) setGhost(Boolean(stored.ghostMode));
      },
      () => {
        if (mine === latest.current) setGhostError(GHOST_SAVE_FAILED);
      },
    );
  };
  return (
    <>
      <ModeRow
        value={appearance}
        onChange={(value) => {
          setAppearance(value);
          if (!preview) {
            localStorage.setItem(appearanceKey, value);
            reportWindowTheme(value);
            applyAppearance(matchMedia("(prefers-color-scheme: dark)"));
          }
        }}
      />
      <ThemeSettings
        snapshot={themes}
        save={saveThemeAppearance}
        pickFile={window.jai?.themePick}
        refresh={refreshThemeAppearance}
        disabled={preview || !window.jai?.themeWrite}
        formatError={cleanIpcErrorMessage}
      />
      <div className="border-t border-border">
        <GhostModeRow
          state={{ on: ghost, error: ghostError, shortcut: { held } }}
          onChange={save}
        />
      </div>
    </>
  );
}

/** Settings > Prompt. What is typed is saved as it is typed, so that quitting loses nothing. */
function PromptSection({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<PromptStatus>();
  const [own, setOwn] = React.useState("");
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let current = true;
    api.promptStatus?.().then(
      (next) => {
        if (!current) return;
        setStatus(next);
        setOwn(next.ownInstructions);
      },
      () => {
        if (current) setError("Couldn’t load these settings.");
      },
    );
    return () => {
      current = false;
    };
  }, [api]);
  const type = (text: string) => {
    setOwn(text);
    setError("");
    // Too long is shown and not saved; what was saved before stays.
    if (text.length > OWN_INSTRUCTIONS_CAP) return;
    api
      .setSetting("ownInstructions", text.trim() ? text : null)
      .catch(() => setError("Couldn’t save your instructions."));
  };
  const toggle = (id: string, on: boolean) => {
    if (!status) return;
    const next = ENVIRONMENT_FIELDS.filter((field) =>
      field === id ? on : status.on.includes(field),
    );
    setError("");
    setStatus({ ...status, on: next });
    api.setSetting("environment", next).catch(() => {
      setError("Couldn’t save that choice.");
      // What is saved, not what was shown before: an earlier click may have failed too.
      api.promptStatus?.().then(setStatus, () => {});
    });
  };
  return (
    <>
      {error && (
        <p role="alert" className="py-1 text-sm text-destructive">
          {error}
        </p>
      )}
      {status && (
        <PromptSettings
          instructions={own}
          fields={promptFields(status)}
          onInstructions={type}
          onField={toggle}
        />
      )}
    </>
  );
}

/** Default models for Automatic. Each list holds the subscription models that are signed in now. */
function AutomaticSettings({
  api,
  onChange,
}: {
  api: ProviderSettingsAPI;
  onChange?: (settings: AppSettings) => void;
}) {
  const [settings, setSettings] = React.useState<AppSettings>();
  const [subscriptions, setSubscriptions] = React.useState<SettingsRoute[]>([]);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let current = true;
    Promise.all([api.getSettings(), api.routes()])
      .then(([stored, routes]) => {
        if (!current) return;
        setSubscriptions(
          routes.filter(
            (route) =>
              route.billing !== "key" &&
              !route.managedSession &&
              !route.userTurnOnly &&
              !route.chatPickOnly,
          ),
        );
        setSettings(stored);
      })
      .catch(() => {
        if (current) setError("Couldn’t load the Automatic settings.");
      });
    return () => {
      current = false;
    };
  }, [api]);
  const models = React.useMemo(() => {
    // A saved older model remains available while its subscription offers it.
    const saved = [settings?.automaticQuick, settings?.automaticReasoning];
    return [
      ...pickerModelRoutes(subscriptions),
      ...subscriptions.filter(
        (route) =>
          !isRemovedPickerModel(route) && saved.some((key) => key && matchesModelKey(route, key)),
      ),
    ];
  }, [settings, subscriptions]);
  const choose = (key: "automaticQuick" | "automaticReasoning", value: string) => {
    setError("");
    api
      .setSetting(key, value || null)
      .then((next) => {
        setSettings(next);
        onChange?.(next);
      })
      .catch(() => setError("Couldn’t save that choice."));
  };
  // A saved default the pickers do not show is named, as the composer names such a pin; Automatic still honours it.
  const savedLabel = (stored: string) => {
    const route = subscriptions.find((r) => matchesModelKey(r, stored));
    return route ? `${modelLabel(route)} (not offered)` : "Saved model";
  };
  const row = (key: "automaticQuick" | "automaticReasoning", title: string, hint: string) => {
    const storedValue = settings?.[key] ?? "";
    const model = models.find((route) => matchesModelKey(route, storedValue));
    const value = model ? modelKey(model) : storedValue;
    return (
      <label className="flex items-center justify-between gap-4 py-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium">{title}</span>
          <span className="block text-xs text-muted-foreground">{hint}</span>
        </span>
        <ModelSelect
          routes={models}
          aria-label={title}
          value={value}
          disabled={!settings}
          onChange={(event) => choose(key, event.currentTarget.value)}
        >
          <NativeSelectOption value="">Automatic</NativeSelectOption>
          {value && !model && (
            <NativeSelectOption value={value} disabled>
              {savedLabel(storedValue)}
            </NativeSelectOption>
          )}
        </ModelSelect>
      </label>
    );
  };
  return (
    <>
      {error && (
        <p role="alert" className="py-1 text-sm text-destructive">
          {error}
        </p>
      )}
      {row("automaticQuick", "Quick model", "Used for simple requests.")}
      {row(
        "automaticReasoning",
        "Reasoning model",
        "Used for analysis, debugging and complex requests.",
      )}
      <p className="py-2 text-xs text-muted-foreground">
        Automatic checks tool and effort support, uses reported quota when available, and spreads
        requests across accounts. When every subscription is limited, it uses the free models on
        your OpenRouter or OrcaRouter key.
      </p>
    </>
  );
}

/** Settings > Plugins: the Instructions choice, read each time the section opens. A change applies from each chat's next message. */
function PluginsSettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<InstructionsStatus>();
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let current = true;
    api
      .instructionsStatus()
      .then((next) => {
        if (current) setStatus(next);
      })
      .catch(() => {
        if (current) setError("Couldn’t load the instructions.");
      });
    return () => {
      current = false;
    };
  }, [api]);
  // Only the latest change's answer is shown. A save that worked shows what was saved even if reading the status again fails.
  const latest = React.useRef(0);
  const save = (key: "instructions" | "instructionsScope", value: string) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting(key, value as never).then(
      () =>
        api.instructionsStatus().then(
          (next) => {
            if (mine === latest.current) setStatus(next);
          },
          () => {
            if (mine === latest.current)
              setStatus(
                (old) =>
                  old && {
                    ...old,
                    ...(key === "instructions"
                      ? { value, unknownSaved: undefined }
                      : { scope: value as "global" | "local" }),
                    files: null,
                    skipped: [],
                  },
              );
          },
        ),
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  const state: InstructionsRowState = {
    value: status?.value ?? null,
    defaultTag: status?.defaultTag ?? "",
    scope: status?.scope ?? null,
    ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
    ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
    ...(status ? { files: status.files, skipped: status.skipped } : {}),
    ...(error ? { error } : {}),
  };
  return (
    <>
      <PluginGroup name="Chats">
        <MemorySettings api={api} />
        {api.contextStatus && <ContextSettings api={api} />}
        <SkillsSettings api={api} />
        {api.routerStatus && <RouterSettings api={api} />}
        <InstructionsRow
          state={state}
          onChange={(tag) => save("instructions", tag)}
          onScope={(scope) => save("instructionsScope", scope)}
        />
      </PluginGroup>
      <PluginGroup name="Tools">{api.toolPlugins && <ToolPluginSettings api={api} />}</PluginGroup>
      <PluginGroup name="Logs">
        <LoggerSettings api={api} />
      </PluginGroup>
      <NoPluginMatch />
    </>
  );
}

const capSetting: Record<FileOptionKey, "logKeepDays" | "logFileMB" | "logTotalMB"> = {
  keepDays: "logKeepDays",
  fileMB: "logFileMB",
  totalMB: "logTotalMB",
};

/** Settings > Plugins > Memory (docs/design/settings-memory.md): which memory chats and agents run with. */
function MemorySettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<MemoryStatus>();
  const [error, setError] = React.useState("");
  const reload = React.useCallback(
    () =>
      api.memoryStatus().then(
        (next) => setStatus(next),
        () => setError("Couldn’t load the memory."),
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const latest = React.useRef(0);
  const save = (tag: string) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting("memory", tag).then(
      () => {
        if (mine === latest.current) void reload();
      },
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  // The lessons switches (docs/learning-memory-plan.md, section 4) are saved settings; null while they load or if loading failed.
  const [lessons, setLessons] = React.useState<Record<LessonKey, boolean> | null>(null);
  const [lessonsError, setLessonsError] = React.useState("");
  const pick = (stored: AppSettings) => ({
    learnFromWork: Boolean(stored.learnFromWork),
    useLessons: Boolean(stored.useLessons),
  });
  React.useEffect(() => {
    let current = true;
    api.getSettings().then(
      (stored) => {
        if (current) setLessons(pick(stored));
      },
      () => {
        if (current) setLessonsError("Couldn’t load the lessons settings.");
      },
    );
    return () => {
      current = false;
    };
  }, [api]);
  // Each switch answers only for itself, from its own latest save, so saves to both at once can't undo or hide each other.
  const latestLesson = React.useRef<Record<LessonKey, number>>({ learnFromWork: 0, useLessons: 0 });
  const setLesson = (key: LessonKey, on: boolean) => {
    const mine = ++latestLesson.current[key];
    setLessonsError("");
    api.setSetting(key, on).then(
      (stored) => {
        if (mine === latestLesson.current[key])
          setLessons((old) => old && { ...old, [key]: Boolean(stored[key]) });
      },
      () => {
        if (mine === latestLesson.current[key]) setLessonsError("Couldn’t save that choice.");
      },
    );
  };
  return (
    <MemoryRow
      state={{
        value: status?.value ?? null,
        defaultTag: status?.defaultTag ?? "",
        ...(status ? { available: status.available } : {}),
        ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
        ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
        ...(error ? { error } : {}),
        lessons,
        ...(lessonsError ? { lessonsError } : {}),
      }}
      onChange={save}
      onLesson={setLesson}
    />
  );
}

/** Settings > Plugins > Skills (docs/design/settings-skills.md): which skill system chats run with. */
function SkillsSettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<SkillsStatus>();
  const [error, setError] = React.useState("");
  const reload = React.useCallback(
    () =>
      api.skillsStatus().then(
        (next) => setStatus(next),
        () => setError("Couldn’t load the skill system."),
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const latest = React.useRef(0);
  const save = (tag: string) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting("skills", tag).then(
      () => {
        if (mine === latest.current) void reload();
      },
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  return (
    <SkillsRow
      state={{
        value: status?.value ?? null,
        defaultTag: status?.defaultTag ?? "",
        ...(status ? { available: status.available } : {}),
        ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
        ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
        ...(error ? { error } : {}),
      }}
      onChange={save}
    />
  );
}

/** Settings > Plugins > Context: how a chat's history is kept and compacted (docs/design/settings-plugins.md, Revision 4). */
function ContextSettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<SkillsStatus>();
  const [error, setError] = React.useState("");
  const reload = React.useCallback(
    () =>
      api.contextStatus!().then(
        (next) => setStatus(next),
        () => setError("Couldn’t load the context choice."),
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const latest = React.useRef(0);
  const save = (tag: string) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting("context", tag).then(
      () => {
        if (mine === latest.current) void reload();
      },
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  return (
    <ContextRow
      state={{
        value: status?.value ?? null,
        defaultTag: status?.defaultTag ?? "",
        ...(status ? { available: status.available } : {}),
        ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
        ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
        ...(error ? { error } : {}),
      }}
      onChange={save}
    />
  );
}

/** Settings > Plugins > Router: how Automatic chooses a model and an effort. */
function RouterSettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<SkillsStatus>();
  const [error, setError] = React.useState("");
  const reload = React.useCallback(
    () =>
      api.routerStatus!().then(
        (next) => setStatus(next),
        () => setError("Couldn’t load the router."),
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const latest = React.useRef(0);
  const save = (tag: string) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting("router", tag).then(
      () => {
        if (mine === latest.current) void reload();
      },
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  return (
    <RouterRow
      state={{
        value: status?.value ?? null,
        defaultTag: status?.defaultTag ?? "",
        ...(status ? { available: status.available } : {}),
        ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
        ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
        ...(error ? { error } : {}),
      }}
      onChange={save}
    />
  );
}

/** Settings > Plugins > Logger (docs/design/settings-logger.md): None, Console or File, File's caps, and the saved logs. */
function LoggerSettings({ api }: { api: ProviderSettingsAPI }) {
  const [status, setStatus] = React.useState<LoggerStatus>();
  const [error, setError] = React.useState("");
  // A lower cap that removes saved logs waits here for its confirmation.
  const [confirm, setConfirm] = React.useState<{
    key: FileOptionKey;
    value: number;
    files: number;
    bytes: number;
    days: number;
  } | null>(null);
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const reload = React.useCallback(
    () =>
      api.loggerStatus().then(
        (next) => setStatus(next),
        () => setError("Couldn’t load the logger."),
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const latest = React.useRef(0);
  const save = (key: Parameters<ProviderSettingsAPI["setSetting"]>[0], value: string | number) => {
    const mine = ++latest.current;
    setError("");
    api.setSetting(key, value as never).then(
      () => {
        if (mine === latest.current) void reload();
      },
      () => {
        if (mine === latest.current) setError("Couldn’t save that choice.");
      },
    );
  };
  const option = (key: FileOptionKey, value: number) => {
    const current = status?.caps[key];
    // Only fewer days or a smaller total removes logs; the file cap applies to what is written next.
    if (current !== undefined && value < current && key !== "fileMB")
      api.logsOverCaps({ [key]: value }).then(
        (gone) => {
          if (gone.files > 0) setConfirm({ key, value, ...gone });
          else save(capSetting[key], value);
        },
        () => setError("Couldn’t check the saved logs."),
      );
    else save(capSetting[key], value);
  };
  const state: LoggerRowState = {
    value: status?.value ?? null,
    defaultTag: status?.defaultTag ?? "",
    file: status?.caps ?? fileDefaults,
    ...(status?.launchSwitch ? { launchSwitch: status.launchSwitch } : {}),
    ...(status?.unknownSaved ? { unknownSaved: status.unknownSaved } : {}),
    ...(status ? { saved: status.saved } : {}),
    ...(status?.writeError
      ? {
          writeError: `Can’t write to the logs folder: ${status.writeError}. Nothing is recorded until it can.`,
        }
      : {}),
    ...(error ? { error } : {}),
  };
  const title =
    confirm?.key === "keepDays"
      ? `Keep logs for ${confirm.value} days?`
      : confirm
        ? `Keep ${sizeLabel(confirm.value)} of logs?`
        : "";
  return (
    <>
      <LoggerRow
        state={state}
        onChange={(tag) => save("logger", tag)}
        onOption={option}
        onShowFolder={() => void api.showLogs()}
      />
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <AlertDialogContent initialFocus={cancelRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {confirm
                ? `Logs from ${confirm.days} older ${confirm.days === 1 ? "day" : "days"}, ${bytesLabel(confirm.bytes)}, are removed now.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancelRef}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (confirm) save(capSetting[confirm.key], confirm.value);
                setConfirm(null);
              }}
            >
              Remove Older Logs
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ProviderCard({
  id,
  providers,
  api,
  onChange,
}: {
  id: ProviderId;
  providers: ProviderStatus[];
  api: ProviderSettingsAPI;
  onChange: () => Promise<void>;
}) {
  const [editing, setEditing] = React.useState(false);
  const [key, setKey] = React.useState("");
  const [busy, setBusy] = React.useState("");
  const [error, setError] = React.useState("");
  const [signOutConfirmation, setSignOutConfirmation] = React.useState<{
    profileId: string;
    name: string;
    signedIn: boolean;
    keepsCliSignIn: boolean;
    open: boolean;
  }>();
  // The CLI whose own Terminal sign-in a row may be: JAI never signs it out.
  const cliName = id === "antigravity" ? "Antigravity CLI" : "Claude Code";
  const cancelSignOutRef = React.useRef<HTMLButtonElement>(null);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const focusAccount = React.useRef<{
    profileId?: string;
    action: "sign-out" | "add";
  } | null>(null);
  const cardRef = React.useRef<HTMLElement>(null);
  const restoreFocus = React.useRef(false);
  React.useEffect(() => {
    if (!busy && focusAccount.current) {
      const { profileId, action } = focusAccount.current;
      const target =
        action === "add"
          ? null
          : Array.from(
              cardRef.current?.querySelectorAll<HTMLButtonElement>("[data-sign-out-account]") ?? [],
            ).find((button) => button.dataset.signOutAccount === profileId);
      (target ?? cardRef.current?.querySelector<HTMLButtonElement>("[data-add-account]"))?.focus();
      focusAccount.current = null;
    } else if (!busy && restoreFocus.current) {
      triggerRef.current?.focus();
      restoreFocus.current = false;
    }
  }, [busy, providers]);
  const router = id === "openrouter" || id === "orcarouter" ? id : undefined;
  const status = providers[0] ?? { id, status: "unavailable" as const };
  const accounts = providers.filter((p) => p.profileId);
  const waiting = !!busy || status.status === "checking";
  const hasKey = status.status === "connected" || status.status === "unavailable";
  const act = async (working: string, action: () => Promise<void>) => {
    setError("");
    setBusy(working);
    try {
      await action();
      setKey("");
      setEditing(false);
      await onChange();
    } catch (failure) {
      if (focusAccount.current) restoreFocus.current = true;
      focusAccount.current = null;
      setError(
        failure instanceof Error ? cleanIpcErrorMessage(failure) : "Action failed. Try again.",
      );
    } finally {
      setBusy("");
    }
  };
  const signIn = (profileId?: string) => {
    focusAccount.current = profileId ? { profileId, action: "sign-out" } : { action: "add" };
    void act("Signing in…", () => api.signInProvider(id as SubscriptionProvider, profileId));
  };
  const dismissSignOut = () =>
    setSignOutConfirmation((current) => current && { ...current, open: false });
  const confirmSignOut = () => {
    if (!signOutConfirmation?.open || waiting) return;
    const { profileId } = signOutConfirmation;
    dismissSignOut();
    focusAccount.current = { action: "add" };
    void act("Removing…", () => api.signOutProviderAccount(id as SubscriptionProvider, profileId));
  };
  return (
    <article ref={cardRef} className="provider-card" data-provider={id}>
      {/* --radius-2xl (10 px), as Plugins' cards: Providers' cards only, so the shared Card keeps 24 px elsewhere. */}
      <Card size="sm" className="rounded-2xl">
        <CardHeader>
          <CardTitle role="heading" aria-level={3}>
            {labels[id]}
          </CardTitle>
          <CardAction className="provider-actions">
            {router ? (
              <IconAction
                label={hasKey ? "Replace key" : "Add key"}
                disabled={waiting || editing}
                onClick={() => setEditing(true)}
              >
                <KeyRound aria-hidden="true" />
              </IconAction>
            ) : id === "codex" ? (
              <Button
                size="xs"
                variant="outline"
                data-add-account
                aria-label="Continue with ChatGPT"
                disabled={waiting}
                onClick={(event) => {
                  triggerRef.current = event.currentTarget;
                  signIn();
                }}
              >
                Continue with ChatGPT
              </Button>
            ) : (
              <IconAction
                data-add-account
                label={`Add ${labels[id]} account`}
                disabled={
                  waiting ||
                  // The CLI is missing; an account that cannot sign in again does not stop adding another.
                  ((id === "claude" || id === "antigravity") &&
                    status.status === "unavailable" &&
                    !status.profileId)
                }
                onClick={(event) => {
                  triggerRef.current = event.currentTarget;
                  signIn();
                }}
              >
                <Plus aria-hidden="true" />
              </IconAction>
            )}
            {router && hasKey && (
              <IconAction
                label={`Remove ${labels[id]} key`}
                disabled={waiting || editing}
                onClick={() => void act("Removing…", () => api.removeProviderKey(router))}
              >
                <Trash2 aria-hidden="true" />
              </IconAction>
            )}
          </CardAction>
        </CardHeader>
        <CardContent>
          {id === "codex" && (
            <p className="provider-detail">
              Eligible requests use your selected ChatGPT plan.{" "}
              {accounts.some((account) => account.status === "connected") && (
                <Button
                  variant="link"
                  size="xs"
                  onClick={() => void window.jai?.openLink("https://chatgpt.com/settings/usage")}
                >
                  Manage usage
                </Button>
              )}
            </p>
          )}
          {router ? (
            <p className="provider-detail" role="status">
              {status.detail || statusLabels[status.status]}
            </p>
          ) : accounts.length ? (
            <div className="provider-accounts">
              {accounts.map((account) => {
                // ChatGPT runs one account at a time: with two or more, the one in use is marked and the others can be picked.
                const chooses = id === "codex" && accounts.length > 1 && !!api.useChatGPTAccount;
                const name = account.email || account.account || account.profileId!;
                const canSignIn =
                  (account.status !== "connected" || account.needsConsent) &&
                  account.signInAvailable !== false;
                // Removing the Terminal's own CLI sign-in only hides it from JAI: it is never signed out.
                const signsOut =
                  !account.keepsCliSignIn &&
                  (account.status === "connected" || !!account.needsConsent);
                const startSignIn = (event: React.MouseEvent<HTMLButtonElement>) => {
                  triggerRef.current = event.currentTarget;
                  signIn(account.profileId);
                };
                const startSignOut = (event: React.MouseEvent<HTMLButtonElement>) => {
                  triggerRef.current = event.currentTarget;
                  setSignOutConfirmation({
                    profileId: account.profileId!,
                    name,
                    signedIn: signsOut,
                    keepsCliSignIn: !!account.keepsCliSignIn,
                    open: true,
                  });
                };
                return (
                  <div className="provider-account" key={account.profileId}>
                    <div className="min-w-0">
                      <div className="provider-account-name">{name}</div>
                      <div
                        className="flex items-center gap-1.5 text-xs text-muted-foreground"
                        role="status"
                      >
                        <span
                          aria-hidden="true"
                          className={
                            account.status === "connected"
                              ? "size-1.5 shrink-0 rounded-full bg-emerald-500"
                              : "size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                          }
                        />
                        {account.needsConsent
                          ? "Plan access required"
                          : statusLabels[account.status]}
                        {account.detail ? ` · ${account.detail}` : ""}
                        {chooses && account.inUse && (
                          <span className="font-medium text-foreground">· In use</span>
                        )}
                      </div>
                    </div>
                    <div className="provider-actions">
                      {chooses && !account.inUse && account.status === "connected" && (
                        <Button
                          size="xs"
                          variant="outline"
                          aria-label={`Use ${name}`}
                          disabled={waiting}
                          focusableWhenDisabled
                          onClick={() =>
                            void act("Switching…", () => api.useChatGPTAccount!(account.profileId!))
                          }
                        >
                          Use
                        </Button>
                      )}
                      {canSignIn && (
                        <IconAction
                          label={`${account.needsConsent ? "Authorize plan access for" : "Sign back in"} ${name}`}
                          disabled={waiting}
                          focusableWhenDisabled
                          onClick={startSignIn}
                        >
                          <LogIn aria-hidden="true" />
                        </IconAction>
                      )}
                      <IconAction
                        label={`Remove ${name}`}
                        data-sign-out-account={account.profileId}
                        disabled={waiting}
                        focusableWhenDisabled
                        onClick={startSignOut}
                      >
                        <Trash2 aria-hidden="true" />
                      </IconAction>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="provider-detail">
              {status.status === "checking" ? "Checking…" : status.detail || "No accounts added."}
            </p>
          )}
          {router && editing && (
            <KeyEditor
              label={labels[id]}
              maxLength={4096}
              value={key}
              onChange={setKey}
              waiting={waiting}
              iconOnly
              onSave={() => void act("Saving…", () => api.saveProviderKey(router, key.trim()))}
              onCancel={() => {
                setKey("");
                setError("");
                setEditing(false);
              }}
            />
          )}
          <AlertDialog
            open={signOutConfirmation?.open ?? false}
            onOpenChange={(open) => {
              if (!open) dismissSignOut();
            }}
          >
            <AlertDialogContent initialFocus={cancelSignOutRef} finalFocus={triggerRef}>
              <AlertDialogHeader>
                <AlertDialogTitle className="break-words">{`Remove ${signOutConfirmation?.name}?`}</AlertDialogTitle>
                <AlertDialogDescription className="break-words">
                  {signOutConfirmation?.keepsCliSignIn
                    ? `JAI stops using it. ${cliName} in Terminal stays signed in.`
                    : signOutConfirmation?.signedIn
                      ? "JAI signs it out and stops using it."
                      : "JAI stops using it."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel ref={cancelSignOutRef}>Cancel</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={confirmSignOut}>
                  Remove
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          {busy && (
            <p className="provider-detail" role="status">
              {busy}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-2 text-sm break-words text-destructive">
              {error}
            </p>
          )}
        </CardContent>
      </Card>
    </article>
  );
}

/** Settings > Plugins: the tool families, from what their providers declare (ToolPlugins.tsx). */
function ToolPluginSettings({ api }: { api: ProviderSettingsAPI }) {
  const [plugins, setPlugins] = React.useState<ToolPluginView[]>();
  const [editing, setEditing] = React.useState<{ family: string; id: string; value: string }>();
  const [busy, setBusy] = React.useState<string>();
  const [error, setError] = React.useState<{ family: string; text: string }>();
  const [loadError, setLoadError] = React.useState("");
  const [confirm, setConfirm] = React.useState<{
    family: string;
    name: string;
    key: string;
    label: string;
    jobs: number;
    open: boolean;
  }>();
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const reload = React.useCallback(
    () =>
      api.toolPlugins!().then(
        (next) => {
          setPlugins(next);
          setLoadError("");
          return next;
        },
        () => {
          setLoadError("Couldn’t load the tools.");
          return undefined;
        },
      ),
    [api],
  );
  React.useEffect(() => {
    void reload();
  }, [reload]);
  const act = async (family: string, action: () => Promise<void>) => {
    setError(undefined);
    setBusy(family);
    try {
      await action();
      setEditing(undefined);
      await reload();
    } catch (failure) {
      setError({
        family,
        text:
          failure instanceof Error ? cleanIpcErrorMessage(failure) : "Action failed. Try again.",
      });
    } finally {
      setBusy(undefined);
    }
  };
  const choose = async (family: string, key: string) => {
    // Read again first: a job may have started since the rows were drawn.
    const plugin = (await reload())?.find((p) => p.family === family);
    if (!plugin) return;
    if (plugin.jobs > 0)
      setConfirm({
        family,
        name: plugin.name,
        key,
        label: plugin.choices.find((c) => c.key === key)?.label ?? key,
        jobs: plugin.jobs,
        open: true,
      });
    else void act(family, () => api.chooseToolPlugin!(family, key));
  };
  return (
    <>
      {loadError ? (
        <PluginNotice id="tools-load" state="error">
          {loadError}
        </PluginNotice>
      ) : (
        !plugins && <PluginNotice id="tools-load" state="loading" />
      )}
      {plugins?.map((plugin) => {
        const mine = editing?.family === plugin.family ? editing : undefined;
        return (
          <ToolPluginRow
            key={plugin.family}
            plugin={plugin}
            state={{
              ...(mine ? { editing: mine } : {}),
              busy: busy === plugin.family,
              ...(error?.family === plugin.family ? { error: error.text } : {}),
            }}
            onChoose={(key) => void choose(plugin.family, key)}
            onEdit={(id) => {
              setError(undefined);
              setEditing({ family: plugin.family, id, value: "" });
            }}
            onRemove={(id) => void act(plugin.family, () => api.removeToolSecret!(id))}
            onChange={(value) => setEditing((old) => old && { ...old, value })}
            onSave={() =>
              mine && void act(plugin.family, () => api.saveToolSecret!(mine.id, mine.value.trim()))
            }
            onCancel={() => {
              setError(undefined);
              setEditing(undefined);
            }}
          />
        );
      })}
      <AlertDialog
        open={confirm?.open ?? false}
        onOpenChange={(open) => {
          if (!open) setConfirm((old) => old && { ...old, open: false });
        }}
      >
        <AlertDialogContent initialFocus={cancelRef}>
          {confirm && (
            <SwitchToolQuestion
              name={confirm.name}
              label={confirm.label}
              jobs={confirm.jobs}
              cancelRef={cancelRef}
              onSwitch={() => {
                setConfirm({ ...confirm, open: false });
                void act(confirm.family, () => api.chooseToolPlugin!(confirm.family, confirm.key));
              }}
            />
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function SettingsDialog({
  open,
  onClose,
  api,
  onProvidersChanged,
  onAutomaticChanged,
  finalFocus,
  container,
  preview = false,
  simulated = false,
  initialSection,
  working,
  initialPlugins,
  marketplace,
}: {
  open: boolean;
  onClose: () => void;
  api: ProviderSettingsAPI;
  onProvidersChanged?: () => void;
  onAutomaticChanged?: (settings: AppSettings) => void;
  finalFocus?: React.RefObject<HTMLElement | null>;
  container?: HTMLElement | null;
  preview?: boolean;
  simulated?: boolean;
  /** The section the dialog opens on; left out, the one it was on, and Appearance, the first, the first time. */
  initialSection?: SettingsSection;
  /** The chats and agents at work, which reopening JAI (Permissions) would stop; asked only when that is asked about. */
  working?: () => Working;
  /** Design boards only: Plugins with a search typed and rows opened, as if the person had. */
  initialPlugins?: PluginsPaneInitial;
  marketplace?: MarketplaceController;
}) {
  const [section, setSection] = React.useState<SettingsSection>(initialSection ?? "appearance");
  const capabilities = useInstalledCapabilities();
  React.useEffect(() => {
    if (!capabilities.router && section === "automatic") setSection("plugins");
  }, [capabilities.router, section]);
  React.useEffect(() => {
    if (open && initialSection) setSection(initialSection);
  }, [open, initialSection]);
  // Plugins' search and the rows the person opened live here, not in the pane: they stay while Settings is open, whichever section
  // is shown, and are dropped when it closes. Nothing is saved.
  const plugins = usePluginsPaneState(initialPlugins);
  const { reset: resetPlugins, query: pluginQuery, setQuery: setPluginQuery } = plugins;
  React.useEffect(() => {
    if (!open) resetPlugins();
  }, [open, resetPlugins]);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const navRef = React.useRef<HTMLElement>(null);
  const [statuses, setStatuses] = React.useState(initialStatuses);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState("");
  const currentLoad = React.useRef(0);
  const refresh = React.useCallback(async () => {
    const load = ++currentLoad.current;
    setLoading(true);
    setError("");
    try {
      const result = await api.providerStatus();
      if (load !== currentLoad.current) return;
      setStatuses(
        initialStatuses.flatMap(({ id }) => {
          const matches = result.filter((provider) => provider.id === id);
          return matches.length ? matches : [{ id, status: "unavailable" }];
        }),
      );
    } catch {
      if (load === currentLoad.current) {
        setError("Couldn’t check provider status. Try refreshing.");
        setStatuses((previous) =>
          previous.map((status) =>
            status.status === "checking" ? { ...status, status: "unavailable" } : status,
          ),
        );
      }
    } finally {
      if (load === currentLoad.current) setLoading(false);
    }
  }, [api]);
  React.useEffect(() => {
    if (open && !marketplace) void refresh();
  }, [open, refresh, Boolean(marketplace)]);

  return (
    <PluginsPaneProvider value={plugins}>
      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          if (next) return;
          // Escape clears Plugins' search first; a second Escape closes Settings.
          if (details.reason === "escape-key" && section === "plugins" && pluginQuery) {
            details.cancel();
            setPluginQuery("");
            return;
          }
          onClose();
        }}
        modal={!preview}
      >
        <DialogContent
          container={container}
          finalFocus={preview ? false : finalFocus}
          // Opening Settings doesn't focus the search, the first thing in the dialog to take focus: the first section stays what it was.
          initialFocus={
            preview
              ? false
              : () =>
                  section === "plugins" ? (navRef.current?.querySelector("button") ?? true) : true
          }
          className="settings-window app-settings-window settings-sized flex flex-col gap-0 overflow-hidden p-0"
          aria-describedby={undefined}
          onKeyDown={(event) => {
            // ⌘F finds in the pane that has a search; the app has no other ⌘F.
            if (
              section === "plugins" &&
              event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              event.key.toLowerCase() === "f"
            ) {
              event.preventDefault();
              searchRef.current?.focus();
              searchRef.current?.select();
            }
          }}
        >
          <DialogHeader className="settings-toolbar">
            <DialogTitle>Settings</DialogTitle>
            {section === "plugins" && !marketplace && <PluginSearchField inputRef={searchRef} />}
            {section === "providers" && !marketplace && (
              <Button
                size="icon-sm"
                variant="ghost"
                title="Refresh status"
                aria-label="Refresh provider status"
                disabled={loading}
                onClick={() => void refresh().then(() => onProvidersChanged?.())}
              >
                <RefreshCw aria-hidden="true" />
              </Button>
            )}
          </DialogHeader>
          <SidebarProvider className="settings-layout">
            <nav ref={navRef} className="settings-nav" aria-label="Settings sections">
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "appearance" ? "page" : undefined}
                    isActive={section === "appearance"}
                    onClick={() => setSection("appearance")}
                  >
                    <Monitor aria-hidden="true" />
                    <span>Appearance</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "accounts" ? "page" : undefined}
                    isActive={section === "accounts"}
                    onClick={() => setSection("accounts")}
                  >
                    <CircleUserRound aria-hidden="true" />
                    <span>Accounts</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "providers" ? "page" : undefined}
                    isActive={section === "providers"}
                    onClick={() => setSection("providers")}
                  >
                    <Plug2 aria-hidden="true" />
                    <span>Providers</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                {capabilities.router && (
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      aria-current={section === "automatic" ? "page" : undefined}
                      isActive={section === "automatic"}
                      onClick={() => setSection("automatic")}
                    >
                      <Shuffle aria-hidden="true" />
                      <span>Automatic</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )}
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "plugins" ? "page" : undefined}
                    isActive={section === "plugins"}
                    onClick={() => setSection("plugins")}
                  >
                    <Puzzle aria-hidden="true" />
                    <span>Plugins</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "prompt" ? "page" : undefined}
                    isActive={section === "prompt"}
                    onClick={() => setSection("prompt")}
                  >
                    <ScrollText aria-hidden="true" />
                    <span>Prompt</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-current={section === "permissions" ? "page" : undefined}
                    isActive={section === "permissions"}
                    onClick={() => setSection("permissions")}
                  >
                    <ShieldCheck aria-hidden="true" />
                    <span>Permissions</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </nav>
            <section
              className="settings-surface"
              aria-label={
                section === "providers"
                  ? "Providers"
                  : section === "accounts"
                    ? "Accounts"
                    : section === "automatic"
                      ? "Automatic"
                      : section === "plugins"
                        ? "Plugins"
                        : section === "prompt"
                          ? "Prompt"
                          : section === "permissions"
                            ? "Permissions"
                            : "Appearance"
              }
            >
              <div className="settings-pane">
                {marketplace && (section === "providers" || section === "plugins") ? (
                  open ? (
                    // One panel serves both sections, so the tab that Browse picks is kept across the change. Do not key it.
                    <MarketplacePanel
                      market={marketplace}
                      providersOnly={section === "providers"}
                      onBrowse={() => setSection("plugins")}
                    />
                  ) : null
                ) : section === "providers" ? (
                  <TooltipProvider delay={300}>
                    {error && (
                      <p role="alert" className="py-1 text-sm text-destructive">
                        {error}
                      </p>
                    )}
                    {(Object.keys(labels) as ProviderId[]).map((id) => (
                      <ProviderCard
                        key={id}
                        id={id}
                        providers={statuses.filter((provider) => provider.id === id)}
                        api={api}
                        onChange={async () => {
                          onProvidersChanged?.();
                          await refresh();
                        }}
                      />
                    ))}
                  </TooltipProvider>
                ) : section === "accounts" ? (
                  // Mounted only while Settings is open: Gmail's status is read each time it opens.
                  open ? (
                    <AccountsSettings api={accountsAccess(api)} />
                  ) : null
                ) : section === "automatic" ? (
                  <AutomaticSettings api={api} onChange={onAutomaticChanged} />
                ) : section === "plugins" ? (
                  // Mounted only while Settings is open, so the instructions and AGENTS.md are read again each time it opens.
                  open ? (
                    <PluginsSettings api={api} />
                  ) : null
                ) : section === "prompt" ? (
                  // Mounted only while Settings is open: the values are read then, and what was typed is saved as it closes.
                  open ? (
                    <PromptSection api={api} />
                  ) : null
                ) : section === "permissions" ? (
                  // Mounted only while Settings is open: its statuses are read when it opens and when the window comes back to the front.
                  open ? (
                    <PermissionsSettings
                      api={api.permissions}
                      working={working}
                      schedules={scheduleAccess(api)}
                    />
                  ) : null
                ) : (
                  <AppearanceSettings preview={simulated} api={api} />
                )}
              </div>
            </section>
          </SidebarProvider>
        </DialogContent>
      </Dialog>
    </PluginsPaneProvider>
  );
}
