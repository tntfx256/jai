/**
 * What Settings > Permissions can know and do about the six things macOS guards that an agent's command may need (docs/design/
 * settings-permissions.md). Electron is never imported: everything that touches the system comes in through `PermissionsDeps`, so the
 * rules run under plain node in tests (permissions.test.mjs) and main.ts gives the real calls.
 *
 * The window names a row (`PermissionRow`) and never an address, a path or a command: the pane each row opens is a fixed map here.
 * Every answer is a plain code, never text from the system, and one row failing never fails the others.
 *
 * - status: Microphone from `getMediaAccessStatus` (its five values); Screen Recording on only when macOS says granted; Device Control
 *   and Data Access (Accessibility until macOS 26) from `isTrustedAccessibilityClient(false)` and never `true`, which raises an alert at
 *   each call; Automation is granted per app and has no call, so it is the fixed `per-app`; so is Local Network, which has no call either
 *   (macOS asks the first time a command reaches a device, and the choice is made in System Settings). Full Disk Access has no call either: it is
 *   told by opening and closing ONE protected folder and reading only the error code (never an entry, never a file), and not from the
 *   TCC database, which apps cannot read on macOS 27 whatever is granted.
 * - request: Microphone not asked yet is the real macOS prompt; Device Control and Data Access is the macOS alert (`true`, here only);
 *   everything else opens System Settings at its pane.
 * - revoke: Microphone is `/usr/bin/tccutil reset Microphone <bundle id>` (the current user's choice, so macOS asks again), run by
 *   argument list and never through a shell, with a time limit. The bundle id is read when it is needed from the running app's
 *   Info.plist and checked to be a bundle id (it goes into an argument list: a dash first would be an option), and a run from source is
 *   refused, since the id there is Electron's, not JAI's. The other rows open their pane: no app API revokes anything.
 * - reopen: `app.relaunch()` then `app.quit()`, so the app's before-quit still runs. Each relaunch call opens one more app when this one
 *   quits, so it is made once.
 */
import { dirname, join, resolve } from "node:path";
import type { ExecFileLike } from "./browser-downloads.ts";

export const PERMISSION_ROWS = [
  "fullDisk",
  "microphone",
  "screen",
  "accessibility",
  "automation",
  "localNetwork",
  "reminders",
] as const;
export type PermissionRow = (typeof PERMISSION_ROWS)[number];
export const isPermissionRow = (value: unknown): value is PermissionRow =>
  typeof value === "string" && (PERMISSION_ROWS as readonly string[]).includes(value);

/**
 * What a row's status is, as a code. `on` and `off` for the rows macOS answers yes or no (Screen Recording, Device Control and Data
 * Access) and for Full Disk Access when its probe could tell; Microphone also `not-determined`, `denied` and `restricted`; `per-app` for
 * Automation; `unknown` when the row could not be read.
 */
export type StatusCode =
  | "on"
  | "off"
  | "not-determined"
  | "denied"
  | "restricted"
  | "per-app"
  | "unknown";
export type PermissionStatus = Record<PermissionRow, StatusCode>;

/** `answered`: the macOS prompt was shown and answered; `granted`: it already was; `alert`: the macOS alert is up; `opened`: the pane. */
export type RequestCode = "answered" | "granted" | "alert" | "opened" | "failed";
/** `reset`: Microphone was put back to not asked; `opened`: System Settings; `refused`: not from a run from source; `failed`. */
export type RevokeCode = "reset" | "opened" | "refused" | "failed";
export type OpenCode = "opened" | "failed";
export type ReopenCode = "ok" | "failed";

/** The pane of System Settings each row's setting is on. The addresses are not documented by Apple: a row that cannot open one says so. */
const PANE = "x-apple.systempreferences:com.apple.preference.security?";
export const PANES: Readonly<Record<PermissionRow, string>> = Object.freeze({
  fullDisk: `${PANE}Privacy_AllFiles`,
  microphone: `${PANE}Privacy_Microphone`,
  screen: `${PANE}Privacy_ScreenCapture`,
  accessibility: `${PANE}Privacy_Accessibility`,
  automation: `${PANE}Privacy_Automation`,
  localNetwork: `${PANE}Privacy_LocalNetwork`,
  reminders: `${PANE}Privacy_Reminders`,
});

/**
 * The folders Full Disk Access guards that one try is made on, in this order, under the home folder. A folder the person never used
 * does not exist: the next is tried. One protected folder is the whole probe.
 */
export const PROBE_FOLDERS = ["Library/Mail", "Library/Messages", "Library/Safari"] as const;
/** Where macOS keeps `tccutil`: a path, so nothing on the PATH stands in for it. */
export const TCCUTIL = "/usr/bin/tccutil";
/** Where macOS keeps `plutil`, which reads the bundle id from Info.plist whether the file is XML or binary. */
export const PLUTIL = "/usr/bin/plutil";
/** How long one try on a protected folder may take, and how long `tccutil` and `plutil` may run (they are ended then). */
export const PROBE_TIMEOUT_MS = 1_500;
export const TOOL_TIMEOUT_MS = 5_000;

/** The part of Electron's `systemPreferences` that is used. */
export type SystemPreferencesLike = {
  getMediaAccessStatus(type: "microphone" | "screen"): string;
  askForMediaAccess(type: "microphone"): Promise<boolean>;
  isTrustedAccessibilityClient(prompt: boolean): boolean;
};

export type PermissionsDeps = {
  systemPreferences: SystemPreferencesLike;
  /** `shell.openExternal`. */
  openExternal(url: string): Promise<void>;
  /** `child_process.execFile`: `tccutil` goes through it, by argument list. */
  execFile: ExecFileLike;
  /** `fs.promises.opendir`: the only file system call, on one protected folder, closed at once. */
  fs: { opendir(path: string): Promise<{ close(): unknown }> };
  /** The person's home folder. */
  home: string;
  /** The running app's bundle id, read now from its Info.plist (`createBundleIdReader`); anything it returns is checked here. */
  bundleId(): Promise<unknown>;
  /** Apple Reminders (reminders.ts): what macOS says of them, and its prompt. */
  reminders?: { access(): Promise<string | null>; prompt(): Promise<void> };
  /** True for a run from source (`process.defaultApp`): the bundle id there is Electron's. */
  fromSource: boolean;
  /** `app.relaunch()` and `app.quit()`. */
  relaunch(): void;
  quit(): void;
  /** Time limits in milliseconds; tests make them short. */
  probeTimeoutMs?: number;
  toolTimeoutMs?: number;
};

/** A bundle id: dot-separated parts of letters, digits and hyphens, none beginning with a hyphen, so it is never an option. */
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*)+$/;
export const isBundleId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 255 && BUNDLE_ID.test(value);

/**
 * The running app's bundle id, read from the Info.plist beside its executable
 * (`<name>.app/Contents/MacOS/<exe>` -> `<name>.app/Contents/Info.plist`) with `plutil`, by argument list.
 */
export function createBundleIdReader(options: {
  execFile: ExecFileLike;
  execPath: string;
  timeoutMs?: number;
}): () => Promise<string> {
  const plist = resolve(dirname(options.execPath), "..", "Info.plist");
  return () =>
    new Promise<string>((done, fail) => {
      options.execFile(
        PLUTIL,
        ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist],
        { timeout: options.timeoutMs ?? TOOL_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true },
        (error, stdout) => (error ? fail(error) : done(String(stdout).trim())),
      );
    });
}

type Opened = "opened" | "refused" | "missing" | "error";
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

export function createPermissions(deps: PermissionsDeps) {
  const { systemPreferences } = deps;
  const probeMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const toolMs = deps.toolTimeoutMs ?? TOOL_TIMEOUT_MS;

  /**
   * One try on one folder: it opens and, the moment it has, closes (a folder that opens after the time ran out is closed as well).
   * Only the error's code is looked at: EPERM and EACCES are a refusal, ENOENT is no such folder, anything else could not be told.
   */
  const tryOpen = (path: string): Promise<Opened> =>
    new Promise<Opened>((done) => {
      let finished = false;
      const finish = (result: Opened) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        done(result);
      };
      const timer = setTimeout(() => finish("error"), probeMs);
      Promise.resolve()
        .then(() => deps.fs.opendir(path))
        .then(
          (folder) => {
            finish("opened");
            void Promise.resolve()
              .then(() => folder.close())
              .catch(() => {});
          },
          (error) => {
            const code = codeOf(error);
            finish(
              code === "EPERM" || code === "EACCES"
                ? "refused"
                : code === "ENOENT"
                  ? "missing"
                  : "error",
            );
          },
        );
    });

  async function fullDisk(): Promise<StatusCode> {
    for (const folder of PROBE_FOLDERS) {
      const result = await tryOpen(join(deps.home, folder));
      if (result === "opened") return "on";
      if (result === "refused") return "off";
      if (result === "error") return "unknown";
    }
    return "unknown";
  }

  const microphone = (): StatusCode => {
    switch (systemPreferences.getMediaAccessStatus("microphone")) {
      case "granted":
        return "on";
      case "denied":
        return "denied";
      case "not-determined":
        return "not-determined";
      case "restricted":
        return "restricted";
      default:
        return "unknown";
    }
  };
  const screen = (): StatusCode =>
    systemPreferences.getMediaAccessStatus("screen") === "granted" ? "on" : "off";
  const accessibility = (): StatusCode =>
    systemPreferences.isTrustedAccessibilityClient(false) ? "on" : "off";

  /** A row's answer, or `unknown` when reading it threw: one row never takes the others down. */
  const read = async (work: () => StatusCode | Promise<StatusCode>): Promise<StatusCode> => {
    try {
      return await work();
    } catch {
      return "unknown";
    }
  };

  const reminders = async (): Promise<StatusCode> => {
    switch (await deps.reminders?.access()) {
      case "fullAccess":
        return "on";
      case "denied":
        return "denied";
      case "notDetermined":
        return "not-determined";
      case "restricted":
        return "restricted";
      default:
        return "unknown";
    }
  };

  async function status(): Promise<PermissionStatus> {
    const [full, mic, display, control, lists] = await Promise.all([
      read(fullDisk),
      read(microphone),
      read(screen),
      read(accessibility),
      read(reminders),
    ]);
    return {
      fullDisk: full,
      microphone: mic,
      screen: display,
      accessibility: control,
      automation: "per-app",
      localNetwork: "per-app",
      reminders: lists,
    };
  }

  async function open(row: PermissionRow): Promise<OpenCode> {
    if (!isPermissionRow(row)) return "failed";
    try {
      await deps.openExternal(PANES[row]);
      return "opened";
    } catch {
      return "failed";
    }
  }

  async function request(row: PermissionRow): Promise<RequestCode> {
    if (!isPermissionRow(row)) return "failed";
    try {
      if (row === "microphone") {
        if (systemPreferences.getMediaAccessStatus("microphone") === "not-determined") {
          await systemPreferences.askForMediaAccess("microphone");
          return "answered";
        }
      } else if (row === "reminders") {
        if ((await deps.reminders?.access()) === "notDetermined") {
          await deps.reminders!.prompt();
          return "answered";
        }
      } else if (row === "accessibility") {
        return systemPreferences.isTrustedAccessibilityClient(true) ? "granted" : "alert";
      }
    } catch {
      return "failed";
    }
    return open(row);
  }

  const reset = (id: string): Promise<boolean> =>
    new Promise<boolean>((done) => {
      try {
        deps.execFile(
          TCCUTIL,
          ["reset", "Microphone", id],
          { timeout: toolMs, killSignal: "SIGKILL", windowsHide: true },
          (error) => done(!error),
        );
      } catch {
        done(false);
      }
    });

  async function revoke(row: PermissionRow): Promise<RevokeCode> {
    if (!isPermissionRow(row)) return "failed";
    if (row !== "microphone") return open(row);
    if (deps.fromSource) return "refused";
    let id: unknown;
    try {
      id = await deps.bundleId();
    } catch {
      return "failed";
    }
    if (!isBundleId(id)) return "failed";
    return (await reset(id)) ? "reset" : "failed";
  }

  let relaunches = false;
  function reopen(): ReopenCode {
    try {
      if (!relaunches) deps.relaunch();
      relaunches = true;
      deps.quit();
      return "ok";
    } catch {
      return "failed";
    }
  }

  return { status, request, revoke, open, reopen };
}
export type Permissions = ReturnType<typeof createPermissions>;
