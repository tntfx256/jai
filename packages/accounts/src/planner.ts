// The Planner in the main process (docs/planner-plan.md, part 2): reads events and todos from the connected Google and Microsoft accounts,
// keeps what it read in the cache, and answers two askers: the engine's `calendar_read` and `todo_read` tools, and the cards in the
// Planner's chat, which are drawn from this store, not from what a tool once returned.
//
// It also makes the changes (planner-writes.ts, part 4), each held to the no-send rule there and in the request wrapper.
import { settleDefaults } from "./account-defaults.ts";
import { AccountReconnectError } from "./account-session.ts";
import { createEmail, isMailOp, type MailRow, type MailSearch } from "./email.ts";
import type { AccountView } from "./google.ts";
import type { GoogleAccounts } from "./google.ts";
import type { MicrosoftAccounts } from "./microsoft.ts";
import type { PlannerCache } from "./planner-cache.ts";
import { REMINDERS_ACCOUNT, REMINDERS_LEFT_OUT, type RemindersSource } from "./reminders-types.ts";
import {
  WriteRefused,
  createPlannerWrites,
  type Send,
  type WriteOptions,
} from "./planner-writes.ts";
import type { AccountDefaults, PlannerChange, PlannerOp } from "@jai/plugin-api/contracts";
import {
  ReadError,
  daysOnWindow,
  googleEvents,
  googleTodos,
  microsoftEvents,
  microsoftTodos,
  minutesOnDay,
  oneLine,
  overdueSignature,
  overdueTodoKey,
  keyFor,
  todoAccountKey,
  signatureOf,
  type CalendarInfo,
  type EventRow,
  type Json,
  type TodoRow,
} from "./planner-sources.ts";
import {
  clockAt,
  dayOf,
  eachDay,
  isDay,
  macZone,
  spanOf,
  today,
  validZone,
} from "@jai/engine/zoned-time";
import {
  plannerOp,
  type CalendarReadInput,
  type PlannerCapability,
  type TodoReadInput,
} from "@jai/engine/tools/planner";

/** How long a read is trusted without asking the provider again, so many cards drawn together make one request each. */
export const FRESH_MS = 30_000;
const TIMEOUT_MS = 20_000;

export type IssueKind = "signed-out" | "offline" | "not-saved" | "failed" | "no-access";
export type Issue = {
  account: string;
  provider: "google" | "microsoft" | "apple";
  kind: IssueKind;
  message: string;
};

export type EventsRead = {
  from: string;
  to: string;
  zone: string;
  events: EventRow[];
  calendars: (CalendarInfo & { account: string; provider: "google" | "microsoft" })[];
  issues: Issue[];
  /** How many accounts could be asked for events. */
  accounts: number;
  /** When the oldest part was read. */
  asOf: number;
  /** Some part is from the cache because the network failed. */
  offline: boolean;
};
export type TodosRead = {
  todos: (TodoRow & { group: "overdue" | "range" | "none" })[];
  /** The days asked for have today in them, or none were asked for: only then is anything overdue, and are copies one row. */
  current: boolean;
  /** Accounts that supplied current todos, apart from other card reads and offline fallbacks. */
  sources: Map<string, () => boolean>;
  /** No account has a list a todo could be added to: Apple Reminders isn't one. */
  noList: boolean;
  /** What `todo_read` says of Apple Reminders: searched, or why not. Absent where the host has none. */
  reminders?: string;
  /** Every row that was read, before the days asked for cut them: a repeating todo's copies are counted from these. */
  all: TodoRow[];
  issues: Issue[];
  accounts: number;
  asOf: number;
  offline: boolean;
};

export type CardEvent = {
  key: string;
  title: string;
  /** The first day of the window it is on, and the days it covers there. */
  day: string;
  days: number;
  /** Minutes after midnight on that first day, absent for an all-day event. */
  start?: number;
  end?: number;
  /** A timed event that goes past its first day: its last day in the window, and when it ends on it. */
  last?: string;
  lastEnd?: number;
  calendar: string;
  account: string;
  place: string;
  recurring: boolean;
  hasOthers: boolean;
  organizer: boolean;
  response: EventRow["response"];
  /** Why JAI doesn't change it, or null (guard b). */
  locked: null | "others" | "organizer" | "calendar" | "special";
};
export type CardTodo = {
  todoAccount?: string;
  overdueKey?: string;
  doneRevision?: number;
  key: string;
  title: string;
  due: string;
  list: string;
  account: string;
  done: boolean;
  shared: boolean;
  group: "overdue" | "range" | "none";
  /** Why JAI doesn't change it, beyond `shared`: it is from Apple Reminders. */
  readOnly?: "reminders";
  /** More than one: the overdue copies of a repeating todo this row stands for; its key and due are the earliest's. */
  copies?: number;
  /** The task itself says it repeats (Microsoft): without it, copies are only taken to be so for being alike. */
  repeats?: boolean;
  /** For such a row, the latest copy's due: what a short list of overdue todos is ordered by. */
  latest?: string;
  /** How many later copies still to come this row stands in front of (the Todos pane only). */
  later?: number;
};
export type CardData = {
  kind: "day" | "span" | "event" | "todos";
  from: string;
  to: string;
  zone: string;
  today: string;
  /** No account is connected for it. */
  none: boolean;
  /** A todos card or pane with nowhere to add to (only Apple Reminders is connected). */
  noList?: boolean;
  offline: boolean;
  asOf: number;
  issues: Issue[];
  calendars: {
    id: string;
    name: string;
    account: string;
    provider: "google" | "microsoft";
    readOnly: boolean;
  }[];
  events: CardEvent[];
  todos: CardTodo[];
  todoSources?: string[];
  /** Open todo IDs hidden behind the visible overdue group rows. */
  hiddenTodoCopies?: { key: string; overdueKey: string; doneRevision?: number }[];
  /** For an event card: the event is not in the window any more, and the read was whole. */
  gone?: boolean;
  /** For an event card: the key asked for. */
  event?: string;
};

export interface PlannerOptions {
  google: Pick<GoogleAccounts, "list" | "getUrl"> & Partial<Pick<GoogleAccounts, "send">>;
  microsoft: Pick<MicrosoftAccounts, "list" | "get"> & Partial<Pick<MicrosoftAccounts, "send">>;
  cache: PlannerCache;
  /** Apple Reminders on this Mac, read beside the accounts' todo lists. */
  reminders?: RemindersSource;
  now?: () => number;
  zone?: () => string;
  /** The stored default accounts, settled over these (accounts.ts). Without it, the first of each provider as they are listed. */
  defaults?: (views: AccountView[]) => Promise<AccountDefaults>;
  /** Called after a read changed what the store holds, so the cards on screen draw it again. */
  changed?: () => void;
  /** Told of each change the user made themselves in the window. */
  told?: (change: PlannerChange) => void;
  /** A pause before asking a provider again, when it said to slow down. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A repeating todo's overdue copies (due before today, and alike: signatureOf) as one row: the earliest due, which it has been overdue
 * since, with how many there are and the latest due. `all` is every row read, where the days asked for cut `todos` shorter.
 */
export function collapseOverdue<T extends TodoRow>(
  todos: readonly T[],
  today: string,
  all: readonly TodoRow[] = todos,
): (T & { copies?: number; latest?: string })[] {
  const alike = (t: TodoRow) => overdueSignature(t, today);
  const groups = new Map<string, { first: string; key: string; latest: string; count: number }>();
  for (const todo of all) {
    const signature = alike(todo);
    if (!signature) continue;
    const group = groups.get(signature);
    if (!group)
      groups.set(signature, { first: todo.due, key: todo.key, latest: todo.due, count: 1 });
    else {
      group.count++;
      if (todo.due < group.first) Object.assign(group, { first: todo.due, key: todo.key });
      if (todo.due > group.latest) group.latest = todo.due;
    }
  }
  return todos.flatMap((todo) => {
    const signature = alike(todo);
    const group = signature ? groups.get(signature) : undefined;
    if (!group || group.count === 1) return [todo];
    // The earliest is never cut: overdue copies are only gathered where all of them are shown (TodosRead.current).
    return group.key === todo.key ? [{ ...todo, copies: group.count, latest: group.latest }] : [];
  });
}

/**
 * The Todos pane's Upcoming (docs/design/planner-panes.md): of a repeating todo's copies due after today (signatureOf), only the next one,
 * which says in `later` how many it stands in front of, so none is left out silently. `copies` is not set: ticking or deleting the row
 * changes that copy alone.
 */
export function nextUpcoming<T extends TodoRow>(
  todos: readonly T[],
  today: string,
): (T & { later?: number })[] {
  const alike = (t: TodoRow) => (!t.done && t.due > today ? signatureOf(t) : null);
  const next = new Map<string, { due: string; key: string; later: number }>();
  for (const todo of todos) {
    const signature = alike(todo);
    if (!signature) continue;
    const group = next.get(signature);
    if (!group) next.set(signature, { due: todo.due, key: todo.key, later: 0 });
    else if (todo.due < group.due) Object.assign(group, { due: todo.due, key: todo.key });
  }
  for (const todo of todos) {
    const signature = alike(todo);
    const group = signature ? next.get(signature) : undefined;
    if (group && todo.due > group.due) group.later++;
  }
  return todos.flatMap((todo) => {
    const signature = alike(todo);
    const group = signature ? next.get(signature) : undefined;
    if (!group) return [todo];
    if (todo.due > group.due) return [];
    return [group.key === todo.key && group.later ? { ...todo, later: group.later } : todo];
  });
}

/** A read's rows as they are shown: where today is, a repeating todo's overdue copies are one of them. */
const oneRowEach = (read: TodosRead, today: string): TodosRead["todos"] =>
  read.current ? collapseOverdue(read.todos, today, read.all) : read.todos;

const lock = (e: EventRow): CardEvent["locked"] =>
  e.hasOthers
    ? "others"
    : !e.organizer
      ? "organizer"
      : e.calendarReadOnly
        ? "calendar"
        : e.special
          ? "special"
          : null;

/** A failure of the network itself, as opposed to an answer of the provider. */
function offline(error: unknown): boolean {
  if (error instanceof ReadError || error instanceof AccountReconnectError) return false;
  const e = error as { name?: string; code?: string; cause?: { code?: string } } | undefined;
  const code = e?.code ?? e?.cause?.code ?? "";
  return (
    e?.name === "TimeoutError" ||
    e instanceof TypeError ||
    /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETDOWN|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|UND_ERR)/.test(
      code,
    )
  );
}

export function createPlanner({
  google,
  microsoft,
  cache,
  reminders,
  now = Date.now,
  zone = macZone,
  defaults = async (views) => settleDefaults(views, null),
  changed,
  told,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: PlannerOptions) {
  const known = new Map<string, EventRow | TodoRow>();
  const remember = (row: EventRow | TodoRow) => {
    known.delete(row.key);
    known.set(row.key, row);
    if (known.size > 5_000) known.delete(known.keys().next().value!);
  };
  // How many times each account was written to. A read that began before the latest write may hold what is gone: it is not joined, and
  // not kept.
  const writeCount = new Map<string, number>();
  const written = (accountId: string) => writeCount.get(accountId) ?? 0;
  const invalidateAccount = (accountId: string) => {
    writeCount.set(accountId, written(accountId) + 1);
    cache.stale(accountId);
    changed?.();
  };
  let todoRevision = 0;
  const todoDone = new Map<string, { revision: number; done: boolean }>();
  /** A later known change to this todo can explain a contradiction. An unrelated write cannot. */
  function recordTodoDone(change: PlannerChange) {
    if (change.kind !== "todo" || (change.state !== "done" && change.state !== "undone")) return;
    const done = (change.state === "undone" ? change.before : change.after)?.done;
    if (typeof done !== "boolean" || change.action === "create" || change.action === "delete")
      return;
    const keys = change.copies?.map((copy) =>
      keyFor(change.provider, change.account, change.container, copy.id),
    ) ?? [change.key];
    if (!keys.length) return;
    const revision = ++todoRevision;
    for (const key of keys) {
      todoDone.delete(key);
      todoDone.set(key, { revision, done });
    }
    while (todoDone.size > 5000) todoDone.delete(todoDone.keys().next().value!);
    return { revision, ...(change.copies ? { copies: keys } : {}) };
  }
  const inflight = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const running = inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const made = run().finally(() => inflight.delete(key));
    inflight.set(key, made);
    return made;
  };

  async function accountViews(only?: string): Promise<AccountView[]> {
    const views = [...(await google.list()), ...(await microsoft.list())];
    const wanted = only?.trim().toLowerCase();
    return views
      .filter((v) => !wanted || v.address.toLowerCase() === wanted)
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.address.localeCompare(b.address));
  }
  const jsonOf = (view: AccountView, signal?: AbortSignal): Json => {
    const limit = (s?: AbortSignal) =>
      s ? AbortSignal.any([s, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
    return view.provider === "google"
      ? (url, s) => google.getUrl(view.address, url, limit(s ?? signal))
      : (url, s, z) => microsoft.get(view.id, url, limit(s ?? signal), z);
  };
  const issue = (view: AccountView, kind: IssueKind, message: string): Issue => ({
    account: view.address,
    provider: view.provider,
    kind,
    message,
  });
  /** What to say of an account that couldn't be read, from what went wrong. */
  function failure(view: AccountView, error: unknown): Issue {
    if (error instanceof AccountReconnectError)
      return issue(view, "signed-out", `Couldn’t read ${view.address}: it is signed out.`);
    if (offline(error)) return issue(view, "offline", `Couldn’t reach ${view.address}.`);
    if (error instanceof ReadError)
      return issue(view, "failed", `Couldn’t read ${view.address}: ${error.message}`);
    return issue(view, "failed", `Couldn’t read ${view.address}.`);
  }

  // ---- Events ----

  async function readEvents(
    input: { from: string; to: string; zone?: string; account?: string; fresh?: boolean },
    signal?: AbortSignal,
  ): Promise<EventsRead> {
    const z = input.zone && validZone(input.zone) ? input.zone : zone();
    const { from, to } = input;
    const span = spanOf(from, to, z);
    const key = `${from}|${to}|${z}`;
    const views = await accountViews(input.account);
    const events: EventRow[] = [];
    const calendars: EventsRead["calendars"] = [];
    const issues: Issue[] = [];
    let asOf = now(),
      off = false,
      asked = 0;
    await Promise.all(
      views.map(async (view) => {
        if (view.state === "reconnect") {
          issues.push(
            issue(view, "signed-out", `Couldn’t read ${view.address}: it is signed out.`),
          );
          return;
        }
        if (!view.blocks.calendar) return;
        asked++;
        const cached = cache.window(view.id, key);
        const useCache = (reason: Issue | null) => {
          if (!cached) return false;
          events.push(...cached.events);
          calendars.push(
            ...cached.calendars.map((c) => ({
              ...c,
              account: view.address,
              provider: view.provider,
            })),
          );
          asOf = Math.min(asOf, cached.at);
          if (reason) off = true;
          return true;
        };
        if (!input.fresh && cached && now() - cached.at < FRESH_MS) {
          useCache(null);
          return;
        }
        const before = written(view.id);
        try {
          const read = await once(`events|${view.id}|${before}|${key}`, async () => {
            const json = jsonOf(view, signal);
            const got =
              view.provider === "google"
                ? await googleEvents(json, view.address, span, z, signal)
                : await microsoftEvents(json, view.address, span, z, signal);
            return got;
          });
          if (written(view.id) === before) {
            cache.putWindow(view.id, key, { at: now(), ...read });
            changed?.();
            for (const row of read.events) remember(row);
          }
          events.push(...read.events);
          calendars.push(
            ...read.calendars.map((c) => ({
              ...c,
              account: view.address,
              provider: view.provider,
            })),
          );
        } catch (error) {
          if (signal?.aborted) throw error;
          const problem = failure(view, error);
          if (problem.kind === "offline") {
            if (!useCache(problem))
              issues.push(
                issue(
                  view,
                  "not-saved",
                  `Offline, and this was never saved for ${view.address}. Reconnect to load it.`,
                ),
              );
            else issues.push(problem);
          } else issues.push(problem);
        }
      }),
    );
    events.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
    return { from, to, zone: z, events, calendars, issues, accounts: asked, asOf, offline: off };
  }

  // ---- Todos ----

  let todoRequest = 0;
  const latestTodos = new Map<string, number>();
  async function readTodos(
    input: {
      from?: string;
      to?: string;
      zone?: string;
      done?: boolean;
      account?: string;
      fresh?: boolean;
      freshAccounts?: ReadonlySet<string>;
    },
    signal?: AbortSignal,
  ): Promise<TodosRead> {
    const kind = input.done ? "all" : "open";
    const views = await accountViews(input.account);
    const rows: TodoRow[] = [];
    const issues: Issue[] = [];
    const sources: TodosRead["sources"] = new Map();
    const assemble: (() => void)[] = [];
    let asOf = now(),
      off = false,
      asked = 0,
      apple: string | undefined;
    const wanted = input.account?.trim().toLowerCase();
    const readReminders = async () => {
      if (!reminders) return;
      if (wanted && wanted !== REMINDERS_ACCOUNT.toLowerCase()) {
        apple = REMINDERS_LEFT_OUT;
        return;
      }
      const got = await reminders.read({ done: Boolean(input.done), fresh: input.fresh });
      apple = got.line;
      if (got.problem)
        issues.push({
          account: REMINDERS_ACCOUNT,
          provider: "apple",
          kind: "failed",
          message: got.problem,
        });
      if (!got.counted) return;
      asked++;
      for (const row of got.rows) remember(row);
      rows.push(...got.rows);
      asOf = Math.min(asOf, got.asOf);
      if (got.fetched) changed?.();
    };
    await Promise.all([
      readReminders(),
      ...views.map(async (view) => {
        if (view.state === "reconnect") {
          issues.push(
            issue(view, "signed-out", `Couldn’t read ${view.address}: it is signed out.`),
          );
          return;
        }
        if (!view.blocks.tasks) return;
        asked++;
        const cached = cache.todos(view.id, kind);
        const account = todoAccountKey(view.provider, view.address);
        const force = input.freshAccounts?.has(account);
        const before = written(view.id);
        const lane = `${view.id}|${kind}`;
        const current = (request: number) =>
          written(view.id) === before && latestTodos.get(lane) === request;
        if (!force && !input.fresh && cached && now() - cached.at < FRESH_MS) {
          const request = latestTodos.get(lane);
          sources.set(
            account,
            () => written(view.id) === before && latestTodos.get(lane) === request,
          );
          rows.push(...cached.rows);
          asOf = Math.min(asOf, cached.at);
          return;
        }
        try {
          const fetch = async () => {
            const request = ++todoRequest;
            const json = jsonOf(view, signal);
            const read =
              view.provider === "google"
                ? await googleTodos(json, view.address, Boolean(input.done), signal)
                : await microsoftTodos(json, view.address, zone(), Boolean(input.done), signal);
            if (written(view.id) === before && request >= (latestTodos.get(lane) ?? 0)) {
              latestTodos.set(lane, request);
              for (const row of read) remember(row);
              cache.putTodos(view.id, kind, { at: now(), rows: read });
              // A targeted reread is already consumed by the requesting view. Don't echo it back into a retry loop.
              if (!force) changed?.();
            }
            return { read, request };
          };
          // A read after an uncertain transport result must not join a request begun before that write.
          const { read, request } = force
            ? await fetch()
            : await once(`todos|${lane}|${before}`, fetch);
          assemble.push(() => {
            // Select after every account has answered: a scoped read may have updated this lane while we waited on another account.
            const newest = latestTodos.get(lane);
            const newer =
              force && written(view.id) === before && (newest ?? 0) > request
                ? cache.todos(view.id, kind)
                : undefined;
            const accepted = newer ? newest! : request;
            if (current(accepted))
              sources.set(
                account,
                force ? () => written(view.id) === before : () => current(accepted),
              );
            if (newer) asOf = Math.min(asOf, newer.at);
            rows.push(...(newer?.rows ?? read));
          });
        } catch (error) {
          if (signal?.aborted) throw error;
          const problem = failure(view, error);
          issues.push(problem);
          if (problem.kind === "offline") {
            if (cached) {
              rows.push(...cached.rows);
              asOf = Math.min(asOf, cached.at);
              off = true;
            } else problem.kind = "not-saved";
          }
        }
      }),
    ]);
    for (const accept of assemble) accept();
    const { from } = input;
    const to = input.to ?? from;
    const day = today(input.zone ?? zone(), now());
    // What is overdue is shown only where today is: other days show what is due on them and nothing carried over.
    const current = !from || (from <= day && day <= to!);
    const todos = rows
      .map((row) => {
        const group: "overdue" | "range" | "none" = !row.due
          ? "none"
          : current && row.due < day && !row.done
            ? "overdue"
            : "range";
        return { ...row, group };
      })
      .filter((row) => {
        if (!from) return row.done ? Boolean(input.done) : true;
        if (row.group === "overdue" || (row.group === "none" && current)) return true;
        return row.due >= from && row.due <= to!;
      })
      .sort(
        (a, b) =>
          Number(a.done) - Number(b.done) ||
          (a.due || "9999").localeCompare(b.due || "9999") ||
          a.title.localeCompare(b.title),
      );
    return {
      todos,
      current,
      sources,
      all: rows,
      issues,
      accounts: asked,
      noList: !views.some((v) => v.state === "reconnect" || v.blocks.tasks),
      asOf,
      offline: off,
      ...(apple ? { reminders: apple } : {}),
    };
  }

  // ---- What the model reads ----

  const stamp = (instant: number, z: string) => `${dayOf(instant, z)} ${clockAt(instant, z)}`;
  const issueLines = (issues: Issue[]) => issues.map((i) => `- ${i.message}`).join("\n");

  /** `notes` only when that one event was asked for: an event's notes are read when it is opened (docs/planner-plan.md, "The cache"). */
  function eventLine(e: EventRow, z: string, multi: boolean, notes: boolean): string {
    const when = e.allDay
      ? `${e.firstDay}${e.lastDay !== e.firstDay ? ` to ${e.lastDay}` : ""} all day`
      : `${multi || e.firstDay !== e.lastDay ? `${e.firstDay} ` : ""}${clockAt(e.start, z)}-${clockAt(e.end, z)}${e.firstDay !== e.lastDay ? ` (to ${e.lastDay})` : ""}`;
    const flags = [
      e.hasOthers ? "other people on it" : "no one else on it",
      e.organizer ? "you organize it" : "you don't organize it",
      e.response !== "organizer" && e.response !== "none"
        ? `your answer: ${e.response}`
        : e.response === "none" && !e.organizer
          ? "not answered"
          : "",
      lock(e) ? "JAI can't change it" : "",
      e.recurring ? "repeats" : "",
    ].filter(Boolean);
    return [
      `[${e.key}] ${when} | ${oneLine(e.title, 200)}${e.place ? ` | at ${oneLine(e.place, 200)}` : ""} | ${oneLine(e.calendar, 120)} (${e.account}) | ${flags.join(", ")}${notes && e.notes ? ` | notes: ${oneLine(e.notes, 400)}` : ""}`,
    ].join("");
  }

  function calendarCapability(): PlannerCapability["calendar"] {
    return async (input: CalendarReadInput, signal) => {
      const read = await readEvents({ ...input, fresh: true }, signal);
      const one = input.event ? read.events.find((e) => e.key === input.event) : undefined;
      const shown = input.event ? (one ? [one] : []) : read.events;
      const multi = read.from !== read.to;
      const head = `Events ${read.from}${multi ? ` to ${read.to}` : ""}, in ${read.zone}. Read ${stamp(read.asOf, read.zone)}${read.offline ? " (offline: some of it is as it was then)" : ""}.`;
      const lines = shown.length
        ? shown.map((e) => eventLine(e, read.zone, multi, Boolean(one))).join("\n")
        : input.event
          ? "That event is not in these days any more, or its id is wrong."
          : read.accounts === 0 && !read.issues.length
            ? "No calendar is connected. Accounts are added in Settings > Accounts."
            : "Nothing on.";
      const record = JSON.stringify({
        v: 1,
        from: read.from,
        to: read.to,
        zone: read.zone,
        asOf: new Date(read.asOf).toISOString(),
        events: shown.map((e) => e.key),
      });
      return {
        text: `${head}\n${lines}${read.issues.length ? `\n\nNot read:\n${issueLines(read.issues)}` : ""}`,
        record,
      };
    };
  }

  function todoCapability(): PlannerCapability["todos"] {
    return async (input: TodoReadInput, signal) => {
      const z = zone();
      // One todo asked for is found whatever its date and state.
      const read = await readTodos(
        input.todo
          ? { account: input.account, done: true, fresh: true }
          : { ...input, zone: z, fresh: true },
        signal,
      );
      const shown: (TodosRead["todos"][number] & { copies?: number })[] = input.todo
        ? read.todos.filter((t) => t.key === input.todo)
        : oneRowEach(read, today(z, now()));
      const lines = shown.length
        ? shown
            .map(
              (t) =>
                `[${t.key}] ${t.done ? "done" : t.group === "overdue" ? "overdue" : "open"} | ${oneLine(t.title, 200)} | ${t.due ? `due ${t.due}` : "no date"} | ${oneLine(t.list, 120)} (${t.account})${t.shared ? " | on a shared or assigned list: JAI can't change it" : ""}${t.provider === "apple" ? " | JAI only reads it" : ""}${t.copies ? ` | one overdue todo: ${t.copies} overdue copies of one repeating todo, due since ${t.due}. To delete or tick it, use todo_delete, or todo_change with done: true, with this id and all: true; without all, only the earliest copy changes` : ""}${input.todo && t.notes ? ` | notes: ${oneLine(t.notes, 400)}` : ""}`,
            )
            .join("\n")
        : input.todo
          ? "That todo is not there any more, or its id is wrong."
          : read.accounts === 0
            ? read.issues.length
              ? "No todo list could be read."
              : "No todo list is connected. Accounts are added in Settings > Accounts."
            : "Nothing to do.";
      // Whether Reminders was searched is said before the todos: a long result is cut from its end.
      // Its own line says what went wrong with it.
      const unread = read.issues.filter((i) => i.provider !== "apple");
      return {
        text: `Todos${input.from ? ` for ${input.from}${input.to && input.to !== input.from ? ` to ${input.to}` : ""}` : ""}, in ${z}. Read ${stamp(read.asOf, z)}.${read.reminders ? `\n${read.reminders}` : ""}\n${lines}${unread.length ? `\n\nNot read:\n${issueLines(unread)}` : ""}`,
        record: JSON.stringify({
          v: 1,
          from: input.from ?? null,
          to: input.to ?? null,
          asOf: new Date(read.asOf).toISOString(),
          todos: shown.map((t) => t.key),
        }),
      };
    };
  }

  // ---- What a card draws ----

  const todoSources = (read: TodosRead | null) =>
    read ? [...read.sources].filter(([, current]) => current()).map(([key]) => key) : [];
  const cardTodo = (
    t: TodosRead["todos"][number] & { copies?: number; latest?: string; later?: number },
    day: string,
  ): CardTodo => ({
    todoAccount: t.provider === "apple" ? undefined : todoAccountKey(t.provider, t.account),
    overdueKey: overdueTodoKey(t, day),
    doneRevision: todoDone.get(t.key)?.done === t.done ? todoDone.get(t.key)?.revision : undefined,
    key: t.key,
    title: t.title,
    due: t.due,
    list: t.list,
    account: t.account,
    done: t.done,
    shared: t.shared,
    group: t.group,
    ...(t.provider === "apple" ? { readOnly: "reminders" as const } : {}),
    ...(t.copies ? { copies: t.copies, latest: t.latest } : {}),
    ...(t.repeats ? { repeats: true } : {}),
    ...(t.later ? { later: t.later } : {}),
  });
  function hiddenTodoCopies(read: TodosRead | null, visible: readonly CardTodo[], day: string) {
    const groups = new Set(visible.filter((row) => row.copies).map((row) => row.overdueKey));
    if (!read || !groups.size) return {};
    const shown = new Set(visible.map((row) => row.key));
    return {
      hiddenTodoCopies: read.all.flatMap((row) => {
        const overdueKey = overdueTodoKey(row, day);
        if (!overdueKey || !groups.has(overdueKey) || shown.has(row.key)) return [];
        const mutation = todoDone.get(row.key);
        return [
          {
            key: row.key,
            overdueKey,
            doneRevision: mutation?.done === false ? mutation.revision : undefined,
          },
        ];
      }),
    };
  }
  function cardEvents(read: EventsRead): CardEvent[] {
    const out: CardEvent[] = [];
    for (const e of read.events) {
      const on = daysOnWindow(e, read.from, read.to);
      if (!on) continue;
      const first = minutesOnDay(e, on[0], read.zone);
      out.push({
        key: e.key,
        title: e.title,
        day: on[0],
        days: e.allDay ? eachDay(on[0], on[1]).length : 1,
        ...(e.allDay ? {} : { start: first.start, end: Math.max(first.end, first.start) }),
        ...(e.allDay || on[1] === on[0]
          ? {}
          : { last: on[1], lastEnd: minutesOnDay(e, on[1], read.zone).end }),
        calendar: `${e.account}|${e.calendarId}`,
        account: e.account,
        place: e.place,
        recurring: e.recurring,
        hasOthers: e.hasOthers,
        organizer: e.organizer,
        response: e.response,
        locked: lock(e),
      });
    }
    return out;
  }

  /** The card for a `calendar_read` or `todo_read` call, from its arguments, drawn from the store (and refreshed when it is stale). */
  async function card(
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    freshAccounts?: ReadonlySet<string>,
  ): Promise<CardData> {
    const z =
      typeof args.timeZone === "string" && validZone(args.timeZone) ? args.timeZone : zone();
    const todayDay = today(z, now());
    if (tool === "todo_read") {
      const one = typeof args.todo === "string" ? args.todo : undefined;
      const from = !one && isDay(args.from) ? args.from : undefined;
      const to = isDay(args.to) && !one ? args.to : from;
      const read = await readTodos(
        {
          from,
          to,
          zone: z,
          done: Boolean(one) || args.done === true,
          freshAccounts,
          account: typeof args.account === "string" ? args.account : undefined,
        },
        signal,
      );
      const rows = one ? read.todos.filter((t) => t.key === one) : oneRowEach(read, todayDay);
      const todos = (args.upcoming === "next" ? nextUpcoming(rows, todayDay) : rows).map((t) =>
        cardTodo(t, todayDay),
      );
      return {
        kind: "todos",
        from: from ?? todayDay,
        to: to ?? todayDay,
        zone: z,
        today: todayDay,
        none: read.accounts === 0 && !read.issues.length,
        ...(read.noList ? { noList: true } : {}),
        offline: read.offline,
        asOf: read.asOf,
        issues: read.issues,
        calendars: [],
        events: [],
        // Only the Todos pane asks for it: the cards in the chat and `todo_read` list every copy still to come.
        todos,
        todoSources: todoSources(read),
        ...hiddenTodoCopies(read, todos, todayDay),
      };
    }
    const from = isDay(args.from) ? args.from : todayDay;
    const to = isDay(args.to) && args.to >= from ? args.to : from;
    const read = await readEvents(
      { from, to, zone: z, account: typeof args.account === "string" ? args.account : undefined },
      signal,
    );
    const eventKey = typeof args.event === "string" ? args.event : undefined;
    let events = cardEvents(read);
    let gone = false;
    if (eventKey) {
      const found = events.filter((e) => e.key === eventKey);
      // Gone only when every account answered: an unread account might still hold it.
      gone = !found.length && !read.issues.length && !read.offline && read.accounts > 0;
      events = found;
    }
    const single = from === to;
    // A day shows its todos, and today the overdue ones too.
    const todos =
      !eventKey && single
        ? ((await readTodos(
            {
              from,
              to,
              zone: z,
              freshAccounts,
              account: typeof args.account === "string" ? args.account : undefined,
            },
            signal,
          ).catch(() => null)) ?? null)
        : null;
    const dayTodos = (todos ? oneRowEach(todos, todayDay) : [])
      .filter((t) => !t.done)
      .map((t) => cardTodo(t, todayDay));
    return {
      kind: eventKey ? "event" : single ? "day" : "span",
      from,
      to,
      zone: z,
      today: todayDay,
      none: read.accounts === 0 && !read.issues.length,
      offline: read.offline || Boolean(todos?.offline),
      asOf: Math.min(read.asOf, todos?.asOf ?? read.asOf),
      issues: [
        ...read.issues,
        ...(todos?.issues.filter((i) => !read.issues.some((r) => r.account === i.account)) ?? []),
      ],
      calendars: read.calendars.map((c) => ({
        id: `${c.account}|${c.id}`,
        name: c.name,
        account: c.account,
        provider: c.provider,
        readOnly: c.readOnly,
      })),
      events,
      todos: dayTodos,
      ...hiddenTodoCopies(todos, dayTodos, todayDay),
      ...(single && !eventKey ? { todoSources: todoSources(todos) } : {}),
      ...(eventKey ? { gone, event: eventKey } : {}),
    };
  }

  // ---- Writes ----

  /** A request as one account, for a write and for mail. */
  const sendOf =
    (view: AccountView): Send =>
    (method, url, options) => {
      const run = view.provider === "google" ? google.send : microsoft.send;
      if (!run) throw new Error("This build can’t change calendars or mail.");
      return view.provider === "google"
        ? google.send!(view.address, method, url, options)
        : microsoft.send!(view.id, method, url, options);
    };
  const email = createEmail({ views: accountViews, defaults, send: sendOf });
  const writes = createPlannerWrites({
    views: accountViews,
    defaults,
    send: sendOf,
    find: (key) => known.get(key) ?? cache.find(key),
    todoUndone: recordTodoDone,
    wrote: invalidateAccount,
    zone,
    now,
    sleep,
  });
  // One write at a time for an item, so two clicks don't send two.
  const writing = new Set<string>();
  async function one<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (writing.has(key))
      throw new WriteRefused("JAI is still saving that. Try again in a moment.");
    writing.add(key);
    try {
      return await run();
    } finally {
      writing.delete(key);
    }
  }

  /** One change, to an event, a todo or mail. */
  const write = (op: PlannerOp, options?: WriteOptions) =>
    one("key" in op ? op.key : JSON.stringify(op), () =>
      isMailOp(op)
        ? email.write(op, zone(), options)
        : writes.write(op, options).then((change) => {
            recordTodoDone(change);
            return change;
          }),
    );
  const undo = (change: PlannerChange) =>
    one(change.key || change.id, () =>
      change.kind === "email" ? email.undo(change) : writes.undo(change),
    );

  // ---- Mail for the model: one line a message, and one message's text. No mail is cached, and the history keeps ids only.

  const mailLine = (m: MailRow) =>
    `[${m.key}] ${m.date ? stamp(Date.parse(m.date), zone()) : "no date"} | from ${oneLine(m.from, 200)} | ${oneLine(m.subject, 200) || "(no subject)"} | ${m.account}${m.unread ? " | unread" : ""}${m.flagged ? " | flagged" : ""}${m.draft ? " | draft" : ""}`;

  async function mailSearch(input: MailSearch, signal: AbortSignal) {
    const { rows, issues } = await email.search(input, signal);
    return {
      text: `${rows.length ? rows.map(mailLine).join("\n") : "No email found."}${issues.length ? `\n\nNot read:\n${issues.join("\n")}` : ""}`,
      record: JSON.stringify({ v: 1, emails: rows.map((m) => m.key) }),
    };
  }
  async function mailRead(input: { email: string }, signal: AbortSignal) {
    const m = await email.read(input.email, signal);
    return {
      text: [
        mailLine(m),
        `To: ${m.to}`,
        ...(m.cc ? [`Cc: ${m.cc}`] : []),
        ...(m.folder ? [`Folder: ${m.folder}`] : []),
        ...(m.attachments.length ? [`Attachments (not read): ${m.attachments.join(", ")}`] : []),
        "",
        m.text,
      ].join("\n"),
      record: JSON.stringify({ v: 1, emails: [m.key] }),
    };
  }

  /** A write that didn't go through, marked when it may have been saved all the same. */
  const failed = (error: unknown) => ({
    ...said(error),
    ...((error as WriteRefused)?.unsure ? { unsure: true } : {}),
  });
  const said = (error: unknown) => ({
    ok: false as const,
    message: String((error as Error)?.message ?? error),
  });

  return {
    readEvents,
    readTodos,
    card,
    read: writes.read,
    choices: writes.choices,
    write,
    undo,
    email,
    /** The engine's side: the reads of one tool call, and its writes. */
    capability(): PlannerCapability {
      return {
        calendar: calendarCapability(),
        todos: todoCapability(),
        mailSearch,
        mailRead,
        write,
        undo,
      };
    },
    /** A host-approved write ran outside this process. Reject reads that began before it. */
    invalidateAccounts(ids: readonly string[]) {
      ids.forEach(invalidateAccount);
    },
    /** Accounts were added or removed: what was read for one that is gone goes. */
    async accountsChanged() {
      const ids = (await accountViews()).map((v) => v.id);
      cache.keepOnly(ids);
    },
    /**
     * What the window asks of the Planner (the Mac's IPC channels `jai:planner-write`, `-item`, `-choices` and `-card`, which the desktop
     * registers in planner-ipc.ts): the same checks as a tool's, made at once.
     */
    async windowWrite(tool: unknown, args: unknown) {
      // The window's own writes are the user's: checked like a tool's, made at once, and told to the Planner's chat.
      try {
        const change = await one(JSON.stringify([tool, args]), () =>
          // The window changes events and todos only; mail is changed by a chat, which shows each change.
          writes.write(plannerOp(tool, args) as Exclude<PlannerOp, { op: `email.${string}` }>),
        );
        const receipt = recordTodoDone(change);
        told?.(change);
        // A group that went through only in part (`of`) says how far it got; anything else done says nothing.
        return {
          ok: true,
          ...(change.of ? { message: change.reason } : {}),
          ...(receipt ? { todoReceipt: receipt } : {}),
        };
      } catch (error) {
        return failed(error);
      }
    },
    async windowItem(key: unknown) {
      try {
        return { ok: true, event: await writes.read(String(key)) };
      } catch (error) {
        return { ok: false, message: String((error as Error)?.message ?? error) };
      }
    },
    windowChoices: () => writes.choices(),
    windowCard(tool: unknown, args: unknown, freshTodos?: unknown) {
      if (tool !== "calendar_read" && tool !== "todo_read") throw new Error("Unknown card.");
      return card(
        tool,
        args && typeof args === "object" && !Array.isArray(args)
          ? (args as Record<string, unknown>)
          : {},
        undefined,
        Array.isArray(freshTodos)
          ? new Set(freshTodos.filter((key): key is string => typeof key === "string"))
          : undefined,
      );
    },
  };
}
export type Planner = ReturnType<typeof createPlanner>;
