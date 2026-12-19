// The Planner's reads of Google Calendar and Tasks and of Microsoft's calendar and To Do (docs/planner-plan.md, part 2). Each takes
// one account's `json` (a GET with its token, through provider-request.ts) and answers rows in one shape.
//
// The rows hold what the no-send guards need and nothing about other people (guards a and g): `hasOthers` says whether anyone else is on
// an event (a hidden guest list counts), `organizer` whether the account organizes it, `response` the account's own answer, `etag` the
// version that was read. The provider's attendee list is reduced to those flags where it is parsed and goes no further: no row has a
// field for it. Notes are read for the model's text only, and the cache drops them.
import { createHash } from "node:crypto";
import { htmlToText } from "./gmail.ts";
import {
  dayOf,
  instantOf,
  minutesOf,
  startOfDay,
  addDays,
  validZone,
} from "@jai/engine/zoned-time";

export type Provider = "google" | "microsoft";
/** Where a todo is from: an account's provider, or Apple Reminders on this Mac, which JAI only reads. */
export type TodoProvider = Provider | "apple";
/** A GET as the account. `zone` asks for times in that zone (Graph's `Prefer: outlook.timezone`). */
export type Json = (
  url: string,
  signal?: AbortSignal,
  zone?: string,
) => Promise<{ status: number; body: any }>;

export type CalendarInfo = {
  id: string;
  name: string;
  /** Not the account's own to change: Google's access role isn't owner, Graph says it can't be edited or it belongs to someone else. */
  readOnly: boolean;
  /** The account's default calendar: a new event goes there when none is named. */
  primary?: boolean;
};

export type Answer = "none" | "accepted" | "tentative" | "declined" | "organizer";

export type EventRow = {
  /** A short id for tools and cards: the same for the same event on every read. */
  key: string;
  provider: Provider;
  account: string;
  calendarId: string;
  calendar: string;
  calendarReadOnly: boolean;
  /** The provider's own id; never given to a model. */
  id: string;
  title: string;
  allDay: boolean;
  /** The instants it starts and ends (an all-day event: the first instant of its first day, and of the day after its last). */
  start: number;
  end: number;
  /** The first day it is on and the last, in the zone read. */
  firstDay: string;
  lastDay: string;
  place: string;
  /** Another person is on it, or the guest list is hidden. */
  hasOthers: boolean;
  /** The account is its organizer. */
  organizer: boolean;
  response: Answer;
  etag: string;
  recurring: boolean;
  /** Google's out-of-office, focus and other made-for-you events: moving one can answer invitations by itself, so it isn't changed. */
  special?: boolean;
  /** The provider's text, for the model's reading only: never kept in the cache. */
  notes?: string;
};

export type TodoRow = {
  key: string;
  provider: TodoProvider;
  account: string;
  listId: string;
  list: string;
  id: string;
  title: string;
  /** The day it is due, or "" for none. */
  due: string;
  done: boolean;
  /** On a shared or assigned list: not changed from JAI (guard d). */
  shared: boolean;
  /** The task itself says it repeats (Microsoft's `recurrence`); Google's Tasks API names no repeat. */
  repeats?: boolean;
  etag: string;
  notes?: string;
  /** A hash of the notes ("" for none), which the cache keeps in their place to tell two todos apart. Absent in an older cache. */
  notesHash?: string;
};

const text = (value: unknown) => (typeof value === "string" ? value : "");
export const oneLine = (value: string, max = 300) => {
  const clean = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
/** A tag of the kind a web editor writes. Text with a "<" in it ("a < b", "<+90 555>", "<b@x.test>") holds none. */
export const MARKUP =
  /<\/?(?:a|abbr|b|blockquote|body|br|code|div|em|font|h[1-6]|head|hr|html|i|img|li|ol|p|pre|s|span|strong|sub|sup|table|tbody|td|th|tr|u|ul)(?:\s[^<>]*)?\/?>/i;
/** Notes as a few lines of plain text, cut. Only HTML is converted: in plain text a "<…>" or an "&nbsp;" is what the person wrote. */
export const notesOf = (value: unknown, max = 600, html = false) => {
  const raw = (html ? htmlToText(text(value)) : text(value))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
};
const keyOf = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\0")).digest("base64url").slice(0, 12);
/** Outlook gives an event with no notes as an HTML page with nothing in it. */
export const emptyPage = (html: string) =>
  !html
    .replace(/<!--[\s\S]*?-->|<(head|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(?:html|body|meta|div|p|br|span|font)\b[^<>]*>|&nbsp;/gi, "")
    .trim();

/** Of the notes as the provider sent them, not cut; "" when there are none (for Outlook, also its empty HTML page). */
const notesHashOf = (raw: unknown, html = false) =>
  text(raw).trim() && !(html && emptyPage(text(raw))) ? keyOf(text(raw)) : "";
/** The key of a todo, or of an event, from where it is: its provider, account, list or calendar and the provider's id. */
export const keyFor = (provider: TodoProvider, account: string, container: string, id: string) =>
  keyOf(provider, account, container, id);

export class ReadError extends Error {
  declare kind: "denied" | "failed";
  constructor(kind: "denied" | "failed", message: string) {
    super(message);
    this.name = "ReadError";
    this.kind = kind;
  }
}
/** A provider's answer that isn't 200: what to say, never what it sent. */
function refused(provider: string, status: number): never {
  if (status === 401 || status === 403)
    throw new ReadError("denied", `${provider} didn’t let JAI read it (${status}).`);
  throw new ReadError("failed", `${provider} didn’t answer (${status}). Try again later.`);
}

const MAX_PAGES = 6;
/** A list's open tasks can run to hundreds of one repeating todo's copies, so todos are read further than events. */
export const MAX_TODO_PAGES = 50;
const MAX_CALENDARS = 25;

// ---- Google ----

const GCAL = "https://www.googleapis.com/calendar/v3";
const GTASKS = "https://tasks.googleapis.com/tasks/v1";
const enc = (value: string) => encodeURIComponent(value);

export async function googleCalendars(json: Json, signal?: AbortSignal): Promise<CalendarInfo[]> {
  const url = `${GCAL}/users/me/calendarList?${new URLSearchParams({
    maxResults: "100",
    fields: "items(id,summary,summaryOverride,accessRole,selected,deleted,hidden,primary)",
  })}`;
  const { status, body } = await json(url, signal);
  if (status !== 200) refused("Google Calendar", status);
  return (Array.isArray(body.items) ? body.items : [])
    .filter((c: any) => text(c.id) && !c.deleted && !c.hidden && c.selected !== false)
    .slice(0, MAX_CALENDARS)
    .map((c: any) => ({
      id: text(c.id),
      name: oneLine(text(c.summaryOverride) || text(c.summary) || text(c.id), 120),
      readOnly: c.accessRole !== "owner",
      ...(c.primary === true ? { primary: true } : {}),
    }));
}

/** One Google event as a row, or null for one that is cancelled or has no time. The guests are read only to say whether there are others. */
export function googleEvent(
  raw: any,
  calendar: CalendarInfo,
  account: string,
  zone: string,
): EventRow | null {
  if (!raw || raw.status === "cancelled" || !text(raw.id)) return null;
  const allDay = Boolean(raw.start?.date);
  let start: number, end: number, firstDay: string, lastDay: string;
  if (allDay) {
    firstDay = text(raw.start.date);
    const after = text(raw.end?.date) || addDays(firstDay, 1);
    start = startOfDay(firstDay, zone);
    end = startOfDay(after, zone);
    lastDay = addDays(after, -1) < firstDay ? firstDay : addDays(after, -1);
  } else {
    start = Date.parse(text(raw.start?.dateTime));
    end = Date.parse(text(raw.end?.dateTime) || text(raw.start?.dateTime));
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    firstDay = dayOf(start, zone);
    lastDay = dayOf(Math.max(start, end - 1), zone);
  }
  if (!firstDay) return null;
  const guests: any[] = Array.isArray(raw.attendees) ? raw.attendees : [];
  const own = guests.find((g) => g?.self === true);
  const organizer = raw.organizer?.self === true;
  const hasOthers =
    guests.some((g) => g?.self !== true) ||
    raw.attendeesOmitted === true ||
    raw.guestsCanSeeOtherGuests === false;
  const answer = text(own?.responseStatus);
  return {
    // An instance of a series has an id of its own, so the start isn't part of the key: a moved event keeps it.
    key: keyOf("google", account, calendar.id, text(raw.id)),
    provider: "google",
    account,
    calendarId: calendar.id,
    calendar: calendar.name,
    calendarReadOnly: calendar.readOnly,
    id: text(raw.id),
    title: oneLine(text(raw.summary) || "(No title)", 200),
    allDay,
    start,
    end,
    firstDay,
    lastDay,
    place: oneLine(text(raw.location), 200),
    hasOthers,
    organizer,
    response: organizer
      ? "organizer"
      : answer === "accepted" || answer === "tentative" || answer === "declined"
        ? answer
        : "none",
    etag: text(raw.etag),
    recurring: Boolean(raw.recurringEventId),
    ...(text(raw.eventType) && raw.eventType !== "default" ? { special: true } : {}),
    // Google Calendar's descriptions are plain text or a web editor's HTML, with nothing but the tags to say which.
    notes: notesOf(raw.description, 600, MARKUP.test(text(raw.description))) || undefined,
  };
}

export async function googleEvents(
  json: Json,
  account: string,
  span: { start: number; end: number },
  zone: string,
  signal?: AbortSignal,
): Promise<{ calendars: CalendarInfo[]; events: EventRow[] }> {
  const calendars = await googleCalendars(json, signal);
  const events: EventRow[] = [];
  for (const calendar of calendars) {
    let token = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        timeMin: new Date(span.start).toISOString(),
        timeMax: new Date(span.end).toISOString(),
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "250",
        timeZone: zone,
        // The guests are asked for without who they are: only whether each is the account itself, and its answer.
        fields:
          "nextPageToken,items(id,status,summary,location,description,start,end,etag,recurringEventId,eventType,organizer(self),attendees(self,responseStatus),attendeesOmitted,guestsCanSeeOtherGuests)",
        ...(token ? { pageToken: token } : {}),
      });
      const { status, body } = await json(
        `${GCAL}/calendars/${enc(calendar.id)}/events?${query}`,
        signal,
      );
      if (status !== 200) refused("Google Calendar", status);
      for (const raw of Array.isArray(body.items) ? body.items : []) {
        const row = googleEvent(raw, calendar, account, zone);
        if (row) events.push(row);
      }
      token = text(body.nextPageToken);
      if (!token) break;
    }
  }
  return { calendars, events };
}

/**
 * What two todos share when they are copies of one repeating todo: account, list, title, notes and shared mark. A Microsoft task is a copy
 * only when it says it repeats. Google's Tasks API names no repeat, so there being alike is all there is. Null for one that stands alone:
 * a Microsoft task that doesn't repeat, or a row from a cache older than the notes hash.
 */
export const signatureOf = (t: TodoRow): string | null =>
  // Apple Reminders holds a repeating one as one reminder, so two that are alike are two.
  t.provider === "apple" || t.notesHash === undefined || (t.provider === "microsoft" && !t.repeats)
    ? null
    : JSON.stringify([t.provider, t.account, t.listId, t.title, t.notesHash, t.shared]);

/** The same overdue eligibility used to select the copies for a bulk write. */
export const overdueSignature = (todo: TodoRow, today: string) =>
  !todo.done && todo.due && todo.due < today ? signatureOf(todo) : null;

export const todoAccountKey = (provider: string, account: string) => keyOf(provider, account);
export const overdueTodoKey = (todo: TodoRow, today: string) => {
  const signature = overdueSignature(todo, today);
  return signature ? keyOf(signature) : undefined;
};

/** One Google task as a row; null for one with no id or deleted. */
export function googleTodo(
  raw: any,
  account: string,
  list: { id: string; name: string },
): TodoRow | null {
  if (!text(raw?.id) || raw.deleted) return null;
  return {
    key: keyOf("google", account, list.id, text(raw.id)),
    provider: "google",
    account,
    listId: list.id,
    list: list.name,
    id: text(raw.id),
    title: oneLine(text(raw.title) || "(No title)", 200),
    // A due date is a date at midnight UTC: its day is the first ten characters, in every zone.
    due: /^\d{4}-\d{2}-\d{2}/.test(text(raw.due)) ? text(raw.due).slice(0, 10) : "",
    done: raw.status === "completed",
    // A task someone assigned to the account.
    shared: Boolean(raw.assignmentInfo),
    etag: text(raw.etag),
    notes: notesOf(raw.notes) || undefined,
    notesHash: notesHashOf(raw.notes),
  };
}

/** Empty Google collections may omit their list. A malformed successful reply is not an empty list. */
function todoCollection(body: any, field: "items" | "value", source: string): any[] {
  if (body && typeof body === "object" && !Array.isArray(body) && !("error" in body)) {
    if (Array.isArray(body[field])) return body[field];
    if (
      field === "items" &&
      !(field in body) &&
      Object.keys(body).every((key) => ["kind", "etag", "nextPageToken"].includes(key))
    )
      return [];
  }
  throw new ReadError("failed", `Couldn’t read ${source}: the response was incomplete.`);
}

export async function googleTodos(
  json: Json,
  account: string,
  done: boolean,
  signal?: AbortSignal,
): Promise<TodoRow[]> {
  const lists = await json(`${GTASKS}/users/@me/lists?maxResults=100`, signal);
  if (lists.status !== 200) refused("Google Tasks", lists.status);
  const rows: TodoRow[] = [];
  for (const list of todoCollection(lists.body, "items", "Google Tasks").slice(0, 25)) {
    const listId = text(list.id);
    if (!listId) continue;
    const name = oneLine(text(list.title) || "Tasks", 120);
    let token = "";
    // Finished tasks are every one ever finished, so a read with them goes only as far as an event's.
    for (let page = 0; page < (done ? MAX_PAGES : MAX_TODO_PAGES); page++) {
      const query = new URLSearchParams({
        maxResults: "100",
        showCompleted: done ? "true" : "false",
        showHidden: done ? "true" : "false",
        ...(token ? { pageToken: token } : {}),
      });
      const { status, body } = await json(`${GTASKS}/lists/${enc(listId)}/tasks?${query}`, signal);
      if (status !== 200) refused("Google Tasks", status);
      for (const raw of todoCollection(body, "items", "Google Tasks")) {
        const row = googleTodo(raw, account, { id: listId, name });
        if (row && (done || !row.done)) rows.push(row);
      }
      token = text(body.nextPageToken);
      if (!token) break;
    }
  }
  return rows;
}

// ---- Microsoft ----

const GRAPH = "https://graph.microsoft.com/v1.0";

export async function microsoftCalendars(
  json: Json,
  account: string,
  signal?: AbortSignal,
): Promise<CalendarInfo[]> {
  const url = `${GRAPH}/me/calendars?${new URLSearchParams({
    $select: "id,name,canEdit,owner,isDefaultCalendar",
    $top: "50",
  })}`;
  const { status, body } = await json(url, signal);
  if (status !== 200) refused("Microsoft Calendar", status);
  return (Array.isArray(body.value) ? body.value : [])
    .filter((c: any) => text(c.id))
    .slice(0, MAX_CALENDARS)
    .map((c: any) => ({
      id: text(c.id),
      name: oneLine(text(c.name) || "Calendar", 120),
      // A shared or delegated calendar (its owner is another address), or one that can't be edited.
      readOnly:
        c.canEdit === false ||
        (text(c.owner?.address) !== "" &&
          text(c.owner.address).toLowerCase() !== account.toLowerCase()),
      ...(c.isDefaultCalendar === true ? { primary: true } : {}),
    }));
}

/** One Graph event as a row. `zone` is the zone the times were asked for (`Prefer: outlook.timezone`). */
export function microsoftEvent(
  raw: any,
  calendar: CalendarInfo,
  account: string,
  zone: string,
): EventRow | null {
  if (!raw || raw.isCancelled === true || !text(raw.id)) return null;
  const allDay = raw.isAllDay === true;
  let start: number, end: number, firstDay: string, lastDay: string;
  if (allDay) {
    firstDay = text(raw.start?.dateTime).slice(0, 10);
    const after = text(raw.end?.dateTime).slice(0, 10) || addDays(firstDay, 1);
    if (!firstDay) return null;
    start = startOfDay(firstDay, zone);
    end = startOfDay(after, zone);
    lastDay = addDays(after, -1) < firstDay ? firstDay : addDays(after, -1);
  } else {
    // The times are read in the zone Graph says they are in, not the one asked for: a header it ignores answers in UTC. A name Intl
    // doesn't know is read as UTC.
    const zoneOf = (said: unknown) =>
      !text(said) ? zone : validZone(text(said)) ? text(said) : "UTC";
    start = instantOf(text(raw.start?.dateTime), zoneOf(raw.start?.timeZone));
    end = instantOf(
      text(raw.end?.dateTime) || text(raw.start?.dateTime),
      zoneOf(raw.end?.timeZone ?? raw.start?.timeZone),
    );
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    firstDay = dayOf(start, zone);
    lastDay = dayOf(Math.max(start, end - 1), zone);
  }
  const self = account.toLowerCase();
  const guests: any[] = Array.isArray(raw.attendees) ? raw.attendees : [];
  const organizer = raw.isOrganizer === true;
  const hasOthers =
    raw.hideAttendees === true ||
    guests.some((g) => text(g?.emailAddress?.address).toLowerCase() !== self) ||
    // An invitation from someone else has its organizer on it.
    !organizer;
  const answer = text(raw.responseStatus?.response);
  return {
    key: keyOf("microsoft", account, calendar.id, text(raw.id)),
    provider: "microsoft",
    account,
    calendarId: calendar.id,
    calendar: calendar.name,
    calendarReadOnly: calendar.readOnly,
    id: text(raw.id),
    title: oneLine(text(raw.subject) || "(No title)", 200),
    allDay,
    start,
    end,
    firstDay,
    lastDay,
    place: oneLine(text(raw.location?.displayName), 200),
    hasOthers,
    organizer,
    response: organizer
      ? "organizer"
      : answer === "accepted"
        ? "accepted"
        : answer === "tentativelyAccepted"
          ? "tentative"
          : answer === "declined"
            ? "declined"
            : "none",
    etag: text(raw["@odata.etag"]) || text(raw.changeKey),
    recurring: raw.type === "occurrence" || raw.type === "exception",
    notes: notesOf(raw.bodyPreview) || undefined,
  };
}

export async function microsoftEvents(
  json: Json,
  account: string,
  span: { start: number; end: number },
  zone: string,
  signal?: AbortSignal,
): Promise<{ calendars: CalendarInfo[]; events: EventRow[] }> {
  const calendars = await microsoftCalendars(json, account, signal);
  const events: EventRow[] = [];
  for (const calendar of calendars) {
    let url: string | null =
      `${GRAPH}/me/calendars/${enc(calendar.id)}/calendarView?${new URLSearchParams({
        startDateTime: new Date(span.start).toISOString(),
        endDateTime: new Date(span.end).toISOString(),
        $select:
          "id,subject,start,end,isAllDay,isCancelled,location,isOrganizer,attendees,hideAttendees,responseStatus,bodyPreview,type",
        $top: "100",
        $orderby: "start/dateTime",
      })}`;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const { status, body } = await json(url, signal, zone);
      if (status !== 200) refused("Microsoft Calendar", status);
      for (const raw of Array.isArray(body.value) ? body.value : []) {
        const row = microsoftEvent(raw, calendar, account, zone);
        if (row) events.push(row);
      }
      url = text(body["@odata.nextLink"]) || null;
    }
  }
  return { calendars, events };
}

/**
 * The day a To Do due date is on here. Outlook gives it as a moment (midnight where it was set) with the zone it is told in, usually
 * UTC; with no zone, or one Intl doesn't know, the date as written.
 */
export function dueDay(due: any, zone: string): string {
  const raw = text(due?.dateTime);
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return "";
  const named = text(due.timeZone);
  const at = named && validZone(named) ? instantOf(raw, named) : NaN;
  return Number.isFinite(at) ? dayOf(at, zone) : raw.slice(0, 10);
}
/** One To Do task as a row; null for one with no id. */
export function microsoftTodo(
  raw: any,
  account: string,
  list: { id: string; name: string; shared: boolean },
  zone: string,
): TodoRow | null {
  if (!text(raw?.id)) return null;
  return {
    key: keyOf("microsoft", account, list.id, text(raw.id)),
    provider: "microsoft",
    account,
    listId: list.id,
    list: list.name,
    id: text(raw.id),
    title: oneLine(text(raw.title) || "(No title)", 200),
    due: dueDay(raw.dueDateTime, zone),
    done: raw.status === "completed",
    shared: list.shared,
    ...(raw.recurrence ? { repeats: true } : {}),
    etag: text(raw["@odata.etag"]),
    notes: notesOf(raw.body?.content, 600, raw.body?.contentType === "html") || undefined,
    notesHash: notesHashOf(raw.body?.content, raw.body?.contentType === "html"),
  };
}
export async function microsoftTodos(
  json: Json,
  account: string,
  zone: string,
  done: boolean,
  signal?: AbortSignal,
): Promise<TodoRow[]> {
  // No `$select` on To Do: it answered 400 on a real account.
  const lists = await json(`${GRAPH}/me/todo/lists`, signal);
  if (lists.status !== 200) refused("Microsoft To Do", lists.status);
  const rows: TodoRow[] = [];
  for (const list of todoCollection(lists.body, "value", "Microsoft To Do").slice(0, 25)) {
    const listId = text(list.id);
    if (!listId) continue;
    const name = oneLine(text(list.displayName) || "Tasks", 120);
    let url: string | null = `${GRAPH}/me/todo/lists/${enc(listId)}/tasks?${new URLSearchParams({
      $top: "100",
      ...(done ? {} : { $filter: "status ne 'completed'" }),
    })}`;
    for (let page = 0; url && page < (done ? MAX_PAGES : MAX_TODO_PAGES); page++) {
      const { status, body } = await json(url, signal);
      if (status !== 200) refused("Microsoft To Do", status);
      for (const raw of todoCollection(body, "value", "Microsoft To Do")) {
        const row = microsoftTodo(
          raw,
          account,
          { id: listId, name, shared: list.isShared === true },
          zone,
        );
        if (row && (done || !row.done)) rows.push(row);
      }
      url = text(body["@odata.nextLink"]) || null;
    }
  }
  return rows;
}

/** The days an event is on, within a window: its first day to its last, cut to from..to. */
export function daysOnWindow(
  event: Pick<EventRow, "firstDay" | "lastDay">,
  from: string,
  to: string,
) {
  const first = event.firstDay < from ? from : event.firstDay;
  const last = event.lastDay > to ? to : event.lastDay;
  return first <= last ? [first, last] : null;
}
/** Minutes after midnight an event starts and ends on one day of it, for a card's time. */
export function minutesOnDay(event: EventRow, day: string, zone: string) {
  const dayStart = startOfDay(day, zone);
  const dayEnd = startOfDay(addDays(day, 1), zone);
  return {
    // The clock's time, not the minutes gone by: on a day the clocks change, 09:00 is still 09:00.
    start: event.start <= dayStart ? 0 : minutesOf(event.start, zone),
    end:
      event.end >= dayEnd ? 24 * 60 : minutesOf(Math.max(event.end, event.start), zone) || 24 * 60,
  };
}
