import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ChatEngine } from "./index.ts";
import type { ScheduleCard } from "@jai/plugin-api/contracts";
import {
  describeCron,
  dueTimes,
  hasOffset,
  localStamp,
  localZone,
  nextTimes,
  parseCron,
  wallInstant,
  zoneCity,
  zoneName,
} from "./schedule-cron.ts";
import {
  emailSources,
  MAX_EMAIL_SOURCES,
  type EmailSource,
  type EmailTrigger,
} from "./schedule-email.ts";

export type { EmailSource, EmailTrigger, ScheduleCard };

/**
 * Schedules (docs/design/schedules.md, docs/schedules-plan.md): a saved task that starts a new chat, its run, at a time or when an email
 * arrives. The engine keeps them and runs them; the host gives the clock a nudge (`check`), hands over emails (`fireEmail`) and wakes the
 * Mac for the times `wakeTimes` lists. A run is one turn of a chat the chat list leaves out (chats.schedule_id).
 */

/**
 * A time or once trigger may carry an IANA `timeZone`: its cron, or the wall time it was given in, is read there, and it keeps that wall
 * time across both zones' daylight saving changes. Without one it is the Mac's zone, followed if the Mac changes zone.
 */
export type ScheduleTriggerInput =
  | { kind: "time"; cron: string; timeZone?: string }
  | { kind: "once"; at: string; timeZone?: string }
  | EmailTrigger;

export type ScheduleInput = {
  name: string;
  task: string;
  trigger: ScheduleTriggerInput;
  /** A route id, or "automatic". */
  route?: string;
  effort?: string | null;
  /** The working folder, or null for none. */
  folder?: string | null;
  wake?: boolean;
  enabled?: boolean;
};

export type RunState = "working" | "waiting" | "done" | "failed" | "stopped" | "missed";
export type RunCause = "time" | "now" | "again" | "email";

export type ScheduleRun = {
  id: string;
  scheduleId: string;
  chatId: string | null;
  state: RunState;
  cause: RunCause;
  /** When it was due (time), or when it was asked for. */
  dueAt: string;
  startedAt: string | null;
  endedAt: string | null;
  reason: string | null;
  email: { from: string; subject: string; date?: string } | null;
};

export type Schedule = {
  id: string;
  name: string;
  task: string;
  trigger: ScheduleTriggerInput;
  /** The trigger in words: "Weekdays at 09:00", "Email from billing@example.test". */
  words: string;
  route: string;
  effort: string | null;
  folder: string | null;
  wake: boolean;
  enabled: boolean;
  /** The chat whose agent made it, and the one that last changed it. */
  madeBy: { chatId: string; title: string } | null;
  changedBy: { chatId: string; title: string } | null;
  createdAt: string;
  updatedAt: string;
  next: string | null;
  last: ScheduleRun | null;
};

export const SCHEDULE_SAVE = "Save Schedule";
export const SCHEDULE_SAVE_CHANGE = "Save Change";
export const SCHEDULE_DELETE = "Delete";
export const SCHEDULE_DONT_SAVE = "Don't Save";
export const SCHEDULE_KEEP = "Keep It";

/** A run due more than this long ago ran late, and says so. */
const LATE_MS = 2 * 60_000;
/** Missed rows written for one check; the rest are counted in the oldest one's reason. */
const MISSED_ROWS = 20;
const LIMITS = { name: 80, task: 20_000, filter: 200, account: 320, sources: MAX_EMAIL_SOURCES };
/** Runs that work at once for one source of an email schedule; a schedule with several sources has that many for each. */
const EMAIL_RUNS = 3;
const OPEN_STATES = ["working", "waiting"];
const MISSED_REASON =
  "JAI wasn't running or the Mac was asleep. Only the latest missed run is made up.";

const parse = (text: unknown) => {
  try {
    return typeof text === "string" ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/** "2h 14m", "5m", "40s". */
export function lateBy(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const h = Math.floor(minutes / 60),
    m = minutes % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** A trigger's own zone, if it has one. */
const zoneOf = (trigger: ScheduleTriggerInput) =>
  trigger.kind === "email" ? undefined : trigger.timeZone;

/** ", Istanbul time" after a trigger's words when it has a zone of its own. */
const zoneWords = (zone?: string) => (zone ? `, ${zoneCity(zone)} time` : "");

export function triggerWords(trigger: ScheduleTriggerInput): string {
  if (trigger.kind === "time") return describeCron(trigger.cron) + zoneWords(trigger.timeZone);
  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    if (Number.isNaN(at.getTime())) return "Once";
    const when = at.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(trigger.timeZone ? { timeZone: trigger.timeZone } : {}),
    });
    return `Once, ${when}${zoneWords(trigger.timeZone)}`;
  }
  const sources = emailSources(trigger);
  if (sources.length === 1) {
    const from = sources[0].from?.trim(),
      subject = sources[0].subject?.trim();
    if (from && subject) return `Email from ${from} about “${subject}”`;
    if (from) return `Email from ${from}`;
    if (subject) return `Email about “${subject}”`;
    return "Any email";
  }
  // Each source in a few words, then "a, b or c", and how many mailboxes they are read in when that is more than one.
  const phrases = sources.map((source) => {
    const from = source.from?.trim(),
      subject = source.subject?.trim();
    if (from && subject) return `${from} about “${subject}”`;
    return from || (subject ? `anyone about “${subject}”` : "anyone");
  });
  const mailboxes = new Set(
    sources.map(
      (s) =>
        `${s.provider === "microsoft" ? "microsoft" : "google"}:${(s.account ?? "").toLowerCase()}`,
    ),
  ).size;
  return `Email from ${phrases.length < 2 ? phrases.join("") : `${phrases.slice(0, -1).join(", ")} or ${phrases.at(-1)}`}${mailboxes > 1 ? `, in ${mailboxes} accounts` : ""}`;
}

/**
 * One email source as given, tidied. `base` is the source this one replaces in a change: a source that leaves out its account keeps
 * the base's, as a zone is kept, so that changing the filter doesn't move the schedule to another mailbox.
 */
function cleanEmailSource(item: unknown, base?: EmailSource): EmailSource {
  if (!item || typeof item !== "object" || Array.isArray(item))
    throw new Error("A source is an object with from, subject, account and provider.");
  const raw = item as Record<string, unknown>;
  const from = String(raw.from ?? "").trim(),
    subject = String(raw.subject ?? "").trim();
  if (from.length > LIMITS.filter || subject.length > LIMITS.filter)
    throw new Error(`An email filter is longer than ${LIMITS.filter} characters.`);
  // null or "" is no account: the legacy one.
  const kept = Object.hasOwn(raw, "account") || !base ? raw.account : base.account;
  const account = kept == null ? "" : String(kept).trim().toLowerCase();
  if (account && (account.length > LIMITS.account || /\s/.test(account) || !account.includes("@")))
    throw new Error("An email schedule's account is the mailbox's address, like name@example.com.");
  // The provider goes with the account: a change that names neither keeps both, and one that names an account names its provider
  // too (left out, it is Google).
  const provider = Object.hasOwn(raw, "provider")
    ? raw.provider
    : !Object.hasOwn(raw, "account") && base
      ? base.provider
      : undefined;
  if (
    provider !== undefined &&
    provider !== null &&
    provider !== "" &&
    provider !== "google" &&
    provider !== "microsoft"
  )
    throw new Error('An email schedule\'s provider is "google" or "microsoft".');
  return {
    ...(from ? { from } : {}),
    ...(subject ? { subject } : {}),
    ...(account ? { account } : {}),
    ...(account && provider ? { provider: provider as "google" | "microsoft" } : {}),
  };
}

/** Checks and tidies what a person or an agent gave; throws a sentence that says what's wrong. */
export function cleanScheduleInput(input: unknown, base?: ScheduleInput): ScheduleInput {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("A schedule is an object.");
  const given = input as Record<string, unknown>;
  const merged = { ...base, ...given } as Record<string, unknown>;
  const name = String(merged.name ?? "").trim();
  if (!name) throw new Error("A schedule needs a name.");
  if (name.length > LIMITS.name)
    throw new Error(`The name is longer than ${LIMITS.name} characters.`);
  const task = String(merged.task ?? "").trim();
  if (!task) throw new Error("A schedule needs a task: what the run is asked to do.");
  if (task.length > LIMITS.task)
    throw new Error(`The task is longer than ${LIMITS.task} characters.`);
  const raw = merged.trigger as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object")
    throw new Error("A schedule needs a trigger: a time or an email.");
  let trigger: ScheduleTriggerInput;
  // A change that gives a time or once trigger with no timeZone key keeps the schedule's zone (from either kind); null or "" is the
  // Mac's. No zone is left out altogether, so an unchanged trigger is written as it was and starts nothing over.
  const kept =
    base && base.trigger.kind !== "email" && !Object.hasOwn(raw, "timeZone")
      ? zoneOf(base.trigger)
      : raw.timeZone;
  const zone =
    raw.kind !== "email" && kept != null && String(kept).trim() !== ""
      ? zoneName(String(kept))
      : null;
  const inZone = zone ? { timeZone: zone } : {};
  if (raw.kind === "time") {
    trigger = { kind: "time", cron: parseCron(String(raw.cron ?? "")).source, ...inZone };
  } else if (raw.kind === "once") {
    // A wall time ("2026-12-24T09:00") is read in the trigger's zone; one with its own offset or Z is that instant. Anything else is
    // refused rather than read in the Mac's zone.
    const text = String(raw.at ?? "").trim();
    const at = hasOffset(text) ? new Date(text) : wallInstant(text, zone);
    if (!at || Number.isNaN(at.getTime()))
      throw new Error(
        `A one-time schedule needs a date and time like 2026-12-24T09:00${text ? `, not "${text}"` : ""}.`,
      );
    trigger = { kind: "once", at: at.toISOString(), ...inZone };
  } else if (raw.kind === "email") {
    const baseSources = base?.trigger.kind === "email" ? emailSources(base.trigger) : undefined;
    const flat = ["from", "subject", "account", "provider"].filter((key) =>
      Object.hasOwn(raw, key),
    );
    let given: unknown[];
    // What a source that leaves out its account keeps: the account of the source it is the change of. Unchanged, that is the stored one
    // at the same place; given anew, the one with the same From, else the mailbox all of them read, else nothing is known and it is asked.
    let inherit: (item: unknown, index: number) => EmailSource | undefined;
    if (Array.isArray(raw.sources)) {
      if (!raw.sources.length) throw new Error("An email schedule needs at least one source.");
      if (raw.sources.length > LIMITS.sources)
        throw new Error(`An email schedule has at most ${LIMITS.sources} sources.`);
      if (flat.length) throw new Error("Give the email filters in sources, not beside it.");
      given = raw.sources;
      inherit = (item, index) => {
        if (!baseSources) return undefined;
        if (raw === base?.trigger) return baseSources[index];
        // Not a source: cleanEmailSource says so.
        if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
        const record = item as Record<string, unknown>;
        if (Object.hasOwn(record, "account")) return undefined;
        const from = String(record.from ?? "")
          .trim()
          .toLowerCase();
        const same = from
          ? baseSources.filter((b) => (b.from ?? "").trim().toLowerCase() === from)
          : [];
        if (same.length === 1) return same[0];
        const mailbox = (b: EmailSource) =>
          `${b.provider === "microsoft" ? "microsoft" : "google"}:${(b.account ?? "").toLowerCase()}`;
        if (new Set(baseSources.map(mailbox)).size === 1) return baseSources[0];
        throw new Error(
          `This schedule reads more than one mailbox: give an account for the source${from ? ` from ${from}` : ""}.`,
        );
      };
    } else {
      // A change that gives no sources to a schedule that has several would drop all but one of them without saying so.
      if (baseSources && baseSources.length > 1)
        throw new Error("This schedule has several sources: change them with sources.");
      given = [raw];
      inherit = () => baseSources?.[0];
    }
    const sources = given.map((item, index) => cleanEmailSource(item, inherit(item, index)));
    // With several, a source that asks for nothing would take every email, and the others would mean nothing.
    if (sources.length > 1 && sources.some((source) => !source.from && !source.subject))
      throw new Error(
        "A source needs a from or a subject: with neither it would take every email.",
      );
    trigger = sources.length === 1 ? { kind: "email", ...sources[0] } : { kind: "email", sources };
  } else throw new Error('The trigger\'s kind is "time", "once" or "email".');
  const route = String(merged.route ?? "automatic").trim() || "automatic";
  const effort = merged.effort == null || merged.effort === "" ? null : String(merged.effort);
  const folder = merged.folder == null || merged.folder === "" ? null : String(merged.folder);
  return {
    name,
    task,
    trigger,
    route,
    effort,
    folder,
    wake: trigger.kind !== "email" && Boolean(merged.wake),
    enabled: merged.enabled === undefined ? true : Boolean(merged.enabled),
  };
}

/** The first `count` times a schedule would run after `now`, as the model is told them; null for an email trigger. */
function upcoming(schedule: ScheduleInput, now: Date, count: number): string[] | null {
  const { trigger } = schedule;
  if (trigger.kind === "email") return null;
  if (schedule.enabled === false) return [];
  const zone = trigger.timeZone;
  if (trigger.kind === "time")
    return nextTimes(trigger.cron, now, count, zone).map((at) => localStamp(at, zone));
  const at = new Date(trigger.at);
  return at > now ? [localStamp(at, zone)] : [];
}

/** A change card's rows: each field that differs, as it was and as it will be. */
function changedFields(was: ScheduleInput, now: ScheduleInput) {
  const yes = (on: boolean) => (on ? "On" : "Off");
  const fields: [string, (s: ScheduleInput) => string][] = [
    ["Name", (s) => s.name],
    ["Starts", (s) => triggerWords(s.trigger)],
    ["Task", (s) => s.task],
    ["Model", (s) => s.route ?? "automatic"],
    ["Effort", (s) => s.effort ?? "Default"],
    ["Folder", (s) => s.folder ?? "None"],
    ["Saved wake preference (inactive)", (s) => yes(Boolean(s.wake))],
    ["Runs", (s) => (s.enabled === false ? "Paused" : "On")],
  ];
  return fields
    .map(([label, of]) => ({ label, was: of(was), now: of(now) }))
    .filter(({ was, now }) => was !== now);
}

type Row = Record<string, any>;

export class Schedules {
  private readonly db: DatabaseSync;
  /** Run chats whose first turn was asked for but hasn't ended. */
  private readonly starting = new Set<string>();
  /** Schedules' own chats whose schedule was deleted from them: each goes when its turn ends. */
  private readonly orphaned = new Set<string>();
  private checking = false;

  private readonly engine: ChatEngine;
  private readonly now: () => Date;

  constructor(engine: ChatEngine, now: () => Date = () => new Date()) {
    this.engine = engine;
    this.now = now;
    this.db = (engine as unknown as { db: DatabaseSync }).db;
    // A run the app quit in the middle of never ends by itself. One whose turn JAI resumes by itself (retryAfterFailure) is still the run's.
    const resuming = (engine as unknown as { retryAfterFailure?: boolean }).retryAfterFailure
      ? " AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=(SELECT id FROM messages WHERE chat_id=schedule_runs.chat_id ORDER BY coalesce(seq,rowid*1000000) DESC LIMIT 1) AND json_extract(m.metrics,'$.resume.at') IS NOT NULL)"
      : "";
    this.db
      .prepare(
        `UPDATE schedule_runs SET state='failed',reason='JAI quit during the run.',ended_at=? WHERE state='working'${resuming}`,
      )
      .run(this.now().toISOString());
    // Chats left behind by a schedule that is gone (the app quit before its own chat's last turn ended, or between a run's chat and its
    // row): nothing can open them, and they may hold what runs read. They go once the engine is up.
    const orphans = (
      this.db
        .prepare(
          `SELECT id FROM chats c WHERE c.schedule_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM schedules s WHERE s.id=c.schedule_id)
             AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.chat_id=c.id)`,
        )
        .all() as Row[]
    ).map((r) => String(r.id));
    if (orphans.length) setTimeout(() => void this.removeChats(orphans), 0);
    engine.on(
      "turn",
      (event: {
        chatId: string;
        messageId: string;
        more?: boolean;
        outcome?: string;
        why?: string;
      }) => this.turnEnded(event),
    );
  }

  private changed(scheduleId: string | null, type: string) {
    this.engine.emit("schedules", { scheduleId, type });
  }

  private chatTitle(chatId: string | null) {
    if (!chatId) return null;
    const row = this.db.prepare("SELECT title FROM chats WHERE id=?").get(chatId) as
      | Row
      | undefined;
    return row ? { chatId, title: String(row.title) } : null;
  }

  private runOf(row: Row | undefined): ScheduleRun | null {
    if (!row) return null;
    return {
      id: row.id,
      scheduleId: row.schedule_id,
      chatId: row.chat_id ?? null,
      state: row.state,
      cause: row.cause,
      dueAt: row.due_at,
      startedAt: row.started_at ?? null,
      endedAt: row.ended_at ?? null,
      reason: row.reason ?? null,
      email: parse(row.email),
    };
  }

  private nextOf(row: Row, trigger: ScheduleTriggerInput, now: Date): string | null {
    if (!row.enabled) return null;
    if (trigger.kind === "time")
      return nextTimes(trigger.cron, now, 1, trigger.timeZone)[0]?.toISOString() ?? null;
    if (trigger.kind === "once") {
      const ran = this.db
        .prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND cause='time'")
        .get(row.id);
      return !ran && new Date(trigger.at) > now ? trigger.at : null;
    }
    return null;
  }

  private view(row: Row, now = this.now()): Schedule {
    let trigger = parse(row.trigger) as ScheduleTriggerInput;
    // An email trigger with no account reads the legacy one: its view says which, so a person and the model see the mailbox.
    if (trigger?.kind === "email") {
      const legacy = this.legacyEmailAccount();
      if (legacy && trigger.sources?.length)
        trigger = {
          ...trigger,
          sources: trigger.sources.map((s) => (s.account ? s : { ...s, account: legacy })),
        };
      else if (legacy && !trigger.account) trigger = { ...trigger, account: legacy };
    }
    const last = this.db
      .prepare(
        "SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY due_at DESC, rowid DESC LIMIT 1",
      )
      .get(row.id) as Row | undefined;
    return {
      id: row.id,
      name: row.name,
      task: row.task,
      trigger,
      words: triggerWords(trigger),
      route: row.route,
      effort: row.effort ?? null,
      folder: row.folder ?? null,
      wake: Boolean(row.wake),
      enabled: Boolean(row.enabled),
      madeBy: this.chatTitle(row.made_by),
      changedBy: this.chatTitle(row.changed_by),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      next: this.nextOf(row, trigger, now),
      last: this.runOf(last),
    };
  }

  list(): Schedule[] {
    const now = this.now();
    return (
      this.db.prepare("SELECT * FROM schedules ORDER BY created_at, rowid").all() as Row[]
    ).map((row) => this.view(row, now));
  }

  get(id: string): { schedule: Schedule; runs: ScheduleRun[] } {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id=?").get(id) as Row | undefined;
    if (!row) throw new Error("Schedule not found.");
    const runs = (
      this.db
        .prepare(
          "SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY due_at DESC, rowid DESC LIMIT 200",
        )
        .all(id) as Row[]
    ).map((r) => this.runOf(r)!);
    return { schedule: this.view(row), runs };
  }

  /** The schedule a run chat belongs to, and the run, for the banner above it. */
  runOfChat(chatId: string): { schedule: Schedule; run: ScheduleRun } | null {
    const run = this.db.prepare("SELECT * FROM schedule_runs WHERE chat_id=?").get(chatId) as
      | Row
      | undefined;
    if (!run) return null;
    const row = this.db.prepare("SELECT * FROM schedules WHERE id=?").get(run.schedule_id) as
      | Row
      | undefined;
    return row ? { schedule: this.view(row), run: this.runOf(run)! } : null;
  }

  /** Whether a run is working: the app keeps the Mac from sleeping until none is. A run that waits on the user holds nothing. */
  working(): boolean {
    return !!this.db.prepare("SELECT 1 FROM schedule_runs WHERE state='working' LIMIT 1").get();
  }

  /** What the sidebar's dot shows: a run working, or one that failed since the list was last opened. */
  attention(): "working" | "failed" | null {
    if (
      this.db
        .prepare("SELECT 1 FROM schedule_runs WHERE state IN ('working','waiting') LIMIT 1")
        .get()
    )
      return "working";
    const seen = (
      this.db.prepare("SELECT value FROM settings WHERE key='schedulesSeenAt'").get() as
        | Row
        | undefined
    )?.value;
    const since = parse(seen) ?? "";
    return this.db
      .prepare(
        "SELECT 1 FROM schedule_runs WHERE state='failed' AND coalesce(ended_at,due_at)>? LIMIT 1",
      )
      .get(since)
      ? "failed"
      : null;
  }

  /** The address of the Gmail sign-in JAI had before accounts could be several, recorded once; an email trigger with no account reads it. */
  legacyEmailAccount(): string | null {
    const value = parse(
      (
        this.db.prepare("SELECT value FROM settings WHERE key='legacyEmailAccount'").get() as
          | Row
          | undefined
      )?.value,
    );
    return typeof value === "string" && value ? value : null;
  }

  /** Records the legacy address if none is recorded, and returns the one that is: a second, different address doesn't replace it. */
  setLegacyEmailAccount(address: string): string {
    const clean = String(address).trim().toLowerCase();
    if (!clean || !clean.includes("@") || /\s/.test(clean))
      throw new Error("The legacy account is an address like name@example.com.");
    this.db
      .prepare(
        "INSERT INTO settings(key,value) VALUES('legacyEmailAccount',?) ON CONFLICT(key) DO NOTHING",
      )
      .run(JSON.stringify(clean));
    return this.legacyEmailAccount() ?? clean;
  }

  markSeen() {
    this.db
      .prepare(
        "INSERT INTO settings(key,value) VALUES('schedulesSeenAt',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(this.now().toISOString()));
    this.changed(null, "seen");
  }

  /**
   * Whether JAI opens at login, as the person chose it in Settings > Permissions; null until they choose, when it follows whether a
   * schedule is on.
   */
  openAtLogin(): boolean | null {
    const value = parse(
      (
        this.db.prepare("SELECT value FROM settings WHERE key='openAtLogin'").get() as
          | Row
          | undefined
      )?.value,
    );
    return typeof value === "boolean" ? value : null;
  }

  setOpenAtLogin(open: boolean) {
    this.db
      .prepare(
        "INSERT INTO settings(key,value) VALUES('openAtLogin',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(JSON.stringify(open === true));
  }

  /** What JAI wants of the login item now: the person's choice, or, before they choose, whether any schedule is on. */
  wantsLogin(): boolean {
    return this.openAtLogin() ?? this.list().some((s) => s.enabled);
  }

  /** Writes a new schedule; inside a transaction when an agent's card saves it. */
  insert(input: ScheduleInput, by: string | null = null): string {
    const id = randomUUID(),
      at = this.now().toISOString();
    this.db
      .prepare(
        "INSERT INTO schedules(id,name,task,trigger,route,effort,folder,wake,enabled,made_by,changed_by,checked_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)",
      )
      .run(
        id,
        input.name,
        input.task,
        JSON.stringify(input.trigger),
        input.route ?? "automatic",
        input.effort ?? null,
        input.folder ?? null,
        input.wake ? 1 : 0,
        input.enabled === false ? 0 : 1,
        by,
        at,
        at,
        at,
      );
    return id;
  }

  private current(id: string): ScheduleInput & { row: Row } {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id=?").get(id) as Row | undefined;
    if (!row) throw new Error("Schedule not found.");
    return {
      row,
      name: row.name,
      task: row.task,
      trigger: parse(row.trigger),
      route: row.route,
      effort: row.effort,
      folder: row.folder,
      wake: Boolean(row.wake),
      enabled: Boolean(row.enabled),
    };
  }

  private write(id: string, input: ScheduleInput, by: string | null) {
    const { row } = this.current(id);
    const at = this.now().toISOString();
    // A new trigger, or a schedule switched back on, starts counting now: nothing it would have done before is due.
    const restart =
      row.trigger !== JSON.stringify(input.trigger) || (!row.enabled && input.enabled);
    this.db
      .prepare(
        `UPDATE schedules SET name=?,task=?,trigger=?,route=?,effort=?,folder=?,wake=?,enabled=?,updated_at=?${by ? ",changed_by=?" : ""}${restart ? ",checked_at=?" : ""} WHERE id=?`,
      )
      .run(
        ...([
          input.name,
          input.task,
          JSON.stringify(input.trigger),
          input.route ?? "automatic",
          input.effort ?? null,
          input.folder ?? null,
          input.wake ? 1 : 0,
          input.enabled === false ? 0 : 1,
          at,
          ...(by ? [by] : []),
          ...(restart ? [at] : []),
          id,
        ] as (string | number | null)[]),
      );
  }

  create(input: unknown): Schedule {
    const clean = cleanScheduleInput(input);
    const id = this.insert(clean);
    this.changed(id, "created");
    return this.get(id).schedule;
  }

  update(id: string, patch: unknown): Schedule {
    const { row: _row, ...base } = this.current(id);
    const clean = cleanScheduleInput(patch, base);
    this.write(id, clean, null);
    this.changed(id, "updated");
    return this.get(id).schedule;
  }

  setEnabled(id: string, enabled: boolean): Schedule {
    const { row: _row, ...base } = this.current(id);
    this.write(id, { ...base, enabled: Boolean(enabled) }, null);
    this.changed(id, "updated");
    return this.get(id).schedule;
  }

  /** Deletes a schedule and the chats of its runs, after stopping one that works. */
  async remove(id: string): Promise<void> {
    this.current(id);
    const chats = this.chatsOf(id);
    this.db.prepare("DELETE FROM schedule_runs WHERE schedule_id=?").run(id);
    this.db.prepare("DELETE FROM schedules WHERE id=?").run(id);
    this.changed(id, "deleted");
    await this.removeChats(chats);
  }

  /**
   * Deletes one run and its chat (docs/design/schedule-detail.md). A run that works or waits is stopped first, never deleted: its row
   * is what the run's end is written to.
   */
  async removeRun(runId: string): Promise<void> {
    const run = this.db
      .prepare(
        "SELECT schedule_id AS scheduleId, chat_id AS chatId, state FROM schedule_runs WHERE id=?",
      )
      .get(runId) as Row | undefined;
    if (!run) throw new Error("Run not found.");
    if (OPEN_STATES.includes(run.state)) throw new Error("Stop the run first.");
    // The chat first: a failure leaves the run in the list to delete again, not a chat nothing shows. A chat already gone is no failure.
    if (run.chatId)
      await this.engine.deleteChat(String(run.chatId)).catch((error: unknown) => {
        if (!/not found/i.test(String((error as Error)?.message))) throw error;
      });
    this.db.prepare("DELETE FROM schedule_runs WHERE id=?").run(runId);
    this.changed(String(run.scheduleId), "runs");
  }

  /** The chats a schedule's deletion takes: its runs' and its own. */
  private chatsOf(scheduleId: string): string[] {
    const runs = (
      this.db
        .prepare(
          "SELECT chat_id AS chatId FROM schedule_runs WHERE schedule_id=? AND chat_id IS NOT NULL",
        )
        .all(scheduleId) as Row[]
    ).map((r) => String(r.chatId));
    const own = (
      this.db.prepare("SELECT chat_id AS chatId FROM schedules WHERE id=?").get(scheduleId) as
        | Row
        | undefined
    )?.chatId;
    return own ? [...runs, String(own)] : runs;
  }

  // ---- A schedule's own chat (docs/design/schedule-chat.md): beside its page, about its runs; it changes the schedule through cards.

  /** The schedule's chat, made the first time it is asked for (or again, if it was deleted). */
  chatOf(scheduleId: string): string {
    const { row } = this.current(scheduleId);
    if (row.chat_id && this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(row.chat_id))
      return String(row.chat_id);
    const chatId = this.engine.createScheduleChat(scheduleId, String(row.name), "automatic", null);
    this.db.prepare("UPDATE schedules SET chat_id=? WHERE id=?").run(chatId, scheduleId);
    return chatId;
  }

  /** The schedule a chat is the own chat of, or null: a run's chat, or any other chat, is not one. */
  scheduleOfChat(chatId: string): string | null {
    const row = this.db.prepare("SELECT id FROM schedules WHERE chat_id=?").get(chatId) as
      | Row
      | undefined;
    return row ? String(row.id) : null;
  }

  /** Whether a chat is one of a schedule's runs. */
  isRunOf(scheduleId: string, chatId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND chat_id=?")
        .get(scheduleId, chatId),
    );
  }

  /** What schedule_runs returns to a model: a schedule's runs, newest first. A run's chat is read with chat_read. */
  runsForModel(scheduleId: string, limit = 20) {
    const zone = zoneOf(this.current(scheduleId).trigger);
    const rows = this.db
      .prepare(
        "SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY due_at DESC, rowid DESC LIMIT ?",
      )
      .all(scheduleId, Math.max(1, Math.min(100, Math.floor(limit)))) as Row[];
    return rows.map((row) => {
      const run = this.runOf(row)!;
      const seconds =
        run.startedAt && run.endedAt
          ? Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000)
          : null;
      return {
        id: run.id,
        state: run.state,
        cause: run.cause,
        // Wall time with the offset, in the schedule's zone (the Mac's unless it has one), so a run named [Thu 09:00] is its 09:00. The
        // app reads runs from get(), in UTC.
        due: localStamp(new Date(run.dueAt), zone),
        started: run.startedAt ? localStamp(new Date(run.startedAt), zone) : null,
        ended: run.endedAt ? localStamp(new Date(run.endedAt), zone) : null,
        seconds,
        reason: run.reason,
        ...(run.email ? { email: run.email } : {}),
        chatId: run.chatId,
        ...(run.chatId ? { link: `jai:chat/${run.chatId}` } : {}),
      };
    });
  }

  private async removeChats(chats: string[]) {
    for (const chatId of chats)
      await this.engine.deleteChat(chatId).catch((error: unknown) => {
        if (!/not found/i.test(String((error as Error)?.message))) console.error(error);
      });
  }

  /** Stops a run that is working: its chat's reply. */
  stopRun(runId: string): boolean {
    const run = this.db
      .prepare("SELECT chat_id AS chatId,state FROM schedule_runs WHERE id=?")
      .get(runId) as Row | undefined;
    if (!run?.chatId || !OPEN_STATES.includes(run.state)) return false;
    const reply = (this.engine as unknown as { runs: Map<string, { replyId?: string }> }).runs.get(
      run.chatId,
    )?.replyId;
    if (reply) return this.engine.stopReply(run.chatId, reply);
    // A run waiting for JAI to resume its turn: Stop takes the plan back and ends it.
    if (!this.resumePending(run.chatId)) return false;
    // A note the sweep already queued goes too, so the run's task does not run after its Stop.
    this.db
      .prepare(
        "UPDATE events SET cancelled_at=? WHERE chat_id=? AND kind='continue' AND claimed_at IS NULL AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .run(this.now().toISOString(), run.chatId);
    this.db
      .prepare(
        "UPDATE messages SET metrics=json_remove(metrics,'$.resume') WHERE id=(SELECT id FROM messages WHERE chat_id=? ORDER BY coalesce(seq,rowid*1000000) DESC LIMIT 1)",
      )
      .run(run.chatId);
    this.end(String(run.chatId), "stopped", null);
    return true;
  }

  /**
   * What is due since the last check: the latest due time runs (late, with the reason, if it is more than two minutes late), and the
   * earlier ones are Missed. A fire while a run of the same schedule works is Missed too.
   */
  check(): void {
    if (this.checking) return;
    this.checking = true;
    try {
      const now = this.now();
      for (const row of this.db.prepare("SELECT * FROM schedules WHERE enabled=1").all() as Row[]) {
        const trigger = parse(row.trigger) as ScheduleTriggerInput;
        if (trigger?.kind !== "time" && trigger?.kind !== "once") continue;
        const from = new Date(row.checked_at);
        let times: Date[] = [];
        let earlier = 0;
        if (trigger.kind === "time") {
          try {
            ({ times, earlier } = dueTimes(
              trigger.cron,
              from,
              now,
              MISSED_ROWS + 1,
              trigger.timeZone,
            ));
          } catch {
            continue;
          }
        } else {
          const at = new Date(trigger.at);
          if (at > from && at <= now) times = [at];
        }
        this.db
          .prepare("UPDATE schedules SET checked_at=? WHERE id=?")
          .run(now.toISOString(), row.id);
        if (!times.length) continue;
        const latest = times.at(-1)!;
        times
          .slice(0, -1)
          .forEach((at, i) =>
            this.missed(
              row.id,
              at,
              i === 0 && earlier
                ? `${MISSED_REASON} ${earlier} earlier missed runs aren't listed.`
                : MISSED_REASON,
            ),
          );
        const late = now.getTime() - latest.getTime();
        this.start(row.id, "time", latest, {
          reason:
            late > LATE_MS
              ? `Ran ${lateBy(late)} late: JAI wasn't running or the Mac was asleep.`
              : null,
        });
      }
    } finally {
      this.checking = false;
    }
  }

  private missed(
    scheduleId: string,
    at: Date,
    reason: string,
    cause: RunCause = "time",
    email: { meta: ScheduleRun["email"]; data?: string } | null = null,
  ) {
    this.db
      .prepare(
        "INSERT INTO schedule_runs(id,schedule_id,chat_id,state,cause,due_at,started_at,ended_at,reason,email,email_data,created_at) VALUES(?,?,NULL,'missed',?,?,NULL,NULL,?,?,?,?)",
      )
      .run(
        randomUUID(),
        scheduleId,
        cause,
        at.toISOString(),
        reason,
        email?.meta ? JSON.stringify(email.meta) : null,
        email?.data ?? null,
        this.now().toISOString(),
      );
    this.changed(scheduleId, "runs");
  }

  /**
   * Run Now, or Run Again of a run (`again`): an email run is run again with its email. On an email schedule the host passes the latest matching `email` (docs/design/run-now-email.md), so the run has what an
   * arriving email would give it; Run Again repeats its own run's email instead.
   */
  runNow(
    id: string,
    again: boolean | string = false,
    email?: { from: string; subject: string; date?: string; data: string },
  ): ScheduleRun {
    this.current(id);
    const before =
      typeof again === "string"
        ? (this.db
            .prepare(
              "SELECT email,email_data AS data FROM schedule_runs WHERE id=? AND schedule_id=?",
            )
            .get(again, id) as Row | undefined)
        : undefined;
    const run = this.start(
      id,
      again ? "again" : "now",
      this.now(),
      before?.email && before.data
        ? { email: parse(before.email), data: String(before.data) }
        : email && !again
          ? {
              email: {
                from: email.from,
                subject: email.subject,
                ...(email.date ? { date: email.date } : {}),
              },
              data: email.data,
            }
          : {},
    );
    if (!run)
      throw new Error("A run of this schedule is still working. Wait for it to end, or stop it.");
    return run;
  }

  /** An email the host matched to this schedule. `data` is the email as the run's message shows it (untrusted, fenced). */
  fireEmail(
    id: string,
    email: { from: string; subject: string; date?: string; data: string },
  ): ScheduleRun | null {
    const { row, trigger } = this.current(id);
    if (!row.enabled || trigger.kind !== "email") return null;
    // Mail from before the schedule was made, switched on or pointed at other mail never starts it.
    const received = Date.parse(email.date ?? "");
    if (Number.isFinite(received) && received < Date.parse(row.checked_at)) return null;
    return this.start(id, "email", this.now(), {
      email: {
        from: email.from,
        subject: email.subject,
        ...(email.date ? { date: email.date } : {}),
      },
      data: email.data,
    });
  }

  /** Times the Mac should wake: each switched-on time schedule that wakes, soonest first, at most `limit`, within a year. */
  wakeTimes(limit = 64): Date[] {
    const now = this.now();
    // A minute early, so the Mac is awake when the run is due.
    return this.wakeRuns(limit).map(
      (t) => new Date(Math.max(now.getTime() + 5_000, t.getTime() - 60_000)),
    );
  }

  /** When the next run of a schedule that wakes the Mac is due, or null for none. */
  nextWakeRun(): Date | null {
    return this.wakeRuns(1)[0] ?? null;
  }

  private wakeRuns(limit: number): Date[] {
    const now = this.now();
    const until = now.getTime() + 366 * 864e5;
    const times: Date[] = [];
    for (const row of this.db
      .prepare("SELECT * FROM schedules WHERE enabled=1 AND wake=1")
      .all() as Row[]) {
      const trigger = parse(row.trigger) as ScheduleTriggerInput;
      if (trigger?.kind === "time") {
        try {
          times.push(...nextTimes(trigger.cron, now, limit, trigger.timeZone));
        } catch {}
      } else if (trigger?.kind === "once") {
        const at = new Date(trigger.at);
        if (at > now) times.push(at);
      }
    }
    return times
      .filter((t) => t.getTime() <= until)
      .sort((a, b) => a.getTime() - b.getTime())
      .slice(0, limit);
  }

  private start(
    scheduleId: string,
    cause: RunCause,
    dueAt: Date,
    {
      reason = null,
      email = null,
      data,
    }: { reason?: string | null; email?: ScheduleRun["email"]; data?: string },
  ): ScheduleRun | null {
    const { row } = this.current(scheduleId);
    // Emails that come together (after a sleep, a loose filter) run a few at a time; the rest are Missed with their email, for Run Again.
    // Each source has its share, so merging three schedules into one schedule with three sources keeps what the three had.
    const trigger = parse(row.trigger) as ScheduleTriggerInput | null;
    const limit = EMAIL_RUNS * (trigger?.kind === "email" ? emailSources(trigger).length : 1);
    if (
      cause === "email" &&
      Number(
        (
          this.db
            .prepare(
              "SELECT count(*) AS n FROM schedule_runs WHERE schedule_id=? AND state='working'",
            )
            .get(scheduleId) as Row
        ).n,
      ) >= limit
    ) {
      this.missed(
        scheduleId,
        dueAt,
        `${limit} runs of this schedule were working. Run Again sends this email.`,
        cause,
        { meta: email, data },
      );
      return null;
    }
    // One run at a time, so a slow run isn't overtaken by its next one. Each email has its own run, and a run that waits on the user
    // holds nothing up.
    if (
      cause !== "email" &&
      this.db
        .prepare("SELECT 1 FROM schedule_runs WHERE schedule_id=? AND state='working'")
        .get(scheduleId)
    ) {
      if (cause === "now" || cause === "again") return null;
      this.missed(scheduleId, dueAt, "The run before was still working.", cause);
      return null;
    }
    const runId = randomUUID(),
      at = this.now();
    const day = at
      .toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })
      .replace(",", "");
    const title = `${row.name} · ${day} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    const chatId = this.engine.createScheduleChat(scheduleId, title, row.route, row.effort);
    this.db
      .prepare(
        "INSERT INTO schedule_runs(id,schedule_id,chat_id,state,cause,due_at,started_at,ended_at,reason,email,email_data,created_at) VALUES(?,?,?,'working',?,?,?,NULL,?,?,?,?)",
      )
      .run(
        runId,
        scheduleId,
        chatId,
        cause,
        dueAt.toISOString(),
        at.toISOString(),
        reason,
        email ? JSON.stringify(email) : null,
        email && data ? data : null,
        at.toISOString(),
      );
    this.changed(scheduleId, "runs");
    const text = data ? `${row.task}\n\n${data}` : row.task;
    this.starting.add(chatId);
    void (async () => {
      if (row.folder) await this.engine.setChatWorkspace(chatId, row.folder);
      await this.engine.send(chatId, text, row.route || "automatic");
    })().catch((error: unknown) => {
      // A turn that ended reported itself through `turn`; this is a run that never began, or one the engine refused. A turn JAI
      // resumes by itself (a limit or a temporary failure) is still the run's: it stays running.
      this.starting.delete(chatId);
      if (this.resumePending(chatId)) return;
      const message = String((error as Error)?.message ?? error);
      this.end(
        chatId,
        message === "Stopped." ? "stopped" : "failed",
        message === "Stopped." ? null : message,
      );
    });
    return this.runOf(this.db.prepare("SELECT * FROM schedule_runs WHERE id=?").get(runId) as Row);
  }

  /** JAI stopped waiting to resume the run chat's stopped turn (no route came free in time): the run fails with why. */
  stoppedWaiting(chatId: string, why: string) {
    this.end(chatId, "failed", why);
  }

  /** Whether JAI will resume the run chat's stopped turn by itself: its newest message is a failed reply with a resume planned. */
  private resumePending(chatId: string) {
    return Boolean(
      (
        this.db
          .prepare(
            "SELECT json_extract(metrics,'$.resume.at') AS at FROM messages WHERE chat_id=? ORDER BY coalesce(seq,rowid*1000000) DESC LIMIT 1",
          )
          .get(chatId) as Row | undefined
      )?.at,
    );
  }

  private end(chatId: string, state: RunState, reason: string | null) {
    const run = this.db
      .prepare(
        "SELECT id,schedule_id AS scheduleId,reason FROM schedule_runs WHERE chat_id=? AND state IN ('working','waiting')",
      )
      .get(chatId) as Row | undefined;
    if (!run) return;
    // A late run keeps why it was late unless it ended with a reason of its own; "waiting" goes when it stops waiting.
    const kept = /^Ran .+ late: /.test(String(run.reason ?? "")) ? run.reason : null;
    this.db.prepare("UPDATE schedule_runs SET state=?,ended_at=?,reason=? WHERE id=?").run(
      state,
      state === "waiting" ? null : this.now().toISOString(),
      // Waiting says so by its icon; a late run keeps saying why it was late.
      state === "waiting" ? (kept ?? reason) : (reason ?? kept),
      run.id,
    );
    this.changed(run.scheduleId, "runs");
    this.engine.emit("scheduleRun", { scheduleId: run.scheduleId, runId: run.id, chatId, state });
  }

  private turnEnded({
    chatId,
    messageId,
    more,
    outcome,
  }: {
    chatId: string;
    messageId: string;
    more?: boolean;
    outcome?: string;
  }) {
    if (more) return;
    // Its schedule was deleted from it: the chat goes once the answer's turn is over (unless that deletion was rolled back).
    if (this.orphaned.delete(chatId) && !this.scheduleOfChat(chatId)) {
      queueMicrotask(() => void this.removeChats([chatId]));
      return;
    }
    const run = this.db
      .prepare(
        "SELECT state,schedule_id AS scheduleId FROM schedule_runs WHERE chat_id=? AND state IN ('working','waiting')",
      )
      .get(chatId) as Row | undefined;
    if (!run) return;
    this.starting.delete(chatId);
    if (outcome === "complete") {
      const asking = this.db
        .prepare("SELECT 1 FROM decisions WHERE chat_id=? AND state='open'")
        .get(chatId);
      this.end(
        chatId,
        asking ? "waiting" : "done",
        asking ? "Waiting for your answer in its chat." : null,
      );
    } else if (outcome === "stopped") this.end(chatId, "stopped", null);
    else {
      const reply = this.db
        .prepare(
          "SELECT error,json_extract(metrics,'$.resume.at') AS resumeAt,json_extract(metrics,'$.endCause') AS endCause FROM messages WHERE id=?",
        )
        .get(messageId) as Row | undefined;
      // JAI resumes the run's turn by itself (a limit or a temporary failure): the run is still running, and says what it waits for.
      if (reply?.resumeAt) {
        this.db
          .prepare(
            "UPDATE schedule_runs SET reason=? WHERE chat_id=? AND state IN ('working','waiting')",
          )
          .run(String(reply.error ?? "").trim() || "Waiting to try again.", chatId);
        this.changed(
          String(
            (
              this.db
                .prepare("SELECT schedule_id AS s FROM schedule_runs WHERE chat_id=?")
                .get(chatId) as Row
            ).s,
          ),
          "runs",
        );
        return;
      }
      if (reply?.endCause === "model_selection") {
        const schedule = this.db
          .prepare("SELECT route,enabled FROM schedules WHERE id=?")
          .get(run.scheduleId) as Row | undefined;
        if (schedule?.enabled && schedule.route === "automatic")
          this.setEnabled(String(run.scheduleId), false);
      }
      this.end(chatId, "failed", reply?.error ? String(reply.error) : "The reply failed.");
    }
  }

  // ---- An agent's card: create, change or delete, saved only on the user's click.

  /**
   * Opens a card in the agent's message: a proposal and a question bound to the tool call, written in one transaction with the call's
   * receipt. The change is made when the user picks Save (or Delete) on the card, in `decided`.
   */
  propose({
    chatId,
    toolCallId,
    action,
    input,
  }: {
    chatId: string;
    toolCallId: string | null;
    action: "create" | "change" | "delete";
    input: Record<string, unknown>;
  }) {
    let payload: ScheduleInput;
    let scheduleId: string | null = null;
    // A change keeps what it changes, and is put on the schedule as it is when the user saves, so an edit made meanwhile stays.
    let changes: Record<string, unknown> | null = null;
    // A change keeps the schedule as it was too, for the card's "was" (the schedule holds the new values once it is saved).
    let before: ScheduleInput | null = null;
    if (action === "create") payload = cleanScheduleInput(input);
    else {
      scheduleId = String(input.id ?? "");
      const { row: _row, ...base } = this.current(scheduleId);
      const { id: _id, ...patch } = input;
      payload = action === "delete" ? base : cleanScheduleInput(patch, base);
      if (action === "change") {
        // Sources keep the accounts the card shows: left out in the patch, they are inherited from the schedule as it is now, and that
        // could differ when the user saves.
        changes =
          patch.trigger !== undefined && payload.trigger.kind === "email" && payload.trigger.sources
            ? { ...patch, trigger: payload.trigger }
            : patch;
        before = base;
      }
    }
    const [yes, no] =
      action === "create"
        ? [SCHEDULE_SAVE, SCHEDULE_DONT_SAVE]
        : action === "change"
          ? [SCHEDULE_SAVE_CHANGE, SCHEDULE_DONT_SAVE]
          : [SCHEDULE_DELETE, SCHEDULE_KEEP];
    const question =
      action === "create"
        ? `Save the schedule “${payload.name}”?`
        : action === "change"
          ? `Save the change to “${payload.name}”?`
          : `Delete the schedule “${payload.name}” and its runs?`;
    const now = this.now();
    const proposalId = randomUUID(),
      decisionId = randomUUID(),
      at = now.toISOString();
    // When it would run, in its own zone (the Mac's unless it has one), so the model can check the times it wrote and tell the user.
    // timeZone and now are the Mac's.
    const runs = action === "delete" ? null : upcoming(payload, now, 3);
    const result = {
      proposalId,
      state: "waiting",
      note: `A card in your message asks the user (${yes} or ${no}). End your turn; their answer comes as their next message. Nothing is saved until they pick ${yes}.`,
      timeZone: localZone(),
      now: localStamp(now),
      ...(runs ? { runs } : {}),
    };
    (this.engine as unknown as { transaction(fn: () => void): void }).transaction(() => {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM chats WHERE id=? AND role='chat' AND (schedule_id IS NULL OR id IN (SELECT chat_id FROM schedules WHERE chat_id IS NOT NULL))",
          )
          .get(chatId)
      )
        throw new Error("Only a chat can ask to save a schedule.");
      const open = this.db
        .prepare("SELECT question FROM decisions WHERE chat_id=? AND state='open'")
        .get(chatId) as Row | undefined;
      if (open)
        throw new Error(
          `A question is already open in this chat: "${open.question}". End your turn and wait for the user's answer.`,
        );
      this.db
        .prepare(
          "INSERT INTO decisions(id,chat_id,tool_call_id,question,options,recommended,state,created_at) VALUES(?,?,?,?,?,0,'open',?)",
        )
        .run(decisionId, chatId, toolCallId, question, JSON.stringify([yes, no]), at);
      this.db
        .prepare(
          "INSERT INTO schedule_proposals(id,chat_id,tool_call_id,decision_id,action,schedule_id,payload,state,created_at) VALUES(?,?,?,?,?,?,?,'asking',?)",
        )
        .run(
          proposalId,
          chatId,
          toolCallId,
          decisionId,
          action,
          scheduleId,
          JSON.stringify({
            ...payload,
            ...(changes ? { changes } : {}),
            ...(before ? { before } : {}),
          }),
          at,
        );
      if (toolCallId)
        this.db
          .prepare("UPDATE tool_calls SET status='complete',result=?,finished_at=? WHERE id=?")
          .run(JSON.stringify(result), at, toolCallId);
    });
    this.engine.emitChange(chatId, "decision");
    return result;
  }

  /**
   * A card's question was answered (inside the engine's transaction that records the answer). Only a click on its first option saves:
   * a typed answer, or the other option, leaves the schedule as it was.
   */
  decided(decisionId: string, answer: string, picked: boolean): void {
    const proposal = this.db
      .prepare("SELECT * FROM schedule_proposals WHERE decision_id=? AND state='asking'")
      .get(decisionId) as Row | undefined;
    if (!proposal) return;
    const options = parse(
      (
        this.db.prepare("SELECT options FROM decisions WHERE id=?").get(decisionId) as
          | Row
          | undefined
      )?.options,
    ) as string[] | null;
    const at = this.now().toISOString();
    if (!picked || !options || answer !== options[0]) {
      this.db
        .prepare("UPDATE schedule_proposals SET state='declined',closed_at=? WHERE id=?")
        .run(at, proposal.id);
      return;
    }
    const payload = parse(proposal.payload) as ScheduleInput;
    let scheduleId: string | null = proposal.schedule_id;
    let removed: string[] = [];
    if (proposal.action === "create") {
      if (payload.wake) {
        this.db
          .prepare("UPDATE schedule_proposals SET state='declined',closed_at=? WHERE id=?")
          .run(at, proposal.id);
        return;
      }
      scheduleId = this.insert(payload, proposal.chat_id);
    } else if (proposal.action === "change") {
      if (!this.db.prepare("SELECT 1 FROM schedules WHERE id=?").get(scheduleId)) {
        this.db
          .prepare("UPDATE schedule_proposals SET state='declined',closed_at=? WHERE id=?")
          .run(at, proposal.id);
        return;
      }
      const { row: _row, ...base } = this.current(scheduleId!);
      let merged: ScheduleInput;
      try {
        merged = cleanScheduleInput((payload as { changes?: unknown }).changes ?? payload, base);
        if (merged.wake && !base.wake) throw new Error("Automatic system wake is coming soon.");
      } catch {
        this.db
          .prepare("UPDATE schedule_proposals SET state='declined',closed_at=? WHERE id=?")
          .run(at, proposal.id);
        return;
      }
      this.write(scheduleId!, merged, proposal.chat_id);
    } else {
      removed = this.chatsOf(scheduleId!);
      // Deleted from its own chat: that chat's answer turn is about to start, so the chat goes when it ends.
      if (removed.includes(proposal.chat_id)) {
        removed = removed.filter((id) => id !== proposal.chat_id);
        this.orphaned.add(String(proposal.chat_id));
      }
      this.db.prepare("DELETE FROM schedule_runs WHERE schedule_id=?").run(scheduleId);
      this.db.prepare("DELETE FROM schedules WHERE id=?").run(scheduleId);
    }
    this.db
      .prepare("UPDATE schedule_proposals SET state='saved',schedule_id=?,closed_at=? WHERE id=?")
      .run(scheduleId, at, proposal.id);
    // After the answer's transaction: the list changes, and a deleted schedule's run chats go.
    queueMicrotask(() => {
      this.changed(
        scheduleId,
        proposal.action === "delete"
          ? "deleted"
          : proposal.action === "create"
            ? "created"
            : "updated",
      );
      if (removed.length) void this.removeChats(removed);
    });
  }

  /** Whether an open question is a schedule card's, so the app draws the card in the message, not the question card. */
  isCardQuestion(decisionId: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM schedule_proposals WHERE decision_id=?").get(decisionId),
    );
  }

  /** The cards of a chat's tool calls, by tool call id, for the transcript. */
  cards(chatId: string): Map<string, ScheduleCard> {
    const out = new Map<string, ScheduleCard>();
    for (const row of this.db
      .prepare(
        "SELECT p.*, d.state AS decisionState FROM schedule_proposals p LEFT JOIN decisions d ON d.id=p.decision_id WHERE p.chat_id=? AND p.tool_call_id IS NOT NULL",
      )
      .all(chatId) as Row[]) {
      const payload = parse(row.payload) as ScheduleInput;
      // Cards made before a change kept its "was" have no rows of changes.
      const before = (parse(row.payload) as { before?: ScheduleInput } | null)?.before;
      const state: ScheduleCard["state"] =
        row.state === "saved"
          ? "done"
          : row.state === "asking" && row.decisionState === "open"
            ? "asking"
            : "declined";
      out.set(String(row.tool_call_id), {
        proposalId: row.id,
        decisionId: row.decision_id,
        action: row.action,
        state,
        scheduleId: row.schedule_id ?? null,
        name: payload.name,
        words: triggerWords(payload.trigger),
        task: payload.task,
        route: payload.route ?? "automatic",
        folder: payload.folder ?? null,
        wake: Boolean(payload.wake),
        enabled: payload.enabled !== false,
        ...(row.action === "change" && before ? { changes: changedFields(before, payload) } : {}),
      });
    }
    return out;
  }

  /** What schedule_list returns to a model. */
  forModel() {
    return this.list().map((s) => ({
      id: s.id,
      name: s.name,
      // A once trigger's time as wall time in its zone with the offset, like next: it parses back, so schedule_change takes it as it is.
      trigger:
        s.trigger.kind === "once"
          ? { ...s.trigger, at: localStamp(new Date(s.trigger.at), s.trigger.timeZone) }
          : s.trigger,
      when: s.words,
      enabled: s.enabled,
      message: s.task,
      model: s.route,
      effort: s.effort,
      folder: s.folder,
      wake: s.wake,
      // Wall time in the zone the cron is read in, with its offset: a bare UTC time would be told to the user hours off.
      next: s.next ? localStamp(new Date(s.next), zoneOf(s.trigger)) : null,
      last: s.last
        ? {
            state: s.last.state,
            at: localStamp(new Date(s.last.startedAt ?? s.last.dueAt), zoneOf(s.trigger)),
            reason: s.last.reason,
          }
        : null,
    }));
  }
}
