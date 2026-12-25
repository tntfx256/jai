import { singleModel, useInstalledCapabilities } from "./InstalledCapabilities";
import * as React from "react";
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
import { Dialog, DialogContent } from "@jai/ui/components/ui/dialog";
import { availableEfforts } from "@jai/plugin-api/effort";
import { modelKey, PICK_AGAIN, pickerModelRoutes } from "@jai/plugin-api/models";
import {
  cronToRepeat,
  describeCron,
  localZone,
  nextTimes,
  parseCron,
  repeatToCron,
  wallInstant,
  wallParts,
  zoneList,
  type Repeat,
} from "@jai/engine/schedule-cron";
import type { ScheduleCard as EngineCard, Route } from "@jai/plugin-api/contracts";
import { effortLabel } from "./EffortSelect";
import { modelLabel, providerLabel, type ModelOption } from "./ModelSelect";
import {
  ScheduleCard,
  ScheduleEditor,
  ScheduleList,
  ScheduleNotice,
  SchedulePage,
  type EditorState,
  type RunData,
  type ScheduleData,
  type ScheduleMenuActions,
} from "./Schedules";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import { emailSources, type EmailTrigger } from "@jai/engine/schedule-email";

/**
 * Schedules in the window (docs/design/schedules.md): the list, a schedule and its runs, the editor, and the card an agent's change
 * leaves in its message. The engine keeps them (packages/engine/src/schedules.ts); main gives the clock, the wakes and Gmail.
 */

/** A time or once trigger's timeZone: an IANA name, or none for the Mac's (the editor sends "" for This Mac). */
type Trigger =
  | { kind: "time"; cron: string; timeZone?: string }
  | { kind: "once"; at: string; timeZone?: string }
  | EmailTrigger;
type EngineRun = {
  id: string;
  scheduleId: string;
  chatId: string | null;
  state: RunData["state"];
  cause: "time" | "now" | "again" | "email";
  dueAt: string;
  startedAt: string | null;
  endedAt: string | null;
  reason: string | null;
  email: { from: string; subject: string; date?: string } | null;
};
export type EngineSchedule = {
  id: string;
  name: string;
  task: string;
  trigger: Trigger;
  words: string;
  route: string;
  effort: string | null;
  folder: string | null;
  wake: boolean;
  enabled: boolean;
  madeBy: { chatId: string; title: string } | null;
  changedBy: { chatId: string; title: string } | null;
  next: string | null;
  last: EngineRun | null;
};
type WakeStatus = { state: string; reason?: string };
type GmailStatus = { provider?: "microsoft" } & (
  | { state: "no-client"; reason: string }
  | { state: "disconnected" }
  | { state: "connected"; email: string }
  | { state: "reconnect"; email: string; reason: string }
  | { state: "no-mail"; email: string }
);
/** A mailbox as an email schedule sees it (Settings > Accounts has the rest). One with no provider is Google's. */
export type EmailAccount = {
  address: string;
  provider?: "google" | "microsoft";
  signedOut: boolean;
  noMail: boolean;
};
/** A mailbox as the editor's menu holds it: a Google address as it is, an Outlook one marked, since one address can be both. */
const mailboxValue = (provider: string | undefined, address: string) =>
  provider === "microsoft" && address ? `microsoft:${address}` : address;
const mailboxOf = (value: string) =>
  value.startsWith("microsoft:")
    ? { account: value.slice("microsoft:".length), provider: "microsoft" as const }
    : { account: value };
type AccountsRead = {
  accounts: EmailAccount[];
  noClient?: string;
  /** The default account, as the editor's menu holds a mailbox: what a new email schedule reads. */
  preferred?: string;
  /** The first Gmail sign-in: what a saved email schedule with no account reads. */
  legacy?: string;
};
type Overview = {
  schedules: EngineSchedule[];
  attention: "working" | "failed" | null;
  notices: { wake?: WakeStatus; gmail?: GmailStatus };
};
export type SchedulesAPI = {
  schedules: {
    list(): Promise<Overview>;
    get(id: string): Promise<{ schedule: EngineSchedule; runs: EngineRun[] }>;
    ofChat(chatId: string): Promise<{ schedule: EngineSchedule; run: EngineRun } | null>;
    /** The schedule's own chat, made the first time (docs/design/schedule-chat.md). */
    chat(id: string): Promise<string>;
    create(input: unknown): Promise<EngineSchedule>;
    update(id: string, patch: unknown): Promise<EngineSchedule>;
    enable(id: string, enabled: boolean): Promise<EngineSchedule>;
    remove(id: string): Promise<void>;
    /** Run Now; Run Again names the run it repeats. */
    runNow(id: string, again?: string): Promise<EngineRun>;
    /** Run Now on an email schedule: with its latest matching email, or what was looked at when there is none. */
    runNowMail(id: string): Promise<RunNowMail>;
    stopRun(runId: string): Promise<boolean>;
    /** One run and its chat; a run that works is refused. */
    removeRun(runId: string): Promise<void>;
    seen(): Promise<void>;
    allowWake(): Promise<WakeStatus>;
    wakeStatus(): Promise<WakeStatus>;
    onChange(callback: (event: { type: string; scheduleId?: string | null }) => void): () => void;
  };
};
const api = () => (window as unknown as { jai: SchedulesAPI }).jai.schedules;
/** A window without Schedules (an older preload, a test's fake): the entry and its dot stay quiet. */
const hasApi = () =>
  typeof (window as unknown as { jai?: Partial<SchedulesAPI> }).jai?.schedules?.list === "function";

/** What Run Now on an email schedule found (docs/design/run-now-email.md). */
export type RunNowMail =
  | { run: EngineRun }
  | {
      none: true;
      /** The mailboxes that were read. */
      looked: ("Gmail" | "Outlook")[];
      /** The ones that could not be, and whether signing in again would fix it. */
      unreadable: { brand: "Gmail" | "Outlook"; connect: boolean }[];
    };

/** The line under the title when Run Now found no email to run with, and what its button does. */
export function runNowNotice(
  found: Extract<RunNowMail, { none: true }>,
  name: string,
): { tone: "orange" | "red"; text: string; action: "settings" | "retry" | null } {
  const names = (list: string[]) => [...new Set(list)].join(" and ");
  const { looked, unreadable } = found;
  if (!unreadable.length)
    return {
      tone: "orange",
      text: `No email matches ${name} in the last 30 days, so Run Now had nothing to run with.`,
      action: null,
    };
  const connect = unreadable.every((u) => u.connect);
  const who = names(unreadable.map((u) => u.brand));
  if (looked.length && connect)
    return {
      tone: "orange",
      text: `No email matches in ${names(looked)}. ${who} needs you to connect again, so it wasn’t read.`,
      action: "settings",
    };
  return connect
    ? {
        tone: "red",
        text: `${who} needs you to connect again, so Run Now didn’t start.`,
        action: "settings",
      }
    : {
        tone: "red",
        text: `${who} couldn’t be read, so Run Now didn’t start. Check the connection and try again.`,
        action: "retry",
      };
}

export type SchedulesView = { kind: "list" } | { kind: "schedule"; id: string };

/** A schedule's own chat id, made the first time it is asked for. */
export const scheduleChatOf = (id: string): Promise<string> => api().chat(id);
/** The schedule and run a run's chat belongs to; null for any other chat, a schedule's own chat included. */
export const runOfChat = (chatId: string) => api().ofChat(chatId);
/** A schedule as its page reads it. */
export const scheduleOf = (id: string) => api().get(id);
/** Run Again on a run of a schedule, and deleting one (docs/design/schedule-detail.md). */
export const runAgain = (scheduleId: string, runId: string) => api().runNow(scheduleId, runId);
export const deleteScheduleRun = (runId: string) => api().removeRun(runId);
export const hasScheduleChat = () =>
  typeof (window as unknown as { jai?: Partial<SchedulesAPI> }).jai?.schedules?.chat === "function";

/** A card's Open schedule: the app opens it (JaiApp listens), wherever in a transcript the card is. */
export const OPEN_SCHEDULE_EVENT = "jai:open-schedule";
export const openScheduleFromCard = (id: string) =>
  window.dispatchEvent(new CustomEvent(OPEN_SCHEDULE_EVENT, { detail: id }));

// ---- Words and times, as the boards show them.

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (at: Date) => `${pad(at.getHours())}:${pad(at.getMinutes())}`;
const dayStart = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
/** "Today 09:00", "Tomorrow 09:00", "Yesterday 18:00", "Mon 15 Dec 09:00", "8 Dec 2025 09:00". */
export function whenText(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const days = Math.round((dayStart(at) - dayStart(now)) / 864e5);
  if (days === 0) return `Today ${clock(at)}`;
  if (days === 1) return `Tomorrow ${clock(at)}`;
  if (days === -1) return `Yesterday ${clock(at)}`;
  const date = at.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(at.getFullYear() !== now.getFullYear() ? { year: "numeric" } : { weekday: "short" }),
  });
  return `${date.replace(",", "")} ${clock(at)}`;
}

export function modelText(route: string, routes: readonly ModelOption[]): string {
  if (!route || route === "automatic") return "Automatic";
  if (route === PICK_AGAIN) return "Choose a model again";
  const found = routes.find((r) => modelKey(r) === route);
  return found ? modelLabel(found) : route.split(":").slice(1).join(":") || route;
}

/**
 * The schedule editor's models: the composer's list, the models the user chose for each connected provider (model-catalog.ts
 * PICKED_MODELS), never a provider's whole catalog. A schedule saved with another model keeps it, named, so opening the editor does
 * not change it.
 */
export function scheduleModelOptions(
  routes: readonly ModelOption[],
  current: string,
  automaticAvailable = true,
): { value: string; label: string }[] {
  const seen = new Map<string, ModelOption>();
  for (const route of pickerModelRoutes(routes as Route[])) seen.set(modelKey(route), route);
  const options = [
    ...(automaticAvailable
      ? [{ value: "automatic", label: "Automatic" }]
      : current === "automatic"
        ? [
            {
              value: "automatic",
              label: singleModel(routes)
                ? `Use ${modelLabel(singleModel(routes)!)} (only connected model)`
                : "Choose a model",
            },
          ]
        : []),
    ...[...seen.entries()].map(([key, route]) => ({
      value: key,
      label: `${providerLabel(route.provider)} · ${modelLabel(route)}`,
    })),
  ];
  if (current === PICK_AGAIN) options.push({ value: current, label: "Choose a model again" });
  if (current && !options.some((option) => option.value === current))
    options.push({
      value: current,
      label: `${providerLabel(current.split(":")[0])} · ${modelText(current, routes)} (not offered)`,
    });
  return options;
}

const folderText = (folder: string | null) =>
  folder ? folder.replace(/^\/Users\/[^/]+/, "~") : "No folder";

export function runData(run: EngineRun, schedule: Pick<EngineSchedule, "words">): RunData {
  const late = /^Ran (.+?) late: (.*)$/.exec(run.reason ?? "");
  const cause =
    run.cause === "time"
      ? schedule.words
      : run.cause === "now" || run.cause === "again"
        ? `${run.cause === "now" ? "Run Now" : "Run Again"}${
            run.email ? ` · ${run.email.from}: “${run.email.subject}”` : ""
          }`
        : run.email
          ? `${run.email.from} · ${run.email.subject}`
          : "Email";
  const seconds =
    run.startedAt && run.endedAt
      ? Math.max(0, Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000))
      : undefined;
  return {
    id: run.id,
    chatId: run.chatId,
    when: whenText(run.startedAt ?? run.dueAt),
    cause,
    state: run.state,
    ...(seconds !== undefined ? { seconds } : {}),
    ...(late
      ? { late: `${late[1]} late`, reason: late[2] }
      : run.reason
        ? { reason: run.reason }
        : {}),
  };
}

/** One line for each source of an email schedule, with its mailbox when the schedule reads more than one. */
function sourceLines(
  sources: ReturnType<typeof emailSources>,
): { words: string; account?: string }[] {
  const mailbox = (source: (typeof sources)[number]) =>
    mailboxValue(source.provider, source.account ?? "").toLowerCase();
  const several = new Set(sources.map(mailbox)).size > 1;
  return sources.map((source) => {
    const from = source.from?.trim(),
      subject = source.subject?.trim();
    const words =
      from && subject
        ? `${from} about “${subject}”`
        : from || (subject ? `Anyone about “${subject}”` : "Anyone");
    return { words, ...(several && source.account ? { account: source.account } : {}) };
  });
}

export function scheduleData(
  s: EngineSchedule,
  { routes, accounts }: { routes: readonly ModelOption[]; accounts?: EmailAccount[] },
): ScheduleData {
  const by = s.changedBy ?? s.madeBy;
  const sources = s.trigger.kind === "email" ? emailSources(s.trigger) : [];
  const trigger: ScheduleData["trigger"] =
    s.trigger.kind === "email"
      ? {
          kind: "email",
          account: sources[0].account ?? "",
          from: sources[0].from,
          subject: sources[0].subject,
          words: s.words,
          ...(sources.length > 1 ? { sources: sourceLines(sources) } : {}),
        }
      : {
          kind: "time",
          words: s.words,
          cron: s.trigger.kind === "time" ? s.trigger.cron : "",
        };
  // The accounts an email schedule reads, one for each source: the first that is gone, signed out, or signed in without Mail starts
  // nothing, and is what the row says.
  const emailProblem = accounts
    ? sources
        .map((source) => {
          const mailbox = mailboxValue(source.provider, source.account ?? "").toLowerCase();
          const found = accounts.find(
            (a) => mailboxValue(a.provider, a.address).toLowerCase() === mailbox,
          );
          const brand = source.provider === "microsoft" ? "Outlook" : "Gmail";
          return !found
            ? `${brand} isn’t connected`
            : found.signedOut
              ? `${brand} needs you to connect again`
              : found.noMail
                ? `${brand} access was left out. Sign in again`
                : undefined;
        })
        .find(Boolean)
    : undefined;
  return {
    id: s.id,
    name: s.name,
    trigger,
    enabled: s.enabled,
    ...(s.next ? { next: whenText(s.next) } : {}),
    ...(s.last ? { last: runData(s.last, s) } : {}),
    task: s.task,
    model: modelText(s.route, routes),
    effort: s.effort ? effortLabel(s.effort) : "Default",
    folder: folderText(s.folder),
    wake: s.wake,
    ...(by ? { by: { chat: by.title, chatId: by.chatId, changed: Boolean(s.changedBy) } } : {}),
    ...(emailProblem && s.enabled ? { problem: emailProblem } : {}),
  };
}

// ---- The editor's state, from a schedule and back.

const weekdayFromButton = (button: string) => (Number(button) + 1) % 7;
const buttonFromWeekday = (day: number) => String((day + 6) % 7);

export function editorFrom(
  s: Partial<EngineSchedule> | null,
  defaults: { route: string },
): EditorState {
  const base: EditorState = {
    name: s?.name ?? "",
    task: s?.task ?? "",
    kind: s?.trigger?.kind === "email" ? "email" : "time",
    repeat: "Weekdays",
    time: "09:00",
    days: ["0"],
    day: "1",
    minute: "0",
    date: "",
    cron: "",
    ...(s?.trigger?.kind === "email"
      ? {
          sources: emailSources(s.trigger).map((source) => ({
            account: mailboxValue(source.provider, source.account ?? "") || null,
            from: source.from ?? "",
            subject: source.subject ?? "",
          })),
        }
      : {}),
    from: s?.trigger?.kind === "email" ? (emailSources(s.trigger)[0].from ?? "") : "",
    subject: s?.trigger?.kind === "email" ? (emailSources(s.trigger)[0].subject ?? "") : "",
    account:
      s?.trigger?.kind === "email"
        ? mailboxValue(
            emailSources(s.trigger)[0].provider,
            emailSources(s.trigger)[0].account ?? "",
          )
        : "",
    model: s?.route ?? defaults.route,
    effort: s?.effort ?? "",
    folder: s?.folder ?? "",
    wake: s?.wake ?? false,
    timeZone: s?.trigger?.kind === "email" ? "" : (s?.trigger?.timeZone ?? ""),
  };
  if (s?.trigger?.kind === "once") {
    // Its date and time as its own zone reads them, so an unchanged save keeps the same instant.
    return { ...base, repeat: "Once", ...wallParts(new Date(s.trigger.at), s.trigger.timeZone) };
  }
  if (s?.trigger?.kind === "time") {
    const repeat = cronToRepeat(s.trigger.cron);
    switch (repeat.kind) {
      case "daily":
        return { ...base, repeat: "Every day", time: repeat.time };
      case "weekdays":
        return { ...base, repeat: "Weekdays", time: repeat.time };
      case "weekly":
        return {
          ...base,
          repeat: "Every week",
          time: repeat.time,
          days: repeat.days.map(buttonFromWeekday),
        };
      case "monthly":
        return { ...base, repeat: "Every month", time: repeat.time, day: String(repeat.day) };
      case "hourly":
        return { ...base, repeat: "Every hour", minute: String(repeat.minute) };
      default:
        return { ...base, repeat: "Custom (cron)", cron: repeat.cron };
    }
  }
  return base;
}

function repeatOf(value: EditorState): Repeat | null {
  const time = value.time ?? "";
  switch (value.repeat) {
    case "Every day":
      return { kind: "daily", time };
    case "Weekdays":
      return { kind: "weekdays", time };
    case "Every week":
      return { kind: "weekly", time, days: (value.days ?? []).map((d) => weekdayFromButton(d)) };
    case "Every month":
      return { kind: "monthly", time, day: Number(value.day) };
    case "Every hour":
      return { kind: "hourly", minute: Number(value.minute) };
    case "Custom (cron)":
      return { kind: "cron", cron: value.cron ?? "" };
    default:
      return null;
  }
}

/** The trigger the editor describes, or a sentence saying what's missing. */
export function triggerFrom(value: EditorState, now = new Date()): Trigger | string {
  if (value.kind === "email") {
    const sources = (
      value.sources ?? [
        { account: value.account, from: value.from ?? "", subject: value.subject ?? "" },
      ]
    ).map((source) => {
      const from = source.from.trim(),
        subject = source.subject.trim(),
        account = source.account?.trim();
      return {
        ...(from ? { from } : {}),
        ...(subject ? { subject } : {}),
        ...(account ? mailboxOf(account) : {}),
      };
    });
    // One source asking for nothing takes every email, as it always did; with several, it would make the others mean nothing.
    if (sources.length > 1 && sources.some((source) => !source.from && !source.subject))
      return "A source needs a From or a Subject. Fill it in or remove it.";
    // One source is the trigger's own fields, as it was saved before there could be several.
    return sources.length === 1 ? { kind: "email", ...sources[0] } : { kind: "email", sources };
  }
  const timeZone = value.timeZone ?? "";
  if (value.repeat === "Once") {
    if (!value.date) return "Pick the day.";
    const at = wallInstant(`${value.date}T${value.time || "00:00"}`, timeZone || null);
    if (!at || Number.isNaN(at.getTime())) return "Pick the day and time.";
    if (at <= now) return "That time has passed.";
    return { kind: "once", at: at.toISOString(), timeZone };
  }
  const repeat = repeatOf(value);
  if (!repeat) return "Pick when it repeats.";
  try {
    return { kind: "time", cron: repeatToCron(repeat), timeZone };
  } catch (error) {
    return String((error as Error).message);
  }
}

/**
 * What the editor sends. A schedule that had several sources and is left with one says so with `sources`: the engine refuses the
 * trigger's own fields there, since from an agent they would drop the others unseen, and it saves one source as those fields itself.
 */
export function triggerToSave(trigger: Trigger, was: EditorState): Trigger {
  if (trigger.kind !== "email" || trigger.sources || (was.sources?.length ?? 1) < 2) return trigger;
  const { kind, ...one } = trigger;
  return { kind, sources: [one] };
}

/** The editor as drawn: the cron in words, the next three runs, and what's missing. */
export function editorView(
  value: EditorState,
  {
    wake,
    accounts,
    saved,
    now = new Date(),
  }: {
    wake?: WakeStatus;
    accounts?: AccountsRead;
    /** It is a saved email schedule that names no account. */
    saved?: boolean;
    now?: Date;
  },
): EditorState {
  const trigger = triggerFrom(value, now);
  let cronWords: string | undefined;
  let cronError = false;
  if (value.kind === "time" && value.repeat === "Custom (cron)") {
    try {
      cronWords = describeCron(parseCron(value.cron ?? ""));
    } catch (error) {
      cronWords = String((error as Error).message);
      cronError = true;
    }
  }
  // In this Mac's time, which is when they happen here; labelled so when the schedule has a zone of its own.
  const zone = value.kind === "time" ? value.timeZone || null : null;
  const next =
    typeof trigger === "object" && trigger.kind === "time"
      ? nextTimes(trigger.cron, now, 3, zone).map((at) => whenText(at.toISOString(), now))
      : typeof trigger === "object" && trigger.kind === "once"
        ? [whenText(trigger.at, now)]
        : undefined;
  // The accounts an email arrives in: each with Mail, and the schedule's own even if it is gone or has none.
  const list = (accounts?.accounts ?? []).map((a) => ({
    ...a,
    value: mailboxValue(a.provider, a.address),
  }));
  const usable = list.filter((a) => !a.noMail);
  // A new one reads the default, signed out too (the editor says so); one saved with no account is shown what it reads.
  const preset = saved
    ? accounts?.legacy
    : usable.find((a) => a.value === accounts?.preferred)?.value;
  const fallback = preset || (usable.find((a) => !a.signedOut) ?? usable[0])?.value || "";
  // Each source has its mailbox: the one it names, else the default; its state is its own to show.
  const sources = (
    value.sources ?? [
      { account: value.account, from: value.from ?? "", subject: value.subject ?? "" },
    ]
  ).map((source) => {
    const account = source.account?.trim() || fallback;
    const found = list.find((a) => a.value.toLowerCase() === account.toLowerCase());
    return {
      ...source,
      account: account || null,
      signedOut: Boolean(account) && (!found || found.signedOut),
    };
  });
  const accountOptions = [
    ...usable.map((a) => a.value),
    ...sources
      .map((source) => source.account)
      .filter(
        (account): account is string =>
          Boolean(account) && !usable.some((a) => a.value.toLowerCase() === account!.toLowerCase()),
      ),
  ];
  const missing = !value.name.trim()
    ? "Give it a name."
    : !value.task.trim()
      ? "Say what it should do."
      : typeof trigger === "string"
        ? trigger
        : value.kind === "email" && !list.length && accounts?.noClient
          ? accounts.noClient
          : value.kind === "email" && sources.some((source) => !source.account)
            ? "Add a Google or Outlook account first."
            : undefined;
  return {
    ...value,
    ...(cronWords !== undefined ? { cronWords, cronError } : {}),
    ...(next ? { next } : {}),
    nextHere: Boolean(zone),
    macZone: localZone(),
    zones: zones(),
    ...(value.kind === "email" ? { sources } : {}),
    account: sources[0].account,
    accountOptions,
    accountSignedOut: sources[0].signedOut,
    wakeBlocked: Boolean(wake && wake.state !== "enabled"),
    ...(!wake || wake.state === "unavailable"
      ? { wakeUnavailable: wake?.reason ?? "Automatic wake coming soon." }
      : {}),
    ...(missing ? { missing } : {}),
  };
}

let zoneNames: string[] | null = null;
/** The zones the editor's menu lists, read once. */
const zones = () => (zoneNames ??= zoneList());

const inputFrom = (value: EditorState, trigger: Trigger, wakeAvailable: boolean) => ({
  name: value.name.trim(),
  task: value.task.trim(),
  trigger,
  route: value.model || "automatic",
  effort: value.effort || null,
  folder: value.folder || null,
  ...(wakeAvailable ? { wake: trigger.kind !== "email" && value.wake } : {}),
});

// ---- Data.

/** The mail accounts, read when asked and again whenever Settings > Accounts changes them; undefined until read (or without the calls). */
function useEmailAccounts(active: boolean): AccountsRead | undefined {
  const [read, setRead] = React.useState<AccountsRead | undefined>();
  React.useEffect(() => {
    const accounts = (
      window as unknown as {
        jai?: {
          accounts?: {
            list(): Promise<{
              accounts: {
                id?: string;
                provider: string;
                address: string;
                state: string;
                blocks: { mail: boolean };
              }[];
              clients: { google: string | null; microsoft?: string | null };
              legacy?: string | null;
              defaults?: {
                google: string | null;
                microsoft: string | null;
                provider: "google" | "microsoft" | null;
              };
            }>;
            onChange(callback: () => void): () => void;
          };
        };
      }
    ).jai?.accounts;
    if (!active || typeof accounts?.list !== "function") return;
    let live = true;
    const load = () =>
      void accounts
        .list()
        .then((found) => {
          if (!live) return;
          const mail = found.accounts.map((a) => ({
            address: a.address,
            ...(a.provider === "microsoft" ? { provider: "microsoft" as const } : {}),
            signedOut: a.state !== "connected",
            noMail: !a.blocks.mail,
          }));
          const { defaults } = found;
          const own = defaults?.provider ? defaults[defaults.provider] : null;
          const preferred = found.accounts.find((a) => a.id && a.id === own);
          setRead({
            accounts: mail,
            ...(preferred
              ? { preferred: mailboxValue(preferred.provider, preferred.address) }
              : {}),
            ...(found.legacy ? { legacy: found.legacy } : {}),
            ...(found.clients.google ? { noClient: found.clients.google } : {}),
          });
        })
        .catch(() => {});
    load();
    const stop = accounts.onChange(load);
    return () => {
      live = false;
      stop();
    };
  }, [active]);
  return read;
}

/** The schedules overview, read again whenever main says they changed; with `read` false, only how often they changed. */
export function useSchedulesOverview(read = true) {
  const [overview, setOverview] = React.useState<Overview | null>(null);
  const [revision, setRevision] = React.useState(0);
  // The list could not be read: that is not the same as having none.
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!hasApi()) return;
    let live = true;
    const load = () => {
      if (!read) return;
      api()
        .list()
        .then((next) => {
          if (!live) return;
          setOverview(next);
          setFailed(false);
        })
        .catch(() => {
          if (live) setFailed(true);
        });
    };
    load();
    const stop = api().onChange(() => {
      load();
      setRevision((n) => n + 1);
    });
    // Back from System Settings, where waking may have been allowed: the notices are read again.
    window.addEventListener("focus", load);
    return () => {
      live = false;
      stop();
      window.removeEventListener("focus", load);
    };
  }, [read]);
  return { overview, revision, failed };
}

/** The editor in a sheet over the window, for a new schedule, an edit, or a copy. */
function EditorSheet({
  open,
  title,
  initial,
  editingId,
  routes,
  chooseFolder,
  onClose,
  onSaved,
  onOpenPermissions,
  onOpenAccounts,
}: {
  open: boolean;
  title: string;
  initial: EditorState;
  editingId: string | null;
  routes: readonly ModelOption[];
  chooseFolder: () => Promise<string | null | undefined>;
  onClose: () => void;
  onSaved: (schedule: EngineSchedule) => void;
  onOpenPermissions?: () => void;
  /** Opens Settings > Accounts, where Gmail is added (docs/design/email-settings.md). */
  onOpenAccounts?: () => void;
}) {
  const [value, setValue] = React.useState(initial);
  const capabilities = useInstalledCapabilities();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const [wake, setWake] = React.useState<WakeStatus | undefined>();
  const accounts = useEmailAccounts(open);
  React.useEffect(() => {
    if (!open) return;
    setValue(initial);
    setError("");
  }, [open, initial]);
  // Read when the sheet opens, and again when the window comes back from System Settings, where waking is allowed.
  React.useEffect(() => {
    if (!open) return;
    const read = () =>
      void api()
        .wakeStatus()
        .then(setWake)
        .catch(() => {});
    read();
    window.addEventListener("focus", read);
    // Waking allowed or turned off in Settings, over this sheet.
    const stop = api().onChange((event) => {
      if (event?.type === "wake") read();
    });
    return () => {
      window.removeEventListener("focus", read);
      stop();
    };
  }, [open]);
  const models = React.useMemo(
    () => scheduleModelOptions(routes, value.model, capabilities.router),
    [routes, value.model, capabilities.router],
  );
  const efforts = React.useMemo(() => {
    const pool =
      value.model === "automatic"
        ? routes
        : routes.filter((route) => modelKey(route) === value.model);
    return [
      { value: "", label: "Default" },
      ...availableEfforts(pool as readonly { efforts?: string[] }[]).map((level) => ({
        value: level,
        label: effortLabel(level),
      })),
    ];
  }, [routes, value.model]);
  const shown = editorView(value, {
    wake,
    accounts,
    saved: Boolean(editingId) && initial.kind === "email" && !initial.sources?.[0]?.account,
  });
  const save = async () => {
    if (
      value.model === PICK_AGAIN ||
      (capabilities.installed &&
        !capabilities.router &&
        value.model === "automatic" &&
        !singleModel(routes))
    )
      return setError("Choose a model for this schedule.");
    // The view's account, which is the first usable one when none was picked, so a new schedule names the mailbox it reads.
    const drawn = triggerFrom({ ...value, sources: shown.sources, account: shown.account });
    if (typeof drawn === "string") return setError(drawn);
    const trigger = triggerToSave(drawn, initial);
    setSaving(true);
    setError("");
    try {
      const input = inputFrom(value, trigger, !shown.wakeUnavailable);
      const saved = editingId
        ? await api().update(editingId, input)
        : await api().create({ ...input, enabled: true });
      onSaved(saved);
    } catch (e) {
      setError(cleanIpcErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent showCloseButton={false} className="flex max-h-[calc(100%-24px)] flex-col">
        <ScheduleEditor
          title={title}
          value={shown}
          models={models}
          efforts={efforts}
          saving={saving}
          error={error}
          onChange={(patch) => setValue((current) => ({ ...current, ...patch }))}
          onCancel={onClose}
          onSubmit={() => void save()}
          onOpenPermissions={onOpenPermissions}
          onOpenAccountSettings={onOpenAccounts}
          onChooseFolder={() =>
            void chooseFolder().then((folder) => {
              if (folder) setValue((current) => ({ ...current, folder }));
            })
          }
        />
      </DialogContent>
    </Dialog>
  );
}

const EXAMPLES: Record<"brief" | "invoices", Partial<EngineSchedule>> = {
  brief: {
    name: "Yesterday’s commits",
    task: "Sum up yesterday’s commits in my repositories: what changed, and anything that looks unfinished.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  },
  invoices: {
    name: "Invoices",
    task: "File the invoice in this email in my Accounting folder, named by date and sender, and tell me the amount.",
    trigger: { kind: "email", subject: "invoice" },
  },
};

/** The Schedules pages in the main area. */
export function SchedulesHost({
  view,
  onView,
  onOpenChat,
  routes,
  defaultRoute,
  chooseFolder,
  onOpenPermissions,
  onOpenAccounts,
}: {
  view: SchedulesView;
  onView: (view: SchedulesView) => void;
  /** Opens a chat: a run's, or the one whose agent made a schedule. */
  onOpenChat: (chatId: string) => void;
  routes: readonly ModelOption[];
  defaultRoute: string;
  chooseFolder: () => Promise<string | null | undefined>;
  /** Opens Settings > Permissions, where waking the Mac is allowed. */
  onOpenPermissions?: () => void;
  /** Opens Settings > Accounts, where Gmail is added, signed back in and removed. */
  onOpenAccounts?: () => void;
}) {
  const { overview, revision } = useSchedulesOverview();
  const [detail, setDetail] = React.useState<{
    schedule: EngineSchedule;
    runs: EngineRun[];
  } | null>(null);
  const [editor, setEditor] = React.useState<{
    title: string;
    initial: EditorState;
    id: string | null;
  } | null>(null);
  const [deleting, setDeleting] = React.useState<EngineSchedule | null>(null);
  // Run Now on an email schedule reads the mailboxes first: the button says so, and with no email a line says why.
  // Each belongs to the schedule that was run, so another page never shows another schedule's wait or answer.
  const [looking, setLooking] = React.useState<string | null>(null);
  const [noMail, setNoMail] = React.useState<
    (ReturnType<typeof runNowNotice> & { schedule: EngineSchedule }) | null
  >(null);
  const [error, setError] = React.useState("");
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const scheduleId = view.kind === "schedule" ? view.id : null;

  // Schedules on show is seeing its failures: the dot goes, also for one that fails while it is open.
  const failedDot = overview?.attention === "failed";
  React.useEffect(() => {
    if (failedDot)
      void api()
        .seen()
        .catch(() => {});
  }, [failedDot, view.kind, scheduleId]);
  React.useEffect(() => {
    if (!scheduleId) return setDetail(null);
    let live = true;
    api()
      .get(scheduleId)
      .then((next) => live && setDetail(next))
      .catch(() => live && onView({ kind: "list" }));
    return () => {
      live = false;
    };
  }, [scheduleId, revision, onView]);

  const gmail = overview?.notices.gmail;
  const emailAccounts = useEmailAccounts(true);
  const data = (s: EngineSchedule) =>
    scheduleData(s, { routes, accounts: emailAccounts?.accounts });
  const act = (work: Promise<unknown>) =>
    void work.then(() => setError("")).catch((e) => setError(cleanIpcErrorMessage(e)));
  const openEditor = (s: Partial<EngineSchedule> | null, title: string, id: string | null) =>
    setEditor({ title, id, initial: editorFrom(s, { route: defaultRoute }) });
  const runNow = (s: EngineSchedule) => {
    if (s.trigger.kind !== "email") return act(api().runNow(s.id));
    // One look at a time: a second click on the menu's Run Now waits for the first.
    if (looking) return;
    setNoMail(null);
    setLooking(s.id);
    api()
      .runNowMail(s.id)
      .then((found) => {
        setError("");
        if ("none" in found) setNoMail({ ...runNowNotice(found, s.name), schedule: s });
      })
      .catch((e) => setError(cleanIpcErrorMessage(e)))
      .finally(() => setLooking(null));
  };
  // A line about the last Run Now goes when another page opens.
  React.useEffect(() => setNoMail(null), [scheduleId, view.kind]);
  const menuFor = (s: EngineSchedule): ScheduleMenuActions => ({
    onRunNow: () => runNow(s),
    onEdit: () => openEditor(s, "Edit Schedule", s.id),
    onDuplicate: () => openEditor({ ...s, name: `${s.name} copy` }, "New Schedule", null),
    onCopyId: () => void navigator.clipboard?.writeText(s.id),
    onDelete: () => setDeleting(s),
  });

  const notices = (
    <>
      {overview?.notices.wake && overview.notices.wake.state !== "unavailable" && (
        <ScheduleNotice
          action={
            <Button variant="outline" size="sm" onClick={onOpenPermissions}>
              Permissions…
            </Button>
          }
        >
          JAI can’t wake this Mac yet, so timed runs wait until it’s awake.
        </ScheduleNotice>
      )}
      {gmail && gmail.state !== "connected" && (
        <ScheduleNotice
          tone="red"
          action={
            <Button variant="outline" size="sm" onClick={onOpenAccounts}>
              Settings…
            </Button>
          }
        >
          {gmail.state === "no-client"
            ? gmail.reason
            : gmail.state === "reconnect"
              ? `${gmail.provider === "microsoft" ? "Outlook" : "Gmail"} needs you to connect again. Email schedules don’t start.`
              : gmail.state === "no-mail"
                ? `${gmail.provider === "microsoft" ? "An Outlook" : "A Google"} account was signed in without Mail. Its email schedules don’t start.`
                : `${gmail.provider === "microsoft" ? "Outlook" : "Gmail"} isn’t connected. Email schedules don’t start.`}
        </ScheduleNotice>
      )}
      {noMail && (view.kind === "list" || noMail.schedule.id === scheduleId) && (
        <ScheduleNotice
          tone={noMail.tone}
          action={
            noMail.action === "settings" ? (
              <Button variant="outline" size="sm" onClick={onOpenAccounts}>
                Settings…
              </Button>
            ) : noMail.action === "retry" ? (
              <Button variant="outline" size="sm" onClick={() => runNow(noMail.schedule)}>
                Try Again
              </Button>
            ) : undefined
          }
        >
          {noMail.text}
        </ScheduleNotice>
      )}
      {error && <ScheduleNotice tone="red">{error}</ScheduleNotice>}
    </>
  );

  const page =
    view.kind === "schedule" && detail && detail.schedule.id === view.id ? (
      <SchedulePage
        schedule={data(detail.schedule)}
        notices={notices}
        running={detail.runs.some((run) => run.state === "working" || run.state === "waiting")}
        onBack={() => onView({ kind: "list" })}
        onToggle={(on) => act(api().enable(detail.schedule.id, on))}
        looking={looking === detail.schedule.id}
        onRunNow={() => runNow(detail.schedule)}
        onEdit={() => openEditor(detail.schedule, "Edit Schedule", detail.schedule.id)}
        menu={{ ...menuFor(detail.schedule), onRunNow: undefined, onEdit: undefined }}
        onOpenChat={onOpenChat}
      />
    ) : view.kind === "list" ? (
      <ScheduleList
        schedules={(overview?.schedules ?? []).map(data)}
        notices={notices}
        onNew={() => openEditor(null, "New Schedule", null)}
        onSuggest={(example) => openEditor(EXAMPLES[example], "New Schedule", null)}
        rowActions={(row) => {
          const s = overview!.schedules.find((x) => x.id === row.id)!;
          return {
            onOpen: () => onView({ kind: "schedule", id: s.id }),
            onToggle: (on) => act(api().enable(s.id, on)),
            menu: menuFor(s),
          };
        }}
      />
    ) : null;

  return (
    <>
      {page}
      <EditorSheet
        open={Boolean(editor)}
        title={editor?.title ?? "New Schedule"}
        initial={editor?.initial ?? editorFrom(null, { route: defaultRoute })}
        editingId={editor?.id ?? null}
        routes={routes}
        chooseFolder={chooseFolder}
        onOpenPermissions={onOpenPermissions}
        onOpenAccounts={onOpenAccounts}
        onClose={() => setEditor(null)}
        onSaved={(saved) => {
          setEditor(null);
          onView({ kind: "schedule", id: saved.id });
        }}
      />
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent initialFocus={cancelRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its runs and their chats are deleted too.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancelRef}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const s = deleting;
                setDeleting(null);
                if (!s) return;
                act(api().remove(s.id));
                if (view.kind === "schedule" && view.id === s.id) onView({ kind: "list" });
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** A run's chat: its schedule and why it ran, read for the chat on show. Null for any other chat. */
export function useRunOfChat(
  chatId: string | null,
  routes: readonly ModelOption[],
  revision: number,
): { schedule: ScheduleData; run: RunData; scheduleId: string } | null {
  const [found, setFound] = React.useState<{
    chatId: string;
    schedule: EngineSchedule;
    run: EngineRun;
  } | null>(null);
  React.useEffect(() => {
    if (!chatId || !hasApi()) return;
    let live = true;
    api()
      .ofChat(chatId)
      .then((next) => live && setFound(next ? { chatId, ...next } : null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [chatId, revision]);
  return React.useMemo(
    () =>
      found && found.chatId === chatId
        ? {
            schedule: scheduleData(found.schedule, { routes }),
            run: runData(found.run, found.schedule),
            scheduleId: found.schedule.id,
          }
        : null,
    [found, chatId, routes],
  );
}

/** The card an agent's schedule_create, schedule_change or schedule_delete left in its message. */
export function ScheduleCardEntry({
  card,
  routes,
  onOpenSchedule,
}: {
  card: EngineCard;
  routes: readonly ModelOption[];
  onOpenSchedule: (id: string) => void;
}) {
  const decisionId = card.state === "asking" ? card.decisionId : null;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const schedule: ScheduleData = {
    id: card.scheduleId ?? card.proposalId,
    name: card.name,
    trigger: {
      kind: "time",
      words: card.enabled ? card.words : `${card.words}, switched off`,
      cron: "",
    },
    enabled: card.enabled,
    task: card.task,
    model: modelText(card.route, routes),
    folder: card.folder ? folderText(card.folder) : "",
    wake: card.wake,
  };
  if (/^Email|^Any email/.test(card.words))
    schedule.trigger = { kind: "email", account: "", words: card.words };
  // A change's rows, in the words the app uses: a model by its name, a folder as the app shows it.
  const changes = card.changes?.map((row) =>
    row.label === "Model"
      ? { ...row, was: modelText(row.was, routes), now: modelText(row.now, routes) }
      : row.label === "Folder"
        ? {
            ...row,
            was: row.was === "None" ? row.was : folderText(row.was),
            now: row.now === "None" ? row.now : folderText(row.now),
          }
        : row,
  );
  const state = card.state === "asking" && !decisionId ? "declined" : card.state;
  return (
    <>
      <ScheduleCard
        schedule={schedule}
        action={card.action}
        state={state}
        changes={changes}
        busy={busy}
        onAnswer={(option) => {
          if (!decisionId) return;
          setBusy(true);
          (
            window as unknown as {
              jai: { answerDecision(id: string, option: number): Promise<unknown> };
            }
          ).jai
            .answerDecision(decisionId, option)
            .catch((e) => setError(cleanIpcErrorMessage(e)))
            .finally(() => setBusy(false));
        }}
        onOpenSchedule={() => card.scheduleId && onOpenSchedule(card.scheduleId)}
      />
      {error && (
        <p className="sc-hint" data-error>
          {error}
        </p>
      )}
    </>
  );
}
