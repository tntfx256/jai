import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Waking the Mac for a schedule (docs/schedules-plan.md, docs/design/schedules.md). Only root may schedule a wake; the future integration uses a launchd
 * daemon (apps/desktop/wake-helper/daemon.swift) that an admin approves once in System Settings > Login Items. JAI talks to it through
 * its client program, `jai-wake`, in JAI.app/Contents/MacOS: the client registers the daemon with SMAppService, reads its state, opens
 * System Settings, and asks the daemon to replace JAI's wakes. A run from source has no app bundle, so every call says so.
 */

/** The daemon's state as SMAppService reports it, or `unavailable` when JAI isn't the installed app. */
export type WakeState =
  | "unavailable"
  | "not-registered"
  | "requires-approval"
  | "enabled"
  | "not-found";

export type WakeStatus = { state: WakeState; reason?: string };

export type WakeSetResult =
  | { ok: true; scheduled: number }
  | { ok: false; reason: string; state?: WakeState };

/** Runs the client: resolves with its output and exit code; rejects only when it couldn't run or was killed. */
export type WakeRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; code: number }>;

export type MacWake = {
  status(): Promise<WakeStatus>;
  /** Registers the daemon. The first time, macOS keeps it waiting for an admin: `requires-approval`. */
  register(): Promise<WakeStatus>;
  /** Removes the daemon from Login Items. Clear the wakes first (`setWakes([])`): macOS keeps them after the daemon goes. */
  unregister(): Promise<WakeStatus>;
  /** Opens System Settings at Login Items, where the daemon is allowed. */
  openSettings(): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Replaces every wake JAI scheduled with these times (see `plannedWakes`). An empty list cancels them all. */
  setWakes(dates: readonly Date[]): Promise<WakeSetResult>;
};

export const UNAVAILABLE_REASON =
  "Automatic wake is coming soon. Schedules run while the Mac is awake.";
/** At most this many wakes are scheduled at once, each within this many days (as the daemon enforces). */
export const WAKE_LIMIT = 64;
export const WAKE_HORIZON_DAYS = 366;
const CLIENT_TIMEOUT_MS = 15_000;

/**
 * The client's path inside the running app, or null when JAI runs from source (`electron .`) or the client is missing. `execPath` is the
 * app's executable, JAI.app/Contents/MacOS/<name>; the client sits beside it.
 */
export function wakeClientPath({
  execPath = process.execPath,
  packaged,
  platform = process.platform,
  exists = existsSync,
}: {
  execPath?: string;
  packaged: boolean;
  platform?: string;
  exists?: (file: string) => boolean;
}): string | null {
  if (platform !== "darwin" || !packaged) return null;
  const dir = path.dirname(execPath);
  if (!dir.endsWith(`.app${path.sep}Contents${path.sep}MacOS`)) return null;
  const client = path.join(dir, "jai-wake");
  return exists(client) ? client : null;
}

/** The wakes to ask for: in the future and within the horizon, once each to the second, soonest first, at most `WAKE_LIMIT`. */
export function plannedWakes(dates: readonly Date[], now = new Date()): Date[] {
  const horizon = now.getTime() + WAKE_HORIZON_DAYS * 86_400_000;
  const seconds = new Set<number>();
  for (const date of dates) {
    const time = date.getTime();
    if (!Number.isFinite(time) || time <= now.getTime() || time > horizon) continue;
    seconds.add(Math.floor(time / 1000));
  }
  return [...seconds]
    .sort((a, b) => a - b)
    .slice(0, WAKE_LIMIT)
    .map((second) => new Date(second * 1000));
}

const defaultRun: WakeRunner = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout) => {
      if (!error) return resolve({ stdout, code: 0 });
      const failure = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
      // A non-zero exit still printed its JSON answer; only a program that couldn't run or was killed rejects.
      if (typeof failure.code === "number" && !failure.killed)
        return resolve({ stdout, code: failure.code });
      reject(error);
    });
  });

const STATES = new Set<WakeState>(["not-registered", "requires-approval", "enabled", "not-found"]);

type Answer = {
  status?: string;
  error?: string;
  scheduled?: number;
  ok?: boolean;
};

/** The client's error turned into a sentence for the app to show. */
function runFailure(error: unknown): string {
  const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  if (failure?.code === "ENOENT" || failure?.code === "EACCES")
    return "JAI's wake helper is missing from the app. Reinstall JAI.";
  if (failure?.killed || failure?.signal) return "The wake helper didn't answer in time.";
  return "The wake helper couldn't be started.";
}

export function createMacWake({
  clientPath,
  run = defaultRun,
  now = () => new Date(),
}: {
  clientPath: string | null;
  run?: WakeRunner;
  now?: () => Date;
}): MacWake {
  /** Runs one client command and parses its single JSON line. */
  async function ask(args: string[]): Promise<{ answer: Answer; failed: boolean }> {
    if (!clientPath) return { answer: { error: UNAVAILABLE_REASON }, failed: true };
    let result: { stdout: string; code: number };
    try {
      result = await run(clientPath, args, CLIENT_TIMEOUT_MS);
    } catch (error) {
      return { answer: { error: runFailure(error) }, failed: true };
    }
    const line = result.stdout.trim().split("\n").at(-1) ?? "";
    let answer: Answer;
    try {
      answer = JSON.parse(line) as Answer;
      if (!answer || typeof answer !== "object") throw new Error("not an object");
    } catch {
      return { answer: { error: "The wake helper gave an answer JAI can't read." }, failed: true };
    }
    return { answer, failed: result.code !== 0 || typeof answer.error === "string" };
  }

  const stateOf = (status: unknown): WakeState | undefined =>
    typeof status === "string" && STATES.has(status as WakeState)
      ? (status as WakeState)
      : undefined;

  async function statusCall(args: string[]): Promise<WakeStatus> {
    if (!clientPath) return { state: "unavailable", reason: UNAVAILABLE_REASON };
    const { answer, failed } = await ask(args);
    const state = stateOf(answer.status);
    if (failed)
      return { state: state ?? "not-found", reason: answer.error ?? "The wake helper failed." };
    if (!state)
      return { state: "not-found", reason: "The wake helper gave an answer JAI can't read." };
    return { state };
  }

  return {
    status: () => statusCall(["status"]),
    register: () => statusCall(["register"]),
    unregister: () => statusCall(["unregister"]),
    async openSettings() {
      if (!clientPath) return { ok: false, reason: UNAVAILABLE_REASON };
      const { answer, failed } = await ask(["settings"]);
      return failed
        ? { ok: false, reason: answer.error ?? "System Settings didn't open." }
        : { ok: true };
    },
    async setWakes(dates) {
      if (!clientPath) return { ok: false, state: "unavailable", reason: UNAVAILABLE_REASON };
      const times = plannedWakes(dates, now()).map((date) =>
        date.toISOString().replace(/\.\d{3}Z$/, "Z"),
      );
      const { answer, failed } = await ask(["set", ...times]);
      if (failed)
        return {
          ok: false,
          reason: answer.error ?? "The wake helper failed.",
          ...(stateOf(answer.status) ? { state: stateOf(answer.status) } : {}),
        };
      const scheduled = Number(answer.scheduled);
      return Number.isInteger(scheduled) && scheduled >= 0
        ? { ok: true, scheduled }
        : { ok: false, reason: "The wake helper gave an answer JAI can't read." };
    },
  };
}
