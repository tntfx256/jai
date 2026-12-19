// The Planner's writes (docs/planner-plan.md, part 4): one event or todo made, changed, removed or answered, and Undo. Every change or
// removal reads the single item fresh, checks the no-send guards on what that read says (never on the cache or on what a caller says),
// and writes under the version it read (`If-Match`). Nothing here names a guest: there is no field for one, and the request wrapper
// (provider-request.ts) refuses a body that has one.
import { chooseAccount, type Block, type Provider } from "./account-defaults.ts";
import { REMINDERS_ACCOUNT } from "./reminders-types.ts";
import { AccountReconnectError } from "./account-session.ts";
import type { AccountView } from "./google.ts";
import {
  googleCalendars,
  googleEvent,
  keyFor,
  microsoftCalendars,
  microsoftEvent,
  googleTodo,
  microsoftTodo,
  signatureOf,
  overdueSignature,
  MAX_TODO_PAGES,
  notesOf,
  MARKUP,
  dueDay,
  emptyPage,
  oneLine,
  type CalendarInfo,
  type EventRow,
  type Json,
  type TodoRow,
} from "./planner-sources.ts";
import {
  addDays,
  clockAt,
  dayOf,
  daysBetween,
  instantOf,
  isDay,
  today,
} from "@jai/engine/zoned-time";
import type {
  AccountDefaults,
  PlannerChange,
  PlannerEventFields,
  PlannerOp,
  PlannerTodoFields,
} from "@jai/plugin-api/contracts";

export type EditableEvent = {
  key: string;
  title: string;
  place: string;
  notes: string;
  /** Set when the notes can't be edited here: where they are edited. */
  notesLocked?: string;
  allDay: boolean;
  date: string;
  lastDate: string;
  start: string;
  end: string;
  account: string;
  calendar: string;
  calendarId: string;
  recurring: boolean;
};
export type WriteChoice = {
  /** A calendar's id, which its own colour is kept under. */
  id?: string;
  account: string;
  provider: Provider;
  name: string;
  primary: boolean;
  /** What a form picks before the person does: the main calendar or list of the account a nameless call would take. */
  preselect?: true;
  /** It is the default: more than one account could have been picked. */
  byDefault?: true;
};
export type WriteChoices = {
  calendars: WriteChoice[];
  lists: WriteChoice[];
  /** Why nothing is preselected: the default can't be offered, and no other is picked in its place. */
  unavailable?: { calendar?: string; tasks?: string };
};

type Method = "GET" | "POST" | "PATCH" | "DELETE";
/** A request as one account. */
export type Send = (
  method: Method,
  url: string,
  options?: { body?: unknown; ifMatch?: string; signal?: AbortSignal; zone?: string },
) => Promise<{ status: number; body: any }>;

export interface WriteHost {
  views(account?: string): Promise<AccountView[]>;
  /** The stored defaults, settled over these accounts (account-defaults.ts). */
  defaults(views: AccountView[]): Promise<AccountDefaults>;
  send(view: AccountView): Send;
  /** What a read gave under this key, if anything did. */
  find(key: string): EventRow | TodoRow | null;
  /** The account's cached reads are old now, and the cards draw again. */
  wrote(accountId: string): void;
  /** A todo Undo accepted by the provider. Partial Undo includes only confirmed copies. */
  todoUndone?(change: PlannerChange): void;
  zone(): string;
  now(): number;
  /** A pause before asking a provider again. */
  sleep(ms: number): Promise<void>;
}

export interface WriteOptions {
  /** Check and describe the change, and send nothing: what a card asks about. */
  dry?: boolean;
  /** The change a card asked about: it is made only if the item is as the card showed it. */
  expect?: PlannerChange;
  /** Called with the change, state "sending", just before the request leaves; throwing keeps it from leaving. */
  sending?: (change: PlannerChange) => void;
  /**
   * A group of copies only: called after each one is confirmed, with the change as far as it has got (state "sending", `copies` those
   * confirmed, `of` all there are), so a quit in the middle keeps their Undo.
   */
  progress?: (change: PlannerChange) => void;
  /** Stop: no further copy of a group is started. One already on its way is still waited for. */
  signal?: AbortSignal;
}

const GCAL = "https://www.googleapis.com/calendar/v3";
const GOOGLE_ANSWER = { accept: "accepted", tentative: "tentative", decline: "declined" } as const;
const GTASKS = "https://tasks.googleapis.com/tasks/v1";
const GRAPH = "https://graph.microsoft.com/v1.0";
const enc = encodeURIComponent;
const TIMEOUT_MS = 20_000;
/** How many copies of a repeating todo are written at once, and how often one is asked again when the provider says to slow down. */
const AT_ONCE = 4;
const RETRIES = 4;
export const NOTES_MAX = 8_000;
const TITLE_MAX = 200;
const PLACE_MAX = 500;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** A change JAI won't make, or the provider didn't: what to say. */
export class WriteRefused extends Error {
  declare state: "refused" | "failed";
  /** The request left and no answer came, so it may have been saved. */
  unsure?: boolean;
  constructor(message: string, state: "refused" | "failed" = "refused") {
    super(message);
    this.name = "WriteRefused";
    this.state = state;
  }
}

/**
 * An event's notes as the editor takes them. Plain text goes to it as it is, so what comes back is what was there. Notes the editor
 * can't give back whole (formatted, or longer than it takes) are shown as text and named with where to edit them instead.
 */
function editorNotes(provider: "google" | "microsoft", type: "text" | "html", raw: string) {
  if (type === "html" && emptyPage(raw)) return { notes: "" };
  const formatted = type === "html" || (provider === "google" && MARKUP.test(raw));
  return formatted || raw.length > NOTES_MAX
    ? {
        notes: notesOf(raw, NOTES_MAX, formatted),
        notesLocked: provider === "google" ? "Google Calendar" : "Outlook",
      }
    : { notes: raw };
}

/** Why an event can't be changed or removed (guard b), from the fresh row; null when it can. */
export function lockedBecause(e: EventRow): string | null {
  if (e.hasOthers) return "Other people are on this event, so JAI doesn’t change it.";
  if (!e.organizer) return "You don’t organize this event, so JAI doesn’t change it.";
  if (e.calendarReadOnly) return "That calendar is read-only here.";
  if (e.special)
    return "This is an out-of-office, focus or other special event, which JAI doesn’t change.";
  return null;
}

export const DEFAULT_SIGNED_OUT =
  "Your default account is signed out. Nothing was added anywhere else.";
/** A new item for an account that is signed out. `signIn`: its card offers to sign in again. */
export function signedOut(message: string) {
  return Object.assign(new WriteRefused(message, "failed"), { signIn: true });
}

/**
 * What a create that failed throws, with its card. One the account's sign-in stopped offers to sign in, and for the default says that
 * nothing went anywhere else.
 */
export function createFailure(error: unknown, sent: boolean, change?: PlannerChange) {
  const out =
    error instanceof AccountReconnectError || Boolean((error as { signIn?: boolean })?.signIn);
  const failure = (
    out && change?.byDefault ? signedOut(DEFAULT_SIGNED_OUT) : writeFailure(error, sent)
  ) as WriteRefused & { change?: PlannerChange };
  if (change)
    failure.change = {
      ...change,
      state: failure.state,
      reason: failure.message,
      ...(out && change.action === "create" ? { signIn: true } : {}),
    };
  return failure;
}

const providerName = (view: AccountView) => (view.provider === "google" ? "Google" : "Microsoft");

export function ok(view: AccountView, status: number) {
  if (status === 200 || status === 201 || status === 204) return;
  if (status === 412)
    throw new WriteRefused("It was changed since it was read, so nothing was done.", "failed");
  if (status === 404 || status === 410)
    throw new WriteRefused("It is not there any more.", "failed");
  if (status === 401 || status === 403)
    throw new WriteRefused(`${providerName(view)} didn’t let JAI change it (${status}).`, "failed");
  throw new WriteRefused(
    `${providerName(view)} didn’t save it (${status}). Nothing changed.`,
    "failed",
  );
}

/** What to say of a write that threw. One that may have arrived says so: it is never sent again by itself. */
export function writeFailure(error: unknown, sent: boolean): WriteRefused {
  if (error instanceof WriteRefused) return error;
  if (error instanceof AccountReconnectError)
    return new WriteRefused("The account is signed out. Nothing changed.", "failed");
  if ((error as Error)?.name === "ProviderRequestRefused")
    return new WriteRefused((error as Error).message, "refused");
  if (!sent) return new WriteRefused("Couldn’t reach the account. Nothing changed.", "failed");
  const unsure = new WriteRefused(
    "The connection failed, so it may or may not have been saved. Check before trying again.",
    "failed",
  );
  unsure.unsure = true;
  return unsure;
}

// ---- Fields ----

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The fields a card reads as dates and times. */
const DATED: Record<string, (value: string) => boolean> = {
  date: isDay,
  lastDate: isDay,
  due: isDay,
  start: (value) => CLOCK.test(value),
  end: (value) => CLOCK.test(value),
};
/** What a create asked, for its card before any of it is checked: a date or a time that isn't one is left out. */
const askedFields = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(([key, value]) => !(key in DATED) || DATED[key](String(value))),
  ) as T & { date?: string; due?: string };

/** An event's fields as wall times in the zone, from its fresh row and the provider's own words. */
function eventFields(
  row: EventRow,
  words: { title: string; place: string; notes: string },
  zone: string,
): Required<Omit<PlannerEventFields, "notes">> & { notes: string } {
  const times = row.allDay
    ? { date: row.firstDay, lastDate: row.lastDay, start: "", end: "" }
    : {
        date: dayOf(row.start, zone),
        lastDate: dayOf(row.end, zone),
        start: clockAt(row.start, zone),
        end: clockAt(row.end, zone),
      };
  return { ...words, allDay: row.allDay, ...times };
}
type FullEvent = ReturnType<typeof eventFields>;

const EMPTY_EVENT: FullEvent = {
  title: "",
  place: "",
  notes: "",
  allDay: false,
  date: "",
  lastDate: "",
  start: "",
  end: "",
};

/** The event as it would be: what was asked over what it is. A moved day or start keeps the length. */
export function mergedEvent(was: FullEvent, ask: PlannerEventFields, zone: string): FullEvent {
  const allDay = ask.allDay ?? was.allDay;
  const title = ask.title === undefined ? was.title : ask.title.trim();
  if (!title || title.length > TITLE_MAX)
    throw new WriteRefused(`A title is 1 to ${TITLE_MAX} characters.`);
  const place = ask.place === undefined ? was.place : ask.place.trim();
  if (ask.place !== undefined && place.length > PLACE_MAX)
    throw new WriteRefused("That place is too long.");
  if (ask.notes !== undefined && ask.notes.length > NOTES_MAX)
    throw new WriteRefused(`Notes are at most ${NOTES_MAX} characters.`);
  const date = ask.date ?? was.date;
  if (!isDay(date)) throw new WriteRefused("Say which day, as YYYY-MM-DD.");
  if (ask.lastDate !== undefined && !isDay(ask.lastDate))
    throw new WriteRefused("The last day is a date as YYYY-MM-DD.");
  for (const clock of [ask.start, ask.end])
    if (clock !== undefined && clock !== "" && !CLOCK.test(clock))
      throw new WriteRefused("A time is HH:MM, from 00:00 to 23:59.");
  const base = { title, place, notes: ask.notes ?? was.notes, allDay, date };
  if (allDay) {
    const length = was.date && was.allDay ? daysBetween(was.date, was.lastDate) : 0;
    const lastDate = ask.lastDate ?? addDays(date, Math.max(0, length));
    if (lastDate < date) throw new WriteRefused("It can’t end before it starts.");
    return { ...base, lastDate, start: "", end: "" };
  }
  const start = ask.start || (was.allDay ? "" : was.start);
  if (!start) throw new WriteRefused("Say what time it starts.");
  const from = instantOf(`${date}T${start}:00`, zone);
  let to: number;
  if (ask.end || ask.lastDate) {
    const end = ask.end || was.end;
    if (!end) throw new WriteRefused("Say what time it ends.");
    const span = was.date && !was.allDay ? daysBetween(was.date, was.lastDate) : 0;
    let lastDate = ask.lastDate ?? addDays(date, span);
    to = instantOf(`${lastDate}T${end}:00`, zone);
    // An end at or before the start with no day given is the next day's: 23:00 to 00:30.
    if (to <= from && !ask.lastDate) {
      lastDate = addDays(date, 1);
      to = instantOf(`${lastDate}T${end}:00`, zone);
    }
    if (to <= from) throw new WriteRefused("It can’t end before it starts.");
  } else {
    const length =
      was.date && !was.allDay
        ? instantOf(`${was.lastDate}T${was.end}:00`, zone) -
          instantOf(`${was.date}T${was.start}:00`, zone)
        : 60 * 60_000;
    to = from + length;
  }
  return { ...base, start, lastDate: dayOf(to, zone), end: clockAt(to, zone) };
}

const TIME_KEYS = ["allDay", "date", "lastDate", "start", "end"] as const;
/** The names whose values differ; the times go together. */
function changedKeys<T extends object>(was: T, now: T): (keyof T)[] {
  const keys = (Object.keys(now) as (keyof T)[]).filter((k) => was[k] !== now[k]);
  if (keys.some((k) => (TIME_KEYS as readonly string[]).includes(k as string)))
    for (const k of TIME_KEYS)
      if (k in now && !keys.includes(k as keyof T)) keys.push(k as keyof T);
  return keys;
}
const pick = <T extends object>(from: T, keys: (keyof T)[]) =>
  Object.fromEntries(keys.map((k) => [k, from[k]])) as Partial<T>;

/** The body that sets these fields of an event, in the provider's shape; `all` is the whole event. */
function eventBody(
  provider: "google" | "microsoft",
  fields: Partial<FullEvent>,
  zone: string,
  notesType: "text" | "html",
  create: boolean,
) {
  const body: Record<string, unknown> = {};
  const timed = fields.allDay === false;
  if (provider === "google") {
    if (fields.title !== undefined) body.summary = fields.title;
    if (fields.place !== undefined) body.location = fields.place;
    if (fields.notes !== undefined) body.description = fields.notes;
    if (fields.date !== undefined) {
      const stamp = (day: string, clock: string) =>
        new Date(instantOf(`${day}T${clock}:00`, zone)).toISOString();
      // A change names the other form as null, so a timed event made all-day (or back) holds one of the two.
      const none = (name: string) => (create ? {} : { [name]: null });
      body.start = timed
        ? { dateTime: stamp(fields.date, fields.start!), timeZone: zone, ...none("date") }
        : { date: fields.date, ...none("dateTime") };
      body.end = timed
        ? { dateTime: stamp(fields.lastDate!, fields.end!), timeZone: zone, ...none("date") }
        : { date: addDays(fields.lastDate!, 1), ...none("dateTime") };
    }
    return body;
  }
  if (fields.title !== undefined) body.subject = fields.title;
  if (fields.place !== undefined) body.location = { displayName: fields.place };
  if (fields.notes !== undefined) body.body = { contentType: notesType, content: fields.notes };
  if (fields.date !== undefined) {
    const utc = (day: string, clock: string) => ({
      dateTime: new Date(instantOf(`${day}T${clock}:00`, zone)).toISOString().slice(0, 19),
      timeZone: "UTC",
    });
    body.isAllDay = !timed;
    body.start = timed
      ? utc(fields.date, fields.start!)
      : { dateTime: `${fields.date}T00:00:00`, timeZone: zone };
    body.end = timed
      ? utc(fields.lastDate!, fields.end!)
      : { dateTime: `${addDays(fields.lastDate!, 1)}T00:00:00`, timeZone: zone };
  }
  return body;
}

type FullTodo = { title: string; due: string; notes: string; done: boolean };

function mergedTodo(was: FullTodo, ask: PlannerTodoFields): FullTodo {
  const title = ask.title === undefined ? was.title : ask.title.trim();
  if (!title || title.length > TITLE_MAX)
    throw new WriteRefused(`A title is 1 to ${TITLE_MAX} characters.`);
  if (ask.due !== undefined && ask.due !== "" && !isDay(ask.due))
    throw new WriteRefused("A due date is YYYY-MM-DD, or empty for none.");
  if (ask.notes !== undefined && ask.notes.length > NOTES_MAX)
    throw new WriteRefused(`Notes are at most ${NOTES_MAX} characters.`);
  return {
    title,
    due: ask.due ?? was.due,
    notes: ask.notes ?? was.notes,
    done: ask.done ?? was.done,
  };
}

function todoBody(
  provider: "google" | "microsoft",
  fields: Partial<FullTodo>,
  notesType: "text" | "html",
  zone: string,
) {
  const body: Record<string, unknown> = {};
  if (fields.title !== undefined) body.title = fields.title;
  if (provider === "google") {
    if (fields.notes !== undefined) body.notes = fields.notes;
    if (fields.due !== undefined) body.due = fields.due ? `${fields.due}T00:00:00.000Z` : null;
    if (fields.done !== undefined) {
      body.status = fields.done ? "completed" : "needsAction";
      if (!fields.done) body.completed = null;
    }
    return body;
  }
  if (fields.notes !== undefined) body.body = { contentType: notesType, content: fields.notes };
  // Midnight in the Mac's zone, named: the day is right whether To Do keeps the instant or only the date.
  if (fields.due !== undefined)
    body.dueDateTime = fields.due ? { dateTime: `${fields.due}T00:00:00`, timeZone: zone } : null;
  if (fields.done !== undefined) body.status = fields.done ? "completed" : "notStarted";
  return body;
}

// ---- The writes ----

/** An event or a todo read fresh, with what a write of it needs. */
type Fresh<F> = {
  url: string;
  id: string;
  key: string;
  container: string;
  containerName: string;
  etag: string;
  /** Its calendar or list is the account's main one. */
  containerMain: boolean;
  fields: F;
  notesType: "text" | "html";
};

export function createPlannerWrites(host: WriteHost) {
  const limit = () => AbortSignal.timeout(TIMEOUT_MS);
  /** The reads of the guards, through the same parsers as the Planner's own reads. */
  const reader = (send: Send): Json => {
    return (url, signal, zone) => send("GET", url, { signal: signal ?? limit(), zone });
  };

  async function viewOf(account: string, provider: Provider, anyState = false) {
    const view = (await host.views(account)).find((v) => v.provider === provider);
    if (!view) throw new WriteRefused(`${account} isn’t connected.`);
    if (view.state === "reconnect" && !anyState)
      throw new WriteRefused(`${account} is signed out. Nothing changed.`, "failed");
    return view;
  }

  /** The account a new item goes to (account-defaults.ts): the one named, else the default. Signed out or not, its state is the caller's. */
  async function accountFor(
    named: { account?: string; provider?: Provider },
    block: Block,
  ): Promise<{ view: AccountView; byDefault: boolean }> {
    // Not one of the accounts to choose from: it would be answered as not connected.
    if (named.account?.trim().toLowerCase() === REMINDERS_ACCOUNT.toLowerCase())
      throw new WriteRefused("JAI only reads Apple Reminders. Add it in the Reminders app.");
    const views = await host.views();
    const chosen = chooseAccount(views, await host.defaults(views), { ...named, block });
    if ("refuse" in chosen) throw new WriteRefused(chosen.refuse);
    return chosen;
  }

  async function containerFor(
    view: AccountView,
    name: string | undefined,
    send: Send,
  ): Promise<CalendarInfo> {
    const json = reader(send);
    const all =
      view.provider === "google"
        ? await googleCalendars(json)
        : await microsoftCalendars(json, view.address);
    const wanted = name?.trim().toLowerCase();
    const found = wanted
      ? all.find((c) => c.name.toLowerCase() === wanted || c.id.toLowerCase() === wanted)
      : all.find((c) => c.primary);
    if (!found)
      throw new WriteRefused(
        `${view.address} has no calendar “${name ?? "of its own"}”. Its calendars: ${all.map((c) => c.name).join(", ")}.`,
      );
    if (found.readOnly) throw new WriteRefused("That calendar is read-only here.");
    return found;
  }

  async function listFor(view: AccountView, name: string | undefined, send: Send) {
    const lists = await todoLists(view, send);
    const wanted = name?.trim().toLowerCase();
    const found = wanted
      ? lists.find((l) => l.name.toLowerCase() === wanted || l.id === name)
      : (lists.find((l) => l.primary) ?? lists[0]);
    if (!found)
      throw new WriteRefused(
        `${view.address} has no list “${name ?? ""}”. Its lists: ${lists.map((l) => l.name).join(", ")}.`,
      );
    if (found.shared) throw new WriteRefused("That list is shared, so JAI doesn’t change it.");
    return found;
  }

  /** The account's lists. The main one is the provider's default, else the first (Google Tasks names none). */
  async function todoLists(view: AccountView, send: Send) {
    const google = view.provider === "google";
    const { status, body } = await send(
      "GET",
      google ? `${GTASKS}/users/@me/lists?maxResults=100` : `${GRAPH}/me/todo/lists`,
      { signal: limit() },
    );
    ok(view, status);
    const lists = ((google ? body.items : body.value) ?? []).map((l: any) => ({
      id: text(l.id),
      name: oneLine(text(l.title) || text(l.displayName) || "Tasks", 120),
      shared: l.isShared === true,
      primary: l.wellknownListName === "defaultList",
    })) as { id: string; name: string; shared: boolean; primary: boolean }[];
    if (lists.length && !lists.some((l) => l.primary)) lists[0].primary = true;
    return lists;
  }

  const eventUrl = (provider: "google" | "microsoft", calendar: string, id: string) =>
    provider === "google"
      ? `${GCAL}/calendars/${enc(calendar)}/events/${enc(id)}`
      : `${GRAPH}/me/calendars/${enc(calendar)}/events/${enc(id)}`;
  const eventsUrl = (provider: "google" | "microsoft", calendar: string) =>
    provider === "google"
      ? `${GCAL}/calendars/${enc(calendar)}/events`
      : `${GRAPH}/me/calendars/${enc(calendar)}/events`;
  const notify = (provider: "google" | "microsoft") =>
    provider === "google" ? "?sendUpdates=none" : "";

  /** One event as it is now, with the guards' flags from this read; `guard` false only for the read-back after a write. */
  async function freshEvent(
    view: AccountView,
    send: Send,
    calendarId: string,
    id: string,
    zone: string,
    guard: boolean,
  ): Promise<Fresh<FullEvent> & { row: EventRow }> {
    const json = reader(send);
    const calendars =
      view.provider === "google"
        ? await googleCalendars(json)
        : await microsoftCalendars(json, view.address);
    const calendar = calendars.find((c) => c.id === calendarId);
    if (!calendar) throw new WriteRefused("That calendar isn’t among the account’s any more.");
    const url = eventUrl(view.provider, calendarId, id);
    const query =
      view.provider === "google"
        ? `?${new URLSearchParams({
            fields:
              "id,status,summary,location,description,start,end,etag,recurringEventId,eventType,organizer(self),attendees(self,responseStatus),attendeesOmitted,guestsCanSeeOtherGuests",
          })}`
        : `?${new URLSearchParams({
            $select:
              "id,subject,start,end,isAllDay,isCancelled,location,isOrganizer,attendees,hideAttendees,responseStatus,body,type",
          })}`;
    const { status, body } = await send("GET", url + query, { signal: limit(), zone });
    ok(view, status);
    const row =
      view.provider === "google"
        ? googleEvent(body, calendar, view.address, zone)
        : microsoftEvent(body, calendar, view.address, zone);
    if (!row) throw new WriteRefused("It is not there any more.", "failed");
    if (guard) {
      const why = lockedBecause(row);
      if (why) throw new WriteRefused(why);
    }
    const google = view.provider === "google";
    const words = {
      title: text(google ? body.summary : body.subject),
      place: text(google ? body.location : body.location?.displayName),
      notes: text(google ? body.description : body.body?.content),
    };
    return {
      row,
      url,
      id,
      key: row.key,
      container: calendarId,
      containerName: calendar.name,
      etag: row.etag,
      containerMain: Boolean(calendar.primary),
      fields: eventFields(row, words, zone),
      notesType: google ? "text" : body.body?.contentType === "html" ? "html" : "text",
    };
  }

  /**
   * The account's own address on a Google event's guest list. Refused when it can't be told apart for sure: the entry marked as this
   * calendar's, the calendar and the account must be one address. The other guests' entries are not kept.
   */
  async function ownGuest(view: AccountView, send: Send, calendarId: string, id: string) {
    const query = new URLSearchParams({ fields: "attendees(self,email)" });
    const { status, body } = await send("GET", `${eventUrl("google", calendarId, id)}?${query}`, {
      signal: limit(),
    });
    ok(view, status);
    const email = text((body.attendees ?? []).find((g: any) => g?.self === true)?.email);
    const account = view.address.toLowerCase();
    if (email.toLowerCase() !== account || calendarId.toLowerCase() !== account)
      throw new WriteRefused(
        "JAI can’t tell which guest is you here, so answer it in Google Calendar.",
      );
    return email;
  }

  const todoUrl = (provider: "google" | "microsoft", list: string, id?: string) =>
    `${provider === "google" ? `${GTASKS}/lists/${enc(list)}` : `${GRAPH}/me/todo/lists/${enc(list)}`}/tasks${id ? `/${enc(id)}` : ""}`;

  async function freshTodo(
    view: AccountView,
    send: Send,
    listId: string,
    id: string,
    key: string,
    guard: boolean,
  ): Promise<Fresh<FullTodo>> {
    const list = (await todoLists(view, send)).find((l) => l.id === listId);
    if (!list) throw new WriteRefused("That list isn’t among the account’s any more.");
    const url = todoUrl(view.provider, listId, id);
    const { status, body } = await send("GET", url, { signal: limit() });
    ok(view, status);
    if (body.deleted) throw new WriteRefused("It is not there any more.", "failed");
    if (guard && (list.shared || body.assignmentInfo))
      throw new WriteRefused(
        "This todo is on a shared or assigned list, so JAI doesn’t change it.",
      );
    const google = view.provider === "google";
    const due = google ? text(body.due) : dueDay(body.dueDateTime, host.zone());
    return {
      url,
      id,
      key,
      container: listId,
      containerName: list.name,
      etag: text(google ? body.etag : body["@odata.etag"]),
      containerMain: list.primary,
      fields: {
        title: text(body.title),
        due: /^\d{4}-\d{2}-\d{2}/.test(due) ? due.slice(0, 10) : "",
        notes: text(google ? body.notes : body.body?.content),
        done: body.status === "completed",
      },
      notesType: !google && body.body?.contentType === "html" ? "html" : "text",
    };
  }

  // ---- The overdue copies of a repeating todo, changed as one ----

  /** One copy, from the list's own read: what a write of it needs. */
  type Copy = {
    id: string;
    etag: string;
    title: string;
    due: string;
    notes: string;
    notesType: "text" | "html";
  };

  /**
   * The copies `row` stands for, from a fresh read of its list: open, alike (signatureOf) and due before today. Nothing a caller says
   * picks them.
   */
  async function overdueCopies(view: AccountView, send: Send, row: TodoRow, zone: string) {
    const list = (await todoLists(view, send)).find((l) => l.id === row.listId);
    if (!list) throw new WriteRefused("That list isn’t among the account’s any more.");
    const sharedList = "This todo is on a shared or assigned list, so JAI doesn’t change it.";
    if (list.shared || row.shared) throw new WriteRefused(sharedList);
    if (row.provider === "microsoft" && !row.repeats)
      throw new WriteRefused(
        "That task doesn’t repeat, so it stands for no others. Change it by itself.",
      );
    const signature = signatureOf(row);
    if (signature === null) throw new WriteRefused("Read the todos again first.");
    const google = view.provider === "google";
    const day = today(zone, host.now());
    const copies: Copy[] = [];
    let url: string | null = `${todoUrl(view.provider, list.id)}?${new URLSearchParams(
      google
        ? { maxResults: "100", showCompleted: "false", showHidden: "false" }
        : { $top: "100", $filter: "status ne 'completed'" },
    )}`;
    for (let page = 0; url; page++) {
      if (page === MAX_TODO_PAGES)
        throw new WriteRefused("That list is too long to read whole, so nothing was changed.");
      const { status, body }: { status: number; body: any } = await limited(() =>
        send("GET", url!, { signal: limit() }),
      );
      ok(view, status);
      for (const raw of (google ? body.items : body.value) ?? []) {
        const found = google
          ? googleTodo(raw, view.address, list)
          : microsoftTodo(raw, view.address, list, host.zone());
        if (!found || overdueSignature(found, day) !== signature) continue;
        copies.push({
          id: found.id,
          etag: found.etag,
          title: text(raw.title),
          due: found.due,
          notes: text(google ? raw.notes : raw.body?.content),
          notesType: !google && raw.body?.contentType === "html" ? "html" : "text",
        });
      }
      if (google) {
        const next = new URL(url);
        next.searchParams.set("pageToken", text(body.nextPageToken));
        url = body.nextPageToken ? next.href : null;
      } else url = text(body["@odata.nextLink"]) || null;
    }
    if (!copies.length) throw new WriteRefused("There are no overdue copies of it any more.");
    copies.sort((a, b) => a.due.localeCompare(b.due));
    return { list, copies };
  }

  /** A provider asking to slow down: nothing was done, so the same request can be made again. */
  const slowDown = (status: number, body: any) =>
    status === 429 ||
    (status === 403 &&
      /ratelimitexceeded|quotaexceeded/i.test(JSON.stringify(body?.error?.errors ?? [])));

  async function limited<T extends { status: number; body: any }>(
    request: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const out = await request();
      if (!slowDown(out.status, out.body) || attempt === RETRIES || signal?.aborted) return out;
      await host.sleep(1000 * 2 ** attempt);
      if (signal?.aborted) return out;
    }
  }

  /** A failure's words for one copy: whether anything changed is said for the group. */
  const said = (error: Error) => error.message.replace(/ Nothing changed\.$/, "");

  /**
   * Runs `one` for each item, a few at once. An item the provider refuses is counted and the rest go on; what would fail them all (signed
   * out, no access, a dropped line, a provider that keeps asking to slow down) stops the rest. `sent` is told when a request may have
   * arrived without an answer.
   */
  async function each<T>(
    items: T[],
    one: (item: T) => Promise<void>,
    { signal, confirmed }: { signal?: AbortSignal; confirmed?: (done: T[]) => void } = {},
  ) {
    const done: T[] = [];
    const unsure: T[] = [];
    let next = 0;
    let why = "";
    let stopped = false;
    const worker = async () => {
      while (!stopped && !signal?.aborted && next < items.length) {
        const item = items[next++];
        try {
          await one(item);
          done.push(item);
          try {
            confirmed?.(done);
          } catch {
            // Only the record kept for a quit: the copy itself was written.
          }
        } catch (error) {
          const failure = writeFailure(error, true) as WriteRefused & { stop?: boolean };
          if (failure.unsure) unsure.push(item);
          if (failure.unsure || failure.stop || !(error instanceof WriteRefused)) {
            stopped = true;
            why = failure.unsure ? "The connection failed." : said(failure);
          } else why ||= said(failure);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
    if (signal?.aborted && done.length + unsure.length < items.length)
      why = why ? `${why} Stopped.` : "Stopped.";
    return { done, unsure, why };
  }

  /** `ok` for one copy of a group: what would fail every other one too is marked to stop them. */
  function copyOk(view: AccountView, { status, body }: { status: number; body: any }) {
    const stop = (message: string) =>
      Object.assign(new WriteRefused(message, "failed"), { stop: true });
    if (slowDown(status, body))
      throw stop(`${providerName(view)} is limiting requests. Try the rest in a while.`);
    try {
      ok(view, status);
    } catch (error) {
      if (status === 401 || status === 403) throw stop((error as Error).message);
      throw error;
    }
  }

  const mayHave = (n: number, did: string) =>
    n ? ` ${n} more may or may not have been ${did}: check the list before trying again.` : "";

  async function writeCopies(
    view: AccountView,
    send: Send,
    row: TodoRow,
    change: PlannerChange,
    options: WriteOptions,
    leave: (next: PlannerChange, record: PlannerChange) => void,
  ): Promise<PlannerChange> {
    const remove = change.action === "delete";
    const read = await overdueCopies(view, send, row, change.zone);
    // A card's change takes only what the card counted: a copy that became overdue since stays.
    const asked = options.expect?.copies && new Set(options.expect.copies.map((c) => c.id));
    const copies = asked ? read.copies.filter((c) => asked.has(c.id)) : read.copies;
    if (!copies.length)
      throw new WriteRefused("None of the copies the card showed is still overdue.", "failed");
    const first = copies[0];
    const restorable = !remove || first.notes.length <= NOTES_MAX;
    const listed = (some: Copy[]) =>
      some.map((c) => ({
        id: c.id,
        due: c.due,
        ...(c.title === first.title ? {} : { title: c.title }),
      }));
    const next: PlannerChange = {
      ...change,
      action: remove ? "delete" : "complete",
      container: read.list.id,
      containerName: read.list.name,
      containerMain: read.list.primary,
      title: first.title || row.title,
      day: first.due,
      copies: listed(copies),
      before: remove
        ? { title: first.title, notes: restorable ? first.notes : "", done: false }
        : { done: false },
      ...(remove ? {} : { after: { done: true } }),
      ...(first.notesType === "html" ? { notesType: "html" as const } : {}),
      undoable: restorable,
      ...(restorable ? {} : { reason: "Their notes are too long to bring back." }),
    };
    if (options.dry) return next;
    const total = asked?.size ?? copies.length;
    /** The change as far as it has got: only copies confirmed done, which are all an Undo may put back. */
    const reached = (done: Copy[]): PlannerChange => ({
      ...next,
      state: "sending",
      copies: listed(done),
      of: total,
    });
    leave(next, reached([]));
    const write = async (copy: Copy) => {
      if (!copy.etag)
        throw new WriteRefused("It came without a version, so JAI won’t change it.", "failed");
      const url = todoUrl(view.provider, read.list.id, copy.id);
      copyOk(
        view,
        await limited(
          () =>
            send(remove ? "DELETE" : "PATCH", url, {
              ...(remove
                ? {}
                : { body: todoBody(view.provider, { done: true }, "text", change.zone) }),
              ifMatch: copy.etag,
              signal: limit(),
            }),
          options.signal,
        ),
      );
    };
    const out = await each(copies, write, {
      signal: options.signal,
      confirmed: (done) => options.progress?.(reached(done)),
    });
    const did = remove ? "deleted" : "marked done";
    const counted = `${out.done.length} of ${total} overdue copies`;
    if (!out.done.length) {
      const nothing = new WriteRefused(
        out.unsure.length
          ? `${out.why}${mayHave(out.unsure.length, did)}`
          : `${out.why} Nothing changed.`,
        "failed",
      );
      if (out.unsure.length) nothing.unsure = true;
      throw nothing;
    }
    // Kept in due order, whatever order the answers came in.
    const made = new Set(out.done.map((c) => c.id));
    return {
      ...next,
      copies: listed(copies.filter((c) => made.has(c.id))),
      state: "done",
      ...(out.done.length === total
        ? {}
        : {
            of: total,
            reason: `${remove ? `Deleted ${counted}.` : `Marked ${counted} done.`}${out.why ? ` ${out.why}` : ""}${mayHave(out.unsure.length, did)}`,
          }),
    };
  }

  /**
   * Puts back the copies of a group, each as Undo of one would. Those that couldn't be are kept in the change that comes back
   * ("undo-failed"), for another try; one that may have been saved is dropped, so it isn't made twice.
   */
  async function undoCopies(
    view: AccountView,
    send: Send,
    change: PlannerChange,
  ): Promise<PlannerChange> {
    const { provider, container, zone } = change;
    const remove = change.action === "delete";
    const list = remove
      ? await listFor(view, container, send)
      : (await todoLists(view, send)).find((l) => l.id === container);
    if (!list || list.shared) throw new WriteRefused("That list can’t be changed from JAI now.");
    const copies = change.copies!;
    const out = await each(copies, async (copy) => {
      if (remove) {
        const title = copy.title ?? change.before!.title!;
        const { notes } = change.before!;
        copyOk(
          view,
          await limited(() =>
            send("POST", todoUrl(provider, list.id), {
              body: todoBody(
                provider,
                { title, due: copy.due, ...(notes ? { notes } : {}) },
                change.notesType ?? "text",
                zone,
              ),
              signal: limit(),
            }),
          ),
        );
        return;
      }
      const url = todoUrl(provider, list.id, copy.id);
      const read = await limited(() => send("GET", url, { signal: limit() })).catch((error) => {
        // Nothing was written yet, so this one can be tried again.
        throw Object.assign(writeFailure(error, false), { stop: true });
      });
      // Deleted since: there is nothing to open again.
      if (read.status === 404 || read.status === 410 || read.body.deleted) return;
      copyOk(view, read);
      // Already open: that is what Undo is for.
      if (read.body.status !== "completed") return;
      const etag = text(provider === "google" ? read.body.etag : read.body["@odata.etag"]);
      copyOk(
        view,
        await limited(() =>
          send("PATCH", url, {
            body: todoBody(provider, { done: false }, "text", zone),
            ifMatch: etag,
            signal: limit(),
          }),
        ),
      );
    });
    if (!remove && out.done.length)
      host.todoUndone?.({ ...change, state: "undone", copies: out.done });
    if (out.done.length === copies.length)
      return { ...change, state: "undone", reason: undefined, of: undefined };
    const gone = new Set([...out.done, ...out.unsure]);
    const left = copies.filter((c) => !gone.has(c));
    const did = remove ? "brought back" : "opened again";
    return {
      ...change,
      state: "undo-failed",
      copies: left,
      of: undefined,
      undoable: left.length > 0,
      reason: `${out.done.length} of ${copies.length} were ${did}.${out.why ? ` ${out.why}` : ""}${mayHave(out.unsure.length, did)}`,
    };
  }

  const base = (
    view: AccountView,
    kind: "event" | "todo",
    action: PlannerChange["action"],
    zone: string,
  ): PlannerChange => ({
    v: 1,
    action,
    kind,
    provider: view.provider,
    account: view.address,
    container: "",
    containerName: "",
    id: "",
    key: "",
    title: "",
    day: "",
    zone,
    state: "asking",
    undoable: action !== "answer",
  });

  /** A card's change is made only on the item as the card showed it: the same version, or the same values of what changes. */
  function asShown(expect: PlannerChange | undefined, etag: string, now: object) {
    if (!expect || !expect.etag || expect.etag === etag) return;
    const was = (expect.before ?? {}) as Record<string, unknown>;
    const same = Object.keys(was).every((k) => was[k] === (now as Record<string, unknown>)[k]);
    if (!Object.keys(was).length || !same)
      throw new WriteRefused(
        "It was changed since the card was drawn, so nothing was done.",
        "failed",
      );
  }

  /**
   * Makes one change, or with `dry` only checks and describes it. The change comes back with state "done" (or "asking" when dry); a
   * refusal or a failure throws WriteRefused, with `change` on the error saying what was being done.
   */
  async function write(
    op: Exclude<PlannerOp, { op: `email.${string}` }>,
    options: WriteOptions = {},
  ): Promise<PlannerChange> {
    const zone = options.expect?.zone ?? host.zone();
    const kind = op.op.startsWith("event.") ? "event" : "todo";
    let change: PlannerChange | undefined;
    let sent = false;
    let accountId = "";
    const leave = (record = change!) => {
      options.sending?.({ ...record, state: "sending" });
      sent = true;
    };
    const creating = op.op === "event.create" || op.op === "todo.create";
    try {
      // What is named: a create's account, or the item's own.
      let view: AccountView;
      let row: EventRow | TodoRow | null = null;
      let byDefault = false;
      if (op.op === "event.create" || op.op === "todo.create") {
        // Apply goes where its card said, not to whatever the call alone would pick by now.
        if (options.expect) {
          view = await viewOf(options.expect.account, options.expect.provider, true);
          byDefault = Boolean(options.expect.byDefault);
        } else
          ({ view, byDefault } = await accountFor(op, kind === "event" ? "calendar" : "tasks"));
      } else {
        row = host.find(op.key);
        if (!row) throw new WriteRefused(`No ${kind} has that id here. Read it again first.`);
        if (row.provider === "apple")
          throw new WriteRefused("JAI only reads Apple Reminders. Change it in the Reminders app.");
        view = await viewOf(row.account, row.provider);
      }
      accountId = view.id;
      const send = host.send(view);
      const provider = view.provider;
      const action =
        op.op === "event.create" || op.op === "todo.create"
          ? "create"
          : op.op === "event.delete" || op.op === "todo.delete"
            ? "delete"
            : op.op === "event.answer"
              ? "answer"
              : "change";
      change = base(view, kind, action, zone);
      if (row) change = { ...change, id: row.id, key: row.key, title: row.title };
      if (op.op === "event.create" || op.op === "todo.create") {
        // Said before anything is asked of the account, so a create it can't take still has its card.
        const asked = askedFields(op.fields);
        change = {
          ...change,
          ...(byDefault ? { byDefault } : {}),
          title: (op.fields.title ?? "").trim(),
          day: (op.op === "event.create" ? asked.date : asked.due) ?? "",
          after: asked,
        };
        if (view.state === "reconnect")
          throw signedOut(`${view.address} is signed out. Nothing changed.`);
      }

      if (op.op === "event.create") {
        const calendar = await containerFor(view, options.expect?.container ?? op.calendar, send);
        const fields = mergedEvent(EMPTY_EVENT, op.fields, zone);
        change = {
          ...change,
          container: calendar.id,
          containerName: calendar.name,
          containerMain: Boolean(calendar.primary),
          title: fields.title,
          day: fields.date,
          after: fields,
        };
        if (options.dry) return change;
        const filled = Object.fromEntries(
          Object.entries(fields).filter(([k, v]) => !((k === "place" || k === "notes") && !v)),
        ) as Partial<FullEvent>;
        leave();
        const made = await send("POST", eventsUrl(provider, calendar.id) + notify(provider), {
          body: eventBody(provider, filled, zone, "text", true),
          signal: limit(),
        });
        ok(view, made.status);
        const id = text(made.body.id);
        const read = await freshEvent(view, send, calendar.id, id, zone, false).catch(() => null);
        return {
          ...change,
          id,
          key: read?.key ?? "",
          etag: read?.etag ?? "",
          state: "done",
        };
      }

      if (op.op === "todo.create") {
        const list = await listFor(view, options.expect?.container ?? op.list, send);
        const fields = mergedTodo({ title: "", due: "", notes: "", done: false }, op.fields);
        change = {
          ...change,
          container: list.id,
          containerName: list.name,
          containerMain: list.primary,
          title: fields.title,
          day: fields.due,
          after: fields,
        };
        if (options.dry) return change;
        leave();
        const made = await send("POST", todoUrl(provider, list.id), {
          body: todoBody(
            provider,
            {
              title: fields.title,
              ...(fields.due ? { due: fields.due } : {}),
              ...(fields.notes ? { notes: fields.notes } : {}),
            },
            "text",
            zone,
          ),
          signal: limit(),
        });
        ok(view, made.status);
        const id = text(made.body.id);
        const key = keyFor(provider, view.address, list.id, id);
        const read = await freshTodo(view, send, list.id, id, key, false).catch(() => null);
        return { ...change, id, key, etag: read?.etag ?? "", state: "done" };
      }

      if (op.op === "event.answer") {
        const found = row as EventRow;
        const read = await freshEvent(view, send, found.calendarId, found.id, zone, false);
        if (read.row.organizer || read.row.calendarReadOnly || read.row.special)
          throw new WriteRefused("This isn’t an invitation JAI can answer.");
        change = {
          ...change,
          container: read.container,
          containerName: read.containerName,
          containerMain: read.containerMain,
          title: read.fields.title,
          day: read.fields.date,
          answer: op.answer,
          etag: read.etag,
        };
        asShown(options.expect, read.etag, {});
        if (provider === "google") {
          // Only the account's own entry is named, so it has to be found, and be the calendar's own address.
          const email = await ownGuest(view, send, found.calendarId, found.id);
          if (!read.etag)
            throw new WriteRefused("It came without a version, so JAI won’t change it.");
          if (options.dry) return change;
          leave();
          const answered = await send(
            "PATCH",
            eventUrl(provider, found.calendarId, found.id) + notify(provider),
            {
              body: {
                attendeesOmitted: true,
                attendees: [{ email, responseStatus: GOOGLE_ANSWER[op.answer] }],
              },
              ifMatch: read.etag,
              signal: limit(),
            },
          );
          ok(view, answered.status);
          return { ...change, state: "done" };
        }
        if (options.dry) return change;
        const verb = { accept: "accept", tentative: "tentativelyAccept", decline: "decline" }[
          op.answer
        ];
        leave();
        const answered = await send("POST", `${GRAPH}/me/events/${enc(found.id)}/${verb}`, {
          body: { sendResponse: false },
          ifMatch: read.etag,
          signal: limit(),
        });
        ok(view, answered.status === 202 ? 200 : answered.status);
        return { ...change, state: "done" };
      }

      if ((op.op === "todo.delete" || op.op === "todo.change") && op.all)
        return await writeCopies(view, send, row as TodoRow, change, options, (next, record) => {
          change = next;
          leave(record);
        });

      if (kind === "event") {
        const found = row as EventRow;
        const read = await freshEvent(view, send, found.calendarId, found.id, zone, true);
        change = {
          ...change,
          container: read.container,
          containerName: read.containerName,
          containerMain: read.containerMain,
          title: read.fields.title || found.title,
          day: read.fields.date,
          etag: read.etag,
          ...(read.notesType === "html" ? { notesType: "html" as const } : {}),
        };
        if (!read.etag)
          throw new WriteRefused("It came without a version, so JAI won’t change it.");
        if (op.op === "event.delete") {
          const restorable = read.fields.notes.length <= NOTES_MAX;
          change = {
            ...change,
            before: restorable ? read.fields : { ...read.fields, notes: "" },
            undoable: restorable,
            ...(restorable ? {} : { reason: "Its notes are too long to bring back." }),
          };
          asShown(options.expect, read.etag, read.fields);
          if (options.dry) return change;
          leave();
          const gone = await send("DELETE", read.url + notify(provider), {
            ifMatch: read.etag,
            signal: limit(),
          });
          ok(view, gone.status);
          return { ...change, state: "done" };
        }
        const next = mergedEvent(read.fields, (op as { fields: PlannerEventFields }).fields, zone);
        const keys = changedKeys(read.fields, next);
        if (!keys.length) throw new WriteRefused("That is already how it is.");
        if (keys.includes("notes") && read.fields.notes.length > NOTES_MAX)
          throw new WriteRefused("Its notes are too long to change safely from JAI.");
        change = {
          ...change,
          title: next.title,
          day: next.date,
          before: pick(read.fields, keys),
          after: pick(next, keys),
        };
        asShown(options.expect, read.etag, read.fields);
        if (options.dry) return change;
        leave();
        const saved = await send("PATCH", read.url + notify(provider), {
          body: eventBody(provider, pick(next, keys), zone, "text", false),
          ifMatch: read.etag,
          signal: limit(),
        });
        ok(view, saved.status);
        const back = await freshEvent(view, send, found.calendarId, found.id, zone, false).catch(
          () => null,
        );
        return {
          ...change,
          key: back?.key ?? change.key,
          etag: back?.etag ?? "",
          state: "done",
        };
      }

      const found = row as TodoRow;
      const read = await freshTodo(view, send, found.listId, found.id, found.key, true);
      change = {
        ...change,
        container: read.container,
        containerName: read.containerName,
        containerMain: read.containerMain,
        title: read.fields.title || found.title,
        day: read.fields.due,
        etag: read.etag,
        ...(read.notesType === "html" ? { notesType: "html" as const } : {}),
      };
      if (!read.etag) throw new WriteRefused("It came without a version, so JAI won’t change it.");
      if (op.op === "todo.delete") {
        const restorable = read.fields.notes.length <= NOTES_MAX;
        change = {
          ...change,
          before: restorable ? read.fields : { ...read.fields, notes: "" },
          undoable: restorable,
          ...(restorable ? {} : { reason: "Its notes are too long to bring back." }),
        };
        asShown(options.expect, read.etag, read.fields);
        if (options.dry) return change;
        leave();
        const gone = await send("DELETE", read.url, { ifMatch: read.etag, signal: limit() });
        ok(view, gone.status);
        return { ...change, state: "done" };
      }
      const next = mergedTodo(read.fields, (op as { fields: PlannerTodoFields }).fields);
      const keys = changedKeys(read.fields, next);
      if (!keys.length) throw new WriteRefused("That is already how it is.");
      if (keys.includes("notes") && read.fields.notes.length > NOTES_MAX)
        throw new WriteRefused("Its notes are too long to change safely from JAI.");
      change = {
        ...change,
        ...(keys.length === 1 && next.done && keys[0] === "done"
          ? { action: "complete" as const }
          : {}),
        title: next.title,
        day: next.due,
        before: pick(read.fields, keys),
        after: pick(next, keys),
      };
      asShown(options.expect, read.etag, read.fields);
      if (options.dry) return change;
      leave();
      const saved = await send("PATCH", read.url, {
        body: todoBody(provider, pick(next, keys), "text", zone),
        ifMatch: read.etag,
        signal: limit(),
      });
      ok(view, saved.status);
      const back = await freshTodo(view, send, found.listId, found.id, found.key, false).catch(
        () => null,
      );
      return { ...change, etag: back?.etag ?? "", state: "done" };
    } catch (error) {
      if (creating) throw createFailure(error, sent, change);
      const failure = writeFailure(error, sent) as WriteRefused & { change?: PlannerChange };
      if (change) failure.change = { ...change, state: failure.state, reason: failure.message };
      throw failure;
    } finally {
      // Sent is enough: a write that failed on the way may still have arrived.
      if (sent && accountId) host.wrote(accountId);
    }
  }

  /**
   * Puts a change back. It runs the same guards on a fresh read, and goes on only if the item is as the change left it: the same
   * version, or (a provider can move a version by itself) the values the change wrote. Throws WriteRefused when it doesn't.
   */
  async function undo(change: PlannerChange): Promise<PlannerChange> {
    if (change.state !== "done" && change.state !== "undo-failed")
      throw new WriteRefused("There is nothing here to undo.");
    if (!change.undoable || change.action === "answer")
      throw new WriteRefused("This can’t be undone.");
    const zone = change.zone;
    let sent = false;
    let accountId = "";
    try {
      const view = await viewOf(change.account, change.provider);
      accountId = view.id;
      const send = host.send(view);
      const { provider, container, id, kind } = change;
      const before = (change.before ?? {}) as Record<string, unknown>;

      if (change.copies) {
        // What fails before the first copy is asked about saved nothing; each copy's own failure is kept in the change that comes back.
        const back = await undoCopies(view, send, change);
        sent = true;
        return back;
      }

      if (change.action === "delete") {
        if (kind === "event") {
          const calendar = await containerFor(view, container, send);
          const fields = change.before as FullEvent;
          const filled = Object.fromEntries(
            Object.entries(fields).filter(([k, v]) => !((k === "place" || k === "notes") && !v)),
          ) as Partial<FullEvent>;
          sent = true;
          const made = await send("POST", eventsUrl(provider, calendar.id) + notify(provider), {
            body: eventBody(provider, filled, zone, change.notesType ?? "text", true),
            signal: limit(),
          });
          ok(view, made.status);
          const read = await freshEvent(
            view,
            send,
            calendar.id,
            text(made.body.id),
            zone,
            false,
          ).catch(() => null);
          return {
            ...change,
            id: text(made.body.id),
            key: read?.key ?? "",
            state: "undone",
            reason: undefined,
          };
        }
        const list = await listFor(view, container, send);
        const fields = change.before as FullTodo;
        sent = true;
        const made = await send("POST", todoUrl(provider, list.id), {
          body: todoBody(
            provider,
            {
              title: fields.title,
              ...(fields.due ? { due: fields.due } : {}),
              ...(fields.notes ? { notes: fields.notes } : {}),
              ...(fields.done ? { done: true } : {}),
            },
            change.notesType ?? "text",
            zone,
          ),
          signal: limit(),
        });
        ok(view, made.status);
        const madeId = text(made.body.id);
        return {
          ...change,
          id: madeId,
          key: keyFor(provider, view.address, list.id, madeId),
          state: "undone",
          reason: undefined,
        };
      }

      const read =
        kind === "event"
          ? await freshEvent(view, send, container, id, zone, true)
          : await freshTodo(view, send, container, id, change.key, true);
      if (!read.etag) throw new WriteRefused("It came without a version, so JAI won’t change it.");
      if (read.etag !== change.etag) {
        const wrote = (change.after ?? {}) as Record<string, unknown>;
        const now = read.fields as unknown as Record<string, unknown>;
        if (!Object.keys(wrote).every((k) => wrote[k] === now[k]))
          throw new WriteRefused("It was changed since, so Undo would overwrite that.", "failed");
      }
      sent = true;
      if (change.action === "create") {
        const gone = await send("DELETE", read.url + (kind === "event" ? notify(provider) : ""), {
          ifMatch: read.etag,
          signal: limit(),
        });
        ok(view, gone.status);
      } else {
        const back = await send("PATCH", read.url + (kind === "event" ? notify(provider) : ""), {
          body:
            kind === "event"
              ? eventBody(provider, before, zone, change.notesType ?? "text", false)
              : todoBody(provider, before, change.notesType ?? "text", zone),
          ifMatch: read.etag,
          signal: limit(),
        });
        ok(view, back.status);
      }
      const result = { ...change, state: "undone" as const, reason: undefined };
      if (kind === "todo") host.todoUndone?.(result);
      return result;
    } catch (error) {
      throw writeFailure(error, sent);
    } finally {
      if (sent && accountId) host.wrote(accountId);
    }
  }

  /** One event as it is now, for the editor: read fresh with the guards. Nothing is written. */
  async function read(key: string): Promise<EditableEvent> {
    const row = host.find(key) as EventRow | null;
    if (!row || !("calendarId" in row)) throw new WriteRefused("Read the calendar again first.");
    const view = await viewOf(row.account, row.provider);
    try {
      const fresh = await freshEvent(
        view,
        host.send(view),
        row.calendarId,
        row.id,
        host.zone(),
        true,
      );
      return {
        key,
        ...fresh.fields,
        ...editorNotes(view.provider, fresh.notesType, fresh.fields.notes),
        account: view.address,
        calendar: fresh.containerName,
        calendarId: row.calendarId,
        recurring: row.recurring,
      };
    } catch (error) {
      throw writeFailure(error, false);
    }
  }

  /**
   * Where a new event or todo can go: the calendars that are the account's own, and the lists nobody else shares, with the default's
   * marked. A default that can't be offered is said, and no other is marked in its place.
   */
  async function choices(): Promise<WriteChoices> {
    const out: WriteChoices = { calendars: [], lists: [] };
    const views = await host.views();
    await Promise.all(
      views.map(async (view) => {
        if (view.state === "reconnect") return;
        const send = host.send(view);
        const whose = { account: view.address, provider: view.provider };
        // An account that can't be asked offers nothing here; its cards already say why.
        if (view.blocks.calendar) {
          const json = reader(send);
          const calendars = await (
            view.provider === "google"
              ? googleCalendars(json)
              : microsoftCalendars(json, view.address)
          ).catch(() => []);
          for (const c of calendars)
            if (!c.readOnly)
              out.calendars.push({
                ...whose,
                id: c.id,
                name: c.name,
                primary: Boolean(c.primary),
              });
        }
        if (view.blocks.tasks)
          for (const list of await todoLists(view, send).catch(() => []))
            if (!list.shared) out.lists.push({ ...whose, name: list.name, primary: list.primary });
      }),
    );
    const order = (a: WriteChoice, b: WriteChoice) =>
      a.account.localeCompare(b.account) ||
      a.provider.localeCompare(b.provider) ||
      Number(b.primary) - Number(a.primary);
    out.calendars.sort(order);
    out.lists.sort(order);
    const defaults = await host.defaults(views);
    for (const [block, list] of [
      ["calendar", out.calendars],
      ["tasks", out.lists],
    ] as const) {
      const chosen = chooseAccount(views, defaults, { block });
      // With no default to go by there is nothing to hold back: the first is preselected, as it is shown.
      if ("refuse" in chosen) {
        if (!chosen.ask) (out.unavailable ??= {})[block] = chosen.refuse;
        continue;
      }
      const { view, byDefault } = chosen;
      const main = list.find(
        (c) => c.primary && c.account === view.address && c.provider === view.provider,
      );
      if (main) Object.assign(main, { preselect: true, ...(byDefault ? { byDefault } : {}) });
      else
        (out.unavailable ??= {})[block] =
          view.state !== "reconnect"
            ? `Couldn’t read ${view.address}.`
            : byDefault
              ? `Your default account (${view.address}) is signed out.`
              : `${view.address} is signed out.`;
    }
    return out;
  }

  return { write, undo, read, choices };
}
export type PlannerWrites = ReturnType<typeof createPlannerWrites>;
