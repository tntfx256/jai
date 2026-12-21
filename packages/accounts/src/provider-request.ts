// The one way JAI reaches an account's API (docs/planner-plan.md, "Nothing is ever sent", guard e). A request is made only if its method,
// host and path are on the provider's list below, so no code path, a bug included, reaches an endpoint that sends mail or an invitation
// with a token that is allowed to. There is no send, reply or forward on any list. The token endpoints of sign-in are not here: they
// carry no account's data.
//
// Each part of the Planner adds the pairs it needs to its provider's list, with a test; nothing is allowed because a later part might want it.

export type ProviderName = "google" | "microsoft";
type Fetch = typeof globalThis.fetch;
/**
 * The fields a write's body may hold, by name at every depth: `true` is a plain value, an object the fields of a nested one, and a
 * one-item array a list whose every item is that.
 */
type Field = true | Fields | readonly [true | Fields];
type Fields = { readonly [name: string]: Field };
type Rule = {
  method: string;
  host: string;
  path: RegExp;
  /** For a write: the query it must carry, exactly, and nothing else ("" or left out: none). A read's query is free. */
  query?: string;
  /** For a write: what its body may hold. Left out: no body. */
  body?: Fields;
  /** For the answer to an invitation: the body is exactly this. */
  exact?: string;
  /** For a write: one exact other shape of body that is allowed beside the field list, checked whole. */
  also?: (body: unknown, path: string) => boolean;
  /** For a write: a body that passes the field list and is refused all the same. */
  deny?: (body: any) => boolean;
  /** An Outlook move: its destination is looked up before it leaves (closedFolder). */
  folder?: boolean;
  /** The request must name the version it changes (`If-Match`). Everything that changes or removes an item does. */
  ifMatch?: boolean;
};

/** A Gmail id (a message's, a thread's): letters, digits, "-" and "_". */
const ID = "[A-Za-z0-9_-]+";
const GMAIL = "/gmail/v1/users/me";
/** A message's id in a path that writes: never one of the words that name a sending or importing endpoint. */
const MAIL_ID = "(?!(?:send|import|insert|batch[A-Za-z]*)(?:/|$))[A-Za-z0-9_-]+";
const GMAIL_HOST = "gmail.googleapis.com";
/** A Google Calendar id (an address, `…@group.calendar.google.com`, or `en.turkish#holiday@…` with its `#` as %23). The wrapper refuses an encoded slash, dot or backslash anywhere. */
const CALENDAR = "[A-Za-z0-9._~@=+%-]+";
/** A Microsoft Graph id: base64url, with `=` and a possible %3D. */
const GRAPH_ID = "[A-Za-z0-9_=%-]+";

// What a write may carry (docs/planner-plan.md, guard a): there is no `attendees`, guest or recipient field on any of these, so a write
// can't invite anyone whatever a caller passes. The one exception is the account's own answer to a Google invitation (ownAnswer).
const GOOGLE_TIME: Fields = { date: true, dateTime: true, timeZone: true };
const GOOGLE_EVENT: Fields = {
  summary: true,
  location: true,
  description: true,
  start: GOOGLE_TIME,
  end: GOOGLE_TIME,
};
const GOOGLE_TASK: Fields = { title: true, notes: true, due: true, status: true, completed: true };
const GRAPH_TIME: Fields = { dateTime: true, timeZone: true };
const GRAPH_BODY: Fields = { contentType: true, content: true };
const GRAPH_EVENT: Fields = {
  subject: true,
  location: { displayName: true },
  body: GRAPH_BODY,
  start: GRAPH_TIME,
  end: GRAPH_TIME,
  isAllDay: true,
};
const GRAPH_TASK: Fields = { title: true, body: GRAPH_BODY, dueDateTime: GRAPH_TIME, status: true };

// Mail (part 5): a draft, a message's read and flag state, and where it is. A draft names its recipients, and nothing here sends it:
// there is no send, reply or forward path for either provider, no folder rule, no mailbox setting and no batch call.
const GMAIL_LABELS: Fields = { addLabelIds: [true], removeLabelIds: [true] };
const GMAIL_DRAFT: Fields = { message: { raw: true } };
const GRAPH_RECIPIENTS: Field = [{ emailAddress: { address: true, name: true } }];
const GRAPH_DRAFT: Fields = {
  subject: true,
  body: { contentType: true, content: true },
  toRecipients: GRAPH_RECIPIENTS,
  ccRecipients: GRAPH_RECIPIENTS,
  bccRecipients: GRAPH_RECIPIENTS,
};
const GRAPH_MARK: Fields = { isRead: true, flag: { flagStatus: true } };
/** Folders nothing is ever moved to: Outbox is where mail waits to be sent, Drafts where it is sent from, and the rest would lose it. */
const NO_MOVE =
  /^(outbox|drafts|recoverableitems|msgfolderroot|searchfolders|conflicts|syncissues|localfailures|serverfailures)/i;

/** The well-known names a move may give as they are. Any other destination is an id, or another name, and is looked up. */
const MOVE_TO = /^(inbox|archive|junkemail|deleteditems|sentitems)$/i;
const FOLDER_ID = /^[A-Za-z0-9_=-]+$/;

/**
 * Whether a move's destination is Outbox or Drafts under an id, asked as the move's own account: the folder's id as Outlook gives it is
 * compared with theirs. A lookup that fails counts as yes, so nothing moves to a folder that isn't known.
 */
async function closedFolder(request: Fetch, destination: string, init: RequestInit | undefined) {
  if (MOVE_TO.test(destination)) return false;
  if (!FOLDER_ID.test(destination)) return true;
  const idOf = async (folder: string): Promise<string> => {
    try {
      const response = await request(
        `https://graph.microsoft.com/v1.0/me/mailFolders/${encodeURIComponent(folder)}?$select=id`,
        { method: "GET", headers: init?.headers, signal: init?.signal, redirect: "error" },
      );
      const body = (response.status === 200 ? await response.json() : null) as {
        id?: unknown;
      } | null;
      return typeof body?.id === "string" ? body.id : "";
    } catch {
      return "";
    }
  };
  const [to, outbox, drafts] = await Promise.all([destination, "outbox", "drafts"].map(idOf));
  return !to || !outbox || !drafts || to === outbox || to === drafts;
}

const ANSWERS = new Set(["accepted", "tentative", "declined"]);
const keys = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).sort().join()
    : "";

/**
 * The one time a write names a guest: answering an invitation on Google Calendar, the single exception to guard (a). The body is
 * exactly `attendeesOmitted: true` (so Google updates this guest's answer and leaves the others as they are) and one entry, which is
 * the calendar the event is written in, with its answer and nothing else. It goes out as every event change does: with
 * `sendUpdates=none` and under the version that was read.
 */
function ownAnswer(body: unknown, path: string): boolean {
  if (keys(body) !== "attendees,attendeesOmitted") return false;
  const { attendees, attendeesOmitted } = body as { attendees: unknown; attendeesOmitted: unknown };
  if (attendeesOmitted !== true || !Array.isArray(attendees) || attendees.length !== 1)
    return false;
  if (keys(attendees[0]) !== "email,responseStatus") return false;
  const { email, responseStatus } = attendees[0] as { email: unknown; responseStatus: unknown };
  // /calendar/v3/calendars/{calendar}/events/{id}
  let calendar = "";
  try {
    calendar = decodeURIComponent(path.split("/")[4] ?? "");
  } catch {
    return false;
  }
  return (
    calendar.includes("@") &&
    typeof email === "string" &&
    email.toLowerCase() === calendar.toLowerCase() &&
    ANSWERS.has(responseStatus as string)
  );
}

/** Google Calendar tells no guest of a write, set on every one and never left to its default. */
const NO_UPDATES = "?sendUpdates=none";
const GOOGLE_API = "www.googleapis.com";
const GOOGLE_EVENTS = `^/calendar/v3/calendars/${CALENDAR}/events`;
const GOOGLE_TASKS = `^/tasks/v1/lists/${ID}/tasks`;
const GRAPH_EVENTS = `^/v1\\.0/me/calendars/${GRAPH_ID}/events`;
const GRAPH_TASKS = `^/v1\\.0/me/todo/lists/${GRAPH_ID}/tasks`;

/** An item's read, change and removal, and a new one in its collection. */
const item = (
  host: string,
  collection: string,
  id: string,
  body: Fields,
  query?: string,
  also?: Rule["also"],
): Rule[] => [
  { method: "GET", host, path: new RegExp(`${collection}/${id}$`) },
  {
    method: "POST",
    host,
    path: new RegExp(`${collection}$`),
    body,
    ...(query ? { query } : {}),
  },
  {
    method: "PATCH",
    host,
    path: new RegExp(`${collection}/${id}$`),
    body,
    ifMatch: true,
    ...(query ? { query } : {}),
    ...(also ? { also } : {}),
  },
  {
    method: "DELETE",
    host,
    path: new RegExp(`${collection}/${id}$`),
    ifMatch: true,
    ...(query ? { query } : {}),
  },
];

const rules: Record<ProviderName, readonly Rule[]> = {
  google: [
    // Part 1: the email schedules' watcher, and the address behind a Gmail token.
    { method: "GET", host: "gmail.googleapis.com", path: new RegExp(`^${GMAIL}/profile$`) },
    { method: "GET", host: "gmail.googleapis.com", path: new RegExp(`^${GMAIL}/history$`) },
    { method: "GET", host: "gmail.googleapis.com", path: new RegExp(`^${GMAIL}/messages/${ID}$`) },
    // Part 5: mail. Search, labels, a message's labels and trash, and a new draft.
    { method: "GET", host: GMAIL_HOST, path: new RegExp(`^${GMAIL}/messages$`) },
    { method: "GET", host: GMAIL_HOST, path: new RegExp(`^${GMAIL}/labels$`) },
    {
      method: "POST",
      host: GMAIL_HOST,
      path: new RegExp(`^${GMAIL}/messages/${MAIL_ID}/modify$`),
      body: GMAIL_LABELS,
    },
    { method: "POST", host: GMAIL_HOST, path: new RegExp(`^${GMAIL}/messages/${MAIL_ID}/trash$`) },
    {
      method: "POST",
      host: GMAIL_HOST,
      path: new RegExp(`^${GMAIL}/messages/${MAIL_ID}/untrash$`),
    },
    { method: "POST", host: GMAIL_HOST, path: new RegExp(`^${GMAIL}/drafts$`), body: GMAIL_DRAFT },
    // Part 2: the Planner's reads. Calendars and their events, task lists and their tasks. GET only.
    {
      method: "GET",
      host: "www.googleapis.com",
      path: /^\/calendar\/v3\/users\/me\/calendarList$/,
    },
    {
      method: "GET",
      host: "www.googleapis.com",
      path: new RegExp(`^/calendar/v3/calendars/${CALENDAR}/events$`),
    },
    { method: "GET", host: "tasks.googleapis.com", path: /^\/tasks\/v1\/users\/@me\/lists$/ },
    {
      method: "GET",
      host: "tasks.googleapis.com",
      path: new RegExp(`^/tasks/v1/lists/${ID}/tasks$`),
    },
    // Part 4: one event and one task, read, made, changed and removed. No send, move, import or guest path.
    ...item(GOOGLE_API, GOOGLE_EVENTS, ID, GOOGLE_EVENT, NO_UPDATES, ownAnswer),
    ...item("tasks.googleapis.com", GOOGLE_TASKS, ID, GOOGLE_TASK),
  ],
  microsoft: [
    // Part 1: who signed in. (The sign-in's id token says it too; this is the check against Graph.)
    { method: "GET", host: "graph.microsoft.com", path: /^\/v1\.0\/me$/ },
    // Part 2: the Planner's reads. Calendars and their views of a span, To Do lists and their tasks. GET only.
    { method: "GET", host: "graph.microsoft.com", path: /^\/v1\.0\/me\/calendars$/ },
    {
      method: "GET",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/calendars/${GRAPH_ID}/calendarView$`),
    },
    { method: "GET", host: "graph.microsoft.com", path: /^\/v1\.0\/me\/todo\/lists$/ },
    {
      method: "GET",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/todo/lists/${GRAPH_ID}/tasks$`),
    },
    // Part 5: mail. Search and folders, a message, a new draft, its read and flag state, and a move (which is also Trash).
    { method: "GET", host: "graph.microsoft.com", path: /^\/v1\.0\/me\/messages$/ },
    {
      method: "GET",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/messages/${GRAPH_ID}$`),
    },
    { method: "GET", host: "graph.microsoft.com", path: /^\/v1\.0\/me\/mailFolders$/ },
    {
      method: "GET",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/mailFolders/${GRAPH_ID}$`),
    },
    {
      method: "GET",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/mailFolders/${GRAPH_ID}/messages$`),
    },
    {
      method: "POST",
      host: "graph.microsoft.com",
      path: /^\/v1\.0\/me\/messages$/,
      body: GRAPH_DRAFT,
    },
    {
      method: "PATCH",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/messages/${GRAPH_ID}$`),
      body: GRAPH_MARK,
    },
    {
      method: "POST",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/messages/${GRAPH_ID}/move$`),
      body: { destinationId: true },
      deny: (body) => typeof body.destinationId !== "string" || NO_MOVE.test(body.destinationId),
      folder: true,
    },
    // Part 4: one event under its own calendar (so the calendar whose ownership was checked is the one written) and one task.
    ...item("graph.microsoft.com", GRAPH_EVENTS, GRAPH_ID, GRAPH_EVENT),
    ...item("graph.microsoft.com", GRAPH_TASKS, GRAPH_ID, GRAPH_TASK),
    // An answer to an invitation tells no one (`sendResponse` false, in the body that must be exactly that). Graph has no per-calendar form.
    ...["accept", "tentativelyAccept", "decline"].map((answer): Rule => ({
      method: "POST",
      host: "graph.microsoft.com",
      path: new RegExp(`^/v1\\.0/me/events/${GRAPH_ID}/${answer}$`),
      exact: '{"sendResponse":false}',
      ifMatch: true,
    })),
  ],
};

/** Whether every name in `value`, at every depth, is one the rule lists, with plain values where it says so. */
function within(value: unknown, fields: Fields): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([name, part]) => {
    if (!Object.hasOwn(fields, name)) return false;
    const rule = fields[name];
    if (part === null) return true;
    if (Array.isArray(rule))
      return (
        Array.isArray(part) &&
        part.every((item) =>
          rule[0] === true ? item !== null && typeof item !== "object" : within(item, rule[0]),
        )
      );
    return rule === true ? typeof part !== "object" : within(part, rule as Fields);
  });
}

/**
 * The body a write sends: the caller's JSON re-written from what was checked (so a doubled name can't say one thing to this check and
 * another to the server), or nothing where the rule takes none. Null when it isn't allowed.
 */
function writeBody(rule: Rule, body: unknown, path: string): { body?: string } | null {
  if (!rule.body && !rule.exact) return body === undefined || body === null ? {} : null;
  if (typeof body !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const clean = JSON.stringify(parsed);
  if (rule.exact) return clean === rule.exact ? { body: clean } : null;
  if (rule.also?.(parsed, path)) return { body: clean };
  return within(parsed, rule.body!) && !rule.deny?.(parsed) ? { body: clean } : null;
}

/** Thrown, before any request leaves, for a request the provider's list doesn't allow. It names the method and path, never a token. */
export class ProviderRequestRefused extends Error {
  constructor(provider: ProviderName, method: string, where: string) {
    super(`JAI doesn't make this ${provider} request: ${method} ${where}.`);
    this.name = "ProviderRequestRefused";
  }
}

// Headers that make a server read a POST as another method, which would get around the method on the list.
const OVERRIDES = new Set(["x-http-method", "x-http-method-override", "x-method-override"]);

function headerNames(headers: RequestInit["headers"]): string[] {
  if (!headers) return [];
  if (headers instanceof Headers) return [...headers.keys()];
  if (Array.isArray(headers)) return headers.map(([name]) => String(name));
  return Object.keys(headers);
}

/**
 * Checks a request against the provider's list and, if it is allowed, makes it with `request`. Only a string or URL is taken (a Request
 * object could carry another method or address); the URL must be https, on a listed host, with no credentials, port, dot segments,
 * doubled or encoded slashes, backslashes or characters outside printable ASCII. A write is held to its rule too: its exact query, the
 * fields of its body, the version it changes, and no redirect (which would carry it somewhere not on the list).
 */
export function guardedFetch(provider: ProviderName, request: Fetch = globalThis.fetch): Fetch {
  return async (input, supplied) => {
    // AccountSession carries a host-only fence through this guard. Strip it before the network transport.
    const { check, ...init } = (supplied ?? {}) as RequestInit & { check?: () => void };
    check?.();
    const method = String(init?.method ?? "GET").toUpperCase();
    if (typeof input !== "string" && !(input instanceof URL))
      throw new ProviderRequestRefused(provider, method, "(not an address)");
    const raw = String(input);
    const shown = raw.split("?")[0].slice(0, 120);
    const refuse = (): never => {
      throw new ProviderRequestRefused(provider, method, shown);
    };
    if (!/^[\x21-\x7e]+$/.test(raw)) refuse();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return refuse();
    }
    const rawPath = raw.slice(raw.indexOf("//") + 2).split(/[?#]/)[0];
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      /%(2e|2f|5c|00)/i.test(url.pathname) ||
      rawPath.includes("\\") ||
      rawPath.includes("//") ||
      url.pathname.split("/").some((part) => part === "." || part === "..") ||
      rawPath.split("/").some((part) => part === "." || part === "..")
    )
      refuse();
    if (headerNames(init?.headers).some((name) => OVERRIDES.has(name.toLowerCase()))) refuse();
    const rule = rules[provider].find(
      (r) => r.method === method && r.host === url.hostname && r.path.test(url.pathname),
    );
    if (!rule) return refuse();
    if (method === "GET") {
      check?.();
      return request(url.href, init);
    }
    if (url.search !== (rule.query ?? "")) refuse();
    if (rule.ifMatch) {
      const version = new Headers(init?.headers).get("if-match")?.trim();
      if (!version || version === "*") refuse();
    }
    const sent = writeBody(rule, init?.body, url.pathname);
    if (!sent) return refuse();
    if (rule.folder && (await closedFolder(request, JSON.parse(sent.body!).destinationId, init)))
      return refuse();
    check?.();
    return request(url.href, { ...init, ...sent, method, redirect: "error" });
  };
}

/** The method and path pairs a provider allows, for tests and for reading. */
export function allowedRequests(provider: ProviderName): string[] {
  return rules[provider].map((r) => `${r.method} ${r.host}${r.path.source}`);
}
