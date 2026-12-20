import * as React from "react";
import type { ReactNode } from "react";
import type { PlannerChange, ToolActivityEntry } from "@jai/plugin-api/contracts";
import { ChatIdContext } from "./LinkMenu";
import { PlannerChangeCard, type PlannerChange as ChangeCardData } from "./PlannerChangeCards";
import {
  AgendaCard,
  CardNote,
  EventCard,
  TodoCard,
  TONES,
  WeekCard,
  type PlannerCalendar,
  type PlannerDrag,
  type PlannerEvent,
  type PlannerTodo,
  type PlannerView,
  type Tone,
} from "./Planner";
import { clockAt, hhmm, isDay, today } from "@jai/engine/zoned-time";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import type { PlannerPrefs } from "@jai/plugin-api/contracts";
import {
  matchesToggle,
  overlapsToggle,
  todoBlock,
  type TodoToggle,
  type ToggleTodo,
} from "./plannerTodoToggle";
import { addDay, dayCount as days, mondayOf } from "./plannerDates";

/**
 * The Planner's cards in the transcript, live (docs/planner-plan.md, part 2): a calendar_read or todo_read call is drawn from the main
 * process's store of what the accounts last said, asked for with the call's arguments, so a card is never the frozen answer of the call
 * and is drawn again when the store changes. The call's stored result holds ids only.
 */

// What the main process answers (packages/accounts/src/planner.ts, CardData).
type Issue = {
  account: string;
  provider: "google" | "microsoft" | "apple";
  kind: "signed-out" | "offline" | "not-saved" | "failed" | "no-access";
  message: string;
};
export type CardData = {
  kind: "day" | "span" | "event" | "todos";
  from: string;
  to: string;
  zone: string;
  today: string;
  none: boolean;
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
  events: {
    key: string;
    title: string;
    day: string;
    days: number;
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
    response: "none" | "accepted" | "tentative" | "declined" | "organizer";
    locked: null | "others" | "organizer" | "calendar" | "special";
  }[];
  todoSources?: string[];
  hiddenTodoCopies?: { key: string; overdueKey: string; doneRevision?: number }[];
  todos: {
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
    readOnly?: "reminders";
    copies?: number;
    latest?: string;
    repeats?: boolean;
    later?: number;
  }[];
  gone?: boolean;
  event?: string;
};

type PlannerApi = {
  card(tool: string, args: Record<string, unknown>, freshTodos?: string[]): Promise<CardData>;
  onChange(callback: () => void): () => void;
};
type AccountsApi = { connect(provider: "google" | "microsoft"): Promise<unknown> };
const api = () =>
  (window as unknown as { jai?: { planner?: PlannerApi; accounts?: AccountsApi } }).jai;

/** The window event that has every card on screen read again (on focus and every few minutes while the Planner is open). */
export const PLANNER_REFRESH = "jai:planner-refresh";

export const NO_PREFS: PlannerPrefs = { hidden: [], calendarTones: {}, accountTones: {} };

/**
 * What the app lets the cards and the panes do: open the account settings (the one place accounts are added) and the Planner's Calendar
 * and Todos panes, and read and keep the calendars menu's choices.
 */
export const PlannerActionsContext = React.createContext<{
  available?: boolean;
  openAccounts?: () => void;
  /** The Planner's page with the Calendar pane on this range. */
  openFull?: (view: PlannerView, day: string) => void;
  /** The Planner's page with the Todos pane. */
  openTodos?: () => void;
  prefs?: PlannerPrefs;
  setPrefs?: (next: PlannerPrefs) => void;
  /** What a card can change (PlannerEditing.tsx). Without it the buttons that would are disabled. */
  editing?: PlannerEditActions;
}>({});

export type PlannerEditActions = {
  edit(key: string): void;
  /** A new event on this day, at `start` (minutes after midnight) when a time was pointed at. */
  add(day: string, start?: number): void;
  /** Asks before deleting an event, or with `todo` a todo; `copies` when its row stands for several, which all go. */
  remove(item: {
    key: string;
    title: string;
    account: string;
    todo?: { copies?: number; repeats?: boolean };
  }): void;
  answer(key: string, answer: "accept" | "tentative" | "decline"): void;
  todoToggles: readonly TodoToggle[];
  toggle(
    todo: ToggleTodo,
    checked: ReadonlySet<number>,
    current: () => boolean,
    origin?: string,
  ): void;
  /** Puts an event or a todo in the composer of this chat, or of the Planner's. */
  ask(item: PlannerDrag, chatId?: string | null): void;
  /** The add row of a todo card and of the Todos pane: the lists and where the text goes. */
  addRow(limits?: AddLimits): ReactNode;
};

/**
 * What stands in the way of adding: `off`, why the whole row is off; or the accounts that can't be reached, with `why` to say once no
 * list is left to add to.
 */
export type AddLimits = { off?: string; unreachable?: string[]; why?: string };

/** Why each button isn't live yet. The page that does it is a later part of the Planner (docs/planner-plan.md). */
export const PENDING = {
  add: "Adding isn’t available here.",
  todo: "Ticking a todo isn’t available here.",
  edit: "Editing isn’t available here.",
};

/** A todo's row as the delete question takes it. */
export const todoRemoval = (todo: PlannerTodo) => ({
  key: todo.id,
  title: todo.title,
  account: todo.account ?? "",
  todo: { copies: todo.copies, repeats: todo.repeats },
});

/** When an event is and where it is from, as a chip says it. */
export const eventRef = (e: CardData["events"][number]): PlannerDrag => ({
  kind: "event",
  key: e.key,
  day: e.day,
  title: e.title,
  meta: `${whenOf(e)} · ${e.account}`,
});

// ---- Drawing ----

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const parts = (day: string) => {
  const [y, m, d] = day.split("-").map(Number);
  return { y, m, d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
};
export const short = (day: string) => `${MONTHS[parts(day).m - 1]} ${parts(day).d}`;
export const weekdayOf = (day: string) => WEEKDAYS[parts(day).weekday];
/** A colour for something with none picked: the same one every time, by its place among its kind. */
const toneAt = (index: number): Tone => TONES[index % TONES.length];

/**
 * The calendars read, each with its colour: the one picked for it, else the one picked for its account, else one by its place among the
 * calendars read. Hidden ones are marked, and the grids leave them out.
 */
export function calendarsOf(data: CardData, prefs: PlannerPrefs = NO_PREFS): PlannerCalendar[] {
  const sorted = [...data.calendars].sort(
    (a, b) => a.account.localeCompare(b.account) || a.name.localeCompare(b.name),
  );
  return sorted.map((c, i) => ({
    id: c.id,
    name: c.name,
    account: c.account,
    provider: c.provider,
    tone: prefs.calendarTones[c.id] ?? prefs.accountTones[c.account] ?? toneAt(i),
    ...(prefs.accountTones[c.account] ? { accountTone: prefs.accountTones[c.account] } : {}),
    shown: !prefs.hidden.includes(c.id),
    readOnly: c.readOnly,
  }));
}
/** An event for the design's components. `index` is the day's place in the range (a day card has one day). */
export function eventOf(
  e: CardData["events"][number],
  from: string,
  label?: boolean,
): PlannerEvent {
  return {
    id: e.key,
    title: e.title,
    day: Math.max(0, days(from, e.day) - 1),
    ...(e.start === undefined ? {} : { start: e.start, end: e.end }),
    ...(e.days > 1 ? { days: e.days } : {}),
    calendar: e.calendar,
    ...(e.place ? { place: e.place } : {}),
    ...(e.recurring ? { repeats: "Repeats" } : {}),
    others: e.hasOthers,
    // Only an invitation from someone else has an answer to show: a holiday's "not answered" is nothing to answer.
    ...(!e.organizer && e.hasOthers && e.response !== "organizer" ? { response: e.response } : {}),
    ...(e.locked ? { locked: e.locked } : {}),
    ...(label ? { dayLabel: weekdayOf(e.day).slice(0, 3) } : {}),
  };
}
export function todosOf(data: CardData, prefs: PlannerPrefs = NO_PREFS): PlannerTodo[] {
  const accounts = [...new Set(data.todos.map((t) => t.account))].sort();
  return data.todos.map((t) => ({
    id: t.key,
    todoAccount: t.todoAccount,
    overdueKey: t.overdueKey,
    title: t.title,
    ...(t.due ? { due: short(t.due) } : {}),
    group: t.group,
    done: t.done,
    list: `${t.list} · ${t.account}`,
    // Apple Reminders is no account: it has no colour of its own to pick.
    tone: t.readOnly
      ? "teal"
      : (prefs.accountTones[t.account] ?? toneAt(accounts.indexOf(t.account))),
    shared: t.shared,
    ...(t.readOnly ? { readOnly: t.readOnly } : {}),
    account: t.account,
    ...(t.copies ? { copies: t.copies, latestDay: t.latest } : {}),
    ...(t.repeats ? { repeats: true } : {}),
    ...(t.later ? { later: t.later } : {}),
    ...(t.due ? { dueDay: t.due } : {}),
  }));
}

/** What to say above a card about what could and could not be read. */
function Notes({ data, what }: { data: CardData; what: string }): React.ReactNode {
  const { openAccounts } = React.useContext(PlannerActionsContext);
  const notes: React.ReactNode[] = [];
  // With Apple Reminders alone there is no account, and still something to show.
  if (data.none && !data.todos.length)
    notes.push(
      <CardNote key="none" action="Add an Account…" onAction={openAccounts}>
        No account is connected, so there is nothing to show.
      </CardNote>,
    );
  const unsaved = data.issues.filter((i) => i.kind === "not-saved");
  const offline = data.issues.filter((i) => i.kind === "offline");
  const shown = data.events.length + data.todos.length;
  if (unsaved.length && !shown)
    notes.push(
      <CardNote key="unsaved">Offline, and {what} was never saved. Reconnect to load it.</CardNote>,
    );
  else if (offline.length || data.offline)
    notes.push(
      <CardNote key="offline">
        Offline. Shown as it was at {clockAt(data.asOf, data.zone)}.
      </CardNote>,
    );
  for (const issue of data.issues) {
    // Apple Reminders is never signed out: it has no sign-in of JAI's.
    const { provider } = issue;
    if (issue.kind === "signed-out" && provider !== "apple")
      notes.push(
        <CardNote
          key={`${issue.account}-out`}
          tone="error"
          action="Sign in again"
          onAction={() => {
            void api()
              ?.accounts?.connect(provider)
              ?.catch(() => {});
          }}
        >
          {issue.message}
        </CardNote>,
      );
    else if (issue.kind === "failed")
      notes.push(
        <CardNote key={`${issue.account}-failed`} tone="error">
          {issue.message}
        </CardNote>,
      );
  }
  return notes.length ? <>{notes}</> : null;
}

export function whenOf(e: CardData["events"][number]): string {
  const day = `${weekdayOf(e.day)}, ${short(e.day)}`;
  if (e.start === undefined) {
    const last = addDay(e.day, e.days - 1);
    return e.days > 1 ? `${short(e.day)} – ${short(last)} · All day` : `${day} · All day`;
  }
  if (e.last && e.lastEnd !== undefined)
    return `${day} ${hhmm(e.start % 1440)} – ${weekdayOf(e.last)}, ${short(e.last)} ${hhmm(e.lastEnd % 1440)}`;
  return `${day} · ${hhmm(e.start % 1440)}–${hhmm((e.end ?? e.start) % 1440)}`;
}

// ---- The data ----

const NO_TOGGLES: readonly TodoToggle[] = [];
const NO_CHECKS: ReadonlySet<number> = new Set();

type State =
  | { status: "loading" | "failed"; checked?: undefined; refreshFailed?: undefined }
  | {
      status: "ready";
      data: CardData;
      checked: ReadonlySet<number>;
      refreshFailed: ReadonlySet<number>;
    };

const rowIdentity = (
  row: Pick<CardData["todos"][number], "key" | "overdueKey" | "copies" | "done">,
) => ({
  id: row.key,
  overdueKey: row.overdueKey,
  copies: row.copies,
  done: row.done,
});
const matchesRow = (change: TodoToggle, row: CardData["todos"][number]) =>
  overlapsToggle(change, rowIdentity(row));

/** Read generations and accepted rows travel together. A refresh never unlocks another view's snapshot. */
export function useCardData(tool: string, args: Record<string, unknown>, toggles = NO_TOGGLES) {
  const [state, setState] = React.useState<State>({ status: "loading" });
  const latest = React.useRef(state);
  const active = React.useRef(toggles);
  const reread = React.useRef<(retry?: boolean) => void>(undefined);
  const key = `${tool}\n${JSON.stringify(args)}`;
  const asked = React.useRef("");
  const settledKey = toggles
    .filter((op) => op.state !== "saving")
    .map((op) => op.number)
    .join(",");
  React.useLayoutEffect(() => {
    active.current = toggles;
  }, [toggles]);
  React.useEffect(() => {
    const publish = (next: State) => {
      latest.current = next;
      setState(next);
    };
    if (asked.current !== key) publish({ status: "loading" });
    asked.current = key;
    const planner = api()?.planner;
    if (!planner) {
      publish({ status: "failed" });
      return;
    }
    let live = true;
    let request = 0;
    let forced = false;
    const read = (retry = false) => {
      const mine = ++request;
      const before = latest.current;
      const settled = new Set(
        active.current.filter((op) => op.state !== "saving").map((op) => op.number),
      );
      const fresh = [
        ...new Set(
          active.current.flatMap((op) => {
            if (!op.todo.todoAccount || !settled.has(op.number) || before.checked?.has(op.number))
              return [];
            const inView =
              before.status === "ready" && before.data.todos.some((row) => matchesRow(op, row));
            return op.state === "transport" || (retry && inView) ? [op.todo.todoAccount] : [];
          }),
        ),
      ];
      forced = fresh.length > 0;
      const apply = (reply?: CardData) => {
        if (!live || mine !== request) return;
        forced = false;
        const previous = latest.current;
        if (!reply && previous.status !== "ready") return publish({ status: "failed" });
        const checked = new Set<number>();
        const refreshFailed = new Set<number>();
        const ops = active.current;
        const retained = previous.status === "ready" ? previous.data.todos : [];
        const rows = reply?.todos ?? retained;
        const writeEvidence = [
          ...rows,
          ...(reply?.hiddenTodoCopies ?? []).map((copy) => ({
            ...copy,
            done: false,
            copies: undefined,
          })),
        ];
        const held = new Set<number>();
        for (const op of ops) {
          const inView = retained.some((row) => matchesRow(op, row));
          const startedAfter = settled.has(op.number) && op.state !== "saving";
          const verified = Boolean(previous.checked?.has(op.number));
          const source = op.todo.todoAccount && reply?.todoSources?.includes(op.todo.todoAccount);
          const forcedWhenNeeded =
            op.state !== "transport" || verified || fresh.includes(op.todo.todoAccount ?? "");
          const contradicts =
            op.state === "confirmed" &&
            !verified &&
            writeEvidence.some(
              (row) =>
                (op.receipt?.copies?.includes(row.key) ?? matchesToggle(op, rowIdentity(row))) &&
                row.done !== op.done &&
                !(op.receipt && (row.doneRevision ?? 0) > op.receipt.revision),
            );
          if (startedAfter && source && forcedWhenNeeded && !contradicts) checked.add(op.number);
          else if (inView || rows.some((row) => matchesRow(op, row))) {
            held.add(op.number);
            // A rejected request keeps the last known snapshot. Don't re-lock a previously verified row for this alone.
            if (!reply && verified) checked.add(op.number);
            else if (startedAfter) refreshFailed.add(op.number);
          }
        }
        const keep = (row: CardData["todos"][number]) =>
          ops.some((op) => held.has(op.number) && matchesRow(op, row));
        const data = reply ?? (previous.status === "ready" ? previous.data : undefined);
        if (!data) return publish({ status: "failed" });
        let todos = rows;
        if (reply && retained.some(keep)) {
          const withHeld = rows.filter(
            (row) =>
              !ops.some(
                (op) =>
                  held.has(op.number) &&
                  matchesRow(op, row) &&
                  retained.some((old) => matchesRow(op, old)),
              ),
          );
          retained.forEach((row, index) => {
            if (keep(row)) withHeld.splice(index, 0, row);
          });
          todos = withHeld;
        }
        publish({ status: "ready", data: { ...data, todos }, checked, refreshFailed });
      };
      const result = fresh.length ? planner.card(tool, args, fresh) : planner.card(tool, args);
      void result.then(apply, () => apply());
    };
    const change = () => {
      if (!forced) read();
    };
    reread.current = read;
    read();
    const stop = planner.onChange(change);
    window.addEventListener(PLANNER_REFRESH, change);
    return () => {
      live = false;
      reread.current = undefined;
      stop();
      window.removeEventListener(PLANNER_REFRESH, change);
    };
    // `args` is read through its key. A write is reconciled only after it replies, not on the earlier change notification.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, settledKey]);
  return {
    state,
    current: () => asked.current === key && latest.current === state,
    retry: () => reread.current?.(true),
  };
}

// ---- Cards ----

function Failed({ children }: { children: React.ReactNode }) {
  return (
    <div className="sc-card pl-card">
      <CardNote tone="error">{children}</CardNote>
    </div>
  );
}

/** The event row picked in a day or span card opens as an event card under it. */
function Opened({ data, id }: { data: CardData; id: string | null }) {
  if (!id) return null;
  const found = data.events.find((e) => e.key === id);
  if (!found) return null;
  return <EventOf data={data} event={found} />;
}
function EventOf({
  data,
  event,
  gone,
}: {
  data: CardData;
  event: CardData["events"][number] | null;
  gone?: boolean;
}) {
  const { prefs, openFull, editing } = React.useContext(PlannerActionsContext);
  const chatId = React.useContext(ChatIdContext);
  const calendars = calendarsOf(data, prefs);
  const found = event ?? null;
  const calendar = calendars.find((c) => c.id === found?.calendar) ?? {
    id: "",
    name: "Calendar",
    account: found?.account ?? "",
    provider: "google" as const,
    tone: "accent" as Tone,
    shown: true,
  };
  const shown: PlannerEvent = found
    ? eventOf(found, data.from)
    : { id: data.event ?? "", title: "This event", day: 0, calendar: calendar.id };
  return (
    <EventCard
      onOpenFull={found && openFull ? () => openFull("day", found.day) : undefined}
      event={shown}
      calendar={calendar}
      when={found ? whenOf(found) : "Deleted"}
      gone={gone}
      pending={editing ? undefined : PENDING.edit}
      {...(editing && found
        ? {
            onEdit: () => editing.edit(found.key),
            onDelete: () =>
              editing.remove({ key: found.key, title: found.title, account: found.account }),
            onAsk: () => editing.ask(eventRef(found), chatId),
          }
        : {})}
    />
  );
}

/** One calendar_read or todo_read call, drawn live. */
export function PlannerCard({ tool, args }: { tool: string; args: Record<string, unknown> }) {
  // A week card moves a week at a time; the call's own week is where it starts.
  const [weeks, setWeeks] = React.useState(0);
  const shown =
    weeks && typeof args.from === "string" && typeof args.to === "string"
      ? { ...args, from: addDay(args.from, 7 * weeks), to: addDay(args.to, 7 * weeks) }
      : args;
  const origin = React.useId();
  const [opened, setOpened] = React.useState<string | null>(null);
  const {
    prefs = NO_PREFS,
    openFull,
    openTodos,
    editing,
  } = React.useContext(PlannerActionsContext);
  const handlesTodos =
    tool === "todo_read" || (!shown.event && (!shown.to || shown.from === shown.to));
  const toggles = handlesTodos ? (editing?.todoToggles ?? NO_TOGGLES) : NO_TOGGLES;
  const { state, current, retry } = useCardData(tool, shown, toggles);
  const checked = state.checked ?? NO_CHECKS;
  const todoStatus = (todo: PlannerTodo) => {
    const op = todoBlock(toggles, todo, checked);
    if (!op) return undefined;
    if (state.refreshFailed?.has(op.number)) return "Refresh to check this todo";
    return op.done ? "Marking done…" : "Reopening…";
  };
  const confirmed = toggles.filter((op) => op.origin === origin && op.state === "confirmed");
  const latestBatch = confirmed.reduce((latest, op) => Math.max(latest, op.batch), 0);
  const successes = confirmed.filter((op) => op.batch === latestBatch);
  const feedback = (
    <>
      <div role="status" aria-atomic="true">
        {successes.map((success) => (
          <CardNote key={success.number}>
            {success.done ? "Marked done" : "Reopened"}: {success.todo.title}
          </CardNote>
        ))}
      </div>
      {Boolean(state.refreshFailed?.size) && (
        <CardNote tone="error" action="Retry" onAction={retry}>
          Couldn’t refresh todos.
        </CardNote>
      )}
    </>
  );
  const chatId = React.useContext(ChatIdContext);
  // An event card keeps the last event it saw, so it can say what was deleted.
  const last = React.useRef<CardData["events"][number] | null>(null);
  if (state.status === "ready" && state.data.kind === "event" && state.data.events[0])
    last.current = state.data.events[0];
  if (state.status === "failed") return <Failed>Couldn’t read your calendar.</Failed>;
  const loading = state.status === "loading";
  const data = state.status === "ready" ? state.data : null;
  const pending = editing ? {} : { add: PENDING.add };
  const onToggle = editing
    ? (todo: PlannerTodo) => editing.toggle(todo, checked, current, origin)
    : undefined;
  const onAsk = editing
    ? (todo: PlannerTodo) =>
        editing.ask(
          {
            kind: "todo",
            key: todo.id,
            day: todo.dueDay ?? "",
            title: todo.title,
            meta: [todo.due, todo.list].filter(Boolean).join(" · "),
          },
          chatId,
        )
    : undefined;
  const onDelete = editing ? (todo: PlannerTodo) => editing.remove(todoRemoval(todo)) : undefined;
  const drag = (event: PlannerEvent) => {
    const found = data?.events.find((e) => e.key === event.id);
    return found
      ? eventRef(found)
      : { kind: "event" as const, key: event.id, day: "", title: event.title, meta: "" };
  };
  const open = (view: PlannerView, day: string) =>
    openFull ? () => openFull(view, day) : undefined;

  if (tool === "todo_read") {
    const todos = data ? todosOf(data, prefs) : [];
    return (
      <TodoCard
        heading="Todos"
        onOpenFull={data ? openTodos : undefined}
        sub={loading ? undefined : `${todos.filter((t) => !t.done).length} open`}
        todos={todos}
        note={
          <>
            {data && <Notes data={data} what="this list" />}
            {feedback}
          </>
        }
        todoStatus={todoStatus}
        pending={editing ? undefined : PENDING.todo}
        addRow={data?.noList ? undefined : ""}
        onToggle={onToggle}
        onAsk={onAsk}
        onDelete={onDelete}
        liveAdd={data?.noList ? undefined : editing?.addRow()}
      />
    );
  }

  if (!data)
    return (
      <AgendaCard
        heading={args.from ? short(String(args.from)) : "Loading"}
        events={[]}
        calendars={[]}
        loading
        pending={pending}
        onOpenFull={
          args.from
            ? open(args.to && args.to !== args.from ? "week" : "day", String(args.from))
            : undefined
        }
      />
    );

  const calendars = calendarsOf(data, prefs);
  if (data.kind === "event") {
    const event = data.events[0] ?? (data.gone ? last.current : null);
    return <EventOf data={data} event={event} gone={data.gone} />;
  }
  const span = days(data.from, data.to);
  if (data.kind === "day") {
    const today = data.from === data.today;
    const events = data.events.map((e) => eventOf(e, data.from));
    return (
      <>
        <AgendaCard
          heading={today ? "Today" : weekdayOf(data.from)}
          sub={today ? `${weekdayOf(data.from)}, ${short(data.from)}` : short(data.from)}
          events={events}
          calendars={calendars}
          todos={todosOf(data, prefs)}
          empty={`Nothing on ${today ? "today" : weekdayOf(data.from)}.`}
          note={
            <>
              <Notes data={data} what="this day" />
              {feedback}
            </>
          }
          todoStatus={todoStatus}
          pending={pending}
          onOpenFull={open("day", data.from)}
          todoPending={editing ? undefined : PENDING.todo}
          onAdd={editing ? () => editing.add(data.from) : undefined}
          onToggle={onToggle}
          onAsk={onAsk}
          onDelete={onDelete}
          drag={editing ? drag : undefined}
          onOpenEvent={(id) => setOpened((now) => (now === id ? null : id))}
        />
        <Opened data={data} id={opened} />
      </>
    );
  }
  if (span === 7) {
    const dayList = Array.from({ length: 7 }, (_, i) => addDay(data.from, i));
    return (
      <>
        <WeekCard
          title={`${short(data.from)} – ${short(data.to)}`}
          days={dayList.map((d) => ({ weekday: weekdayOf(d).slice(0, 3), date: parts(d).d }))}
          events={data.events.map((e) => eventOf(e, data.from))}
          calendars={calendars}
          today={dayList.indexOf(data.today) >= 0 ? dayList.indexOf(data.today) : undefined}
          note={<Notes data={data} what="this week" />}
          onOpenFull={open("week", data.from)}
          onOpenEvent={(id) => setOpened((now) => (now === id ? null : id))}
          onPrevious={() => setWeeks((n) => n - 1)}
          onNext={() => setWeeks((n) => n + 1)}
        />
        <Opened data={data} id={opened} />
      </>
    );
  }
  return (
    <>
      <AgendaCard
        heading={`${short(data.from)} – ${short(data.to)}`}
        sub={`${span} days`}
        events={data.events.map((e) => eventOf(e, data.from, true))}
        calendars={calendars}
        empty="Nothing on."
        note={<Notes data={data} what="these days" />}
        pending={pending}
        onAdd={editing ? () => editing.add(data.from) : undefined}
        drag={editing ? drag : undefined}
        onOpenFull={open("week", mondayOf(data.from))}
        keepOrder
        onOpenEvent={(id) => setOpened((now) => (now === id ? null : id))}
      />
      <Opened data={data} id={opened} />
    </>
  );
}

/** The cards of a message's tool calls, in the order the calls were made. */
export function PlannerCards({ entries }: { entries: readonly ToolActivityEntry[] }) {
  const cards = entries.filter((entry) => entry.plannerCard);
  if (!cards.length) return null;
  return (
    <div className="pl-cards">
      {cards.map((entry) => (
        <PlannerCard
          key={entry.id}
          tool={entry.plannerCard!.tool}
          args={entry.plannerCard!.arguments}
        />
      ))}
    </div>
  );
}

// ---- Change cards ----

const LABELS: [string, string][] = [
  ["title", "Title"],
  ["date", "Date"],
  ["start", "Starts"],
  ["end", "Ends"],
  ["lastDate", "Last day"],
  ["allDay", "All day"],
  ["place", "Place"],
  ["notes", "Notes"],
  ["due", "Due"],
  ["done", "Done"],
  ["read", "Read"],
  ["flagged", "Flagged"],
  ["folder", "Folder"],
];
/** A value this long is cut in its row, so a card that asks also holds it whole. */
const ROW_MAX = 80;
const said = (key: string, value: unknown) => {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const text = String(value ?? "");
  if (!text) return "None";
  if (key === "date" || key === "lastDate" || key === "due")
    return isDay(text) ? short(text) : text;
  return text.length > ROW_MAX ? `${text.slice(0, ROW_MAX - 1)}…` : text;
};
const WHEN = new Set(["date", "lastDate"]);

// A stored change holds what was asked, which a refused one may have wrong: what isn't a date or a time is not said.
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A day as a change's row says it: "Today", or the weekday with the date; "" for what isn't a day. */
function dayWords(day: string, zone: string) {
  if (!isDay(day)) return "";
  return day === today(zone) ? "Today" : `${weekdayOf(day).slice(0, 3)}, ${short(day)}`;
}

/** When a new or a removed event or todo is, in one fact; "" when nothing says. */
function whenFact(change: PlannerChange, item: Record<string, unknown>): string {
  const value = (key: string) => String(item[key] ?? "");
  if (change.kind === "todo") {
    const due = [value("due"), change.day].find(isDay);
    return due ? `Due ${dayWords(due, change.zone)}` : "";
  }
  const date = [value("date"), change.day].find(isDay);
  if (!date) return "";
  const last = value("lastDate");
  const days = `${dayWords(date, change.zone)}${isDay(last) && last !== date ? ` – ${short(last)}` : ""}`;
  if (item.allDay) return `${days} · All day`;
  const [start, end] = [value("start"), value("end")];
  if (!CLOCK.test(start)) return days;
  return `${days} ${start}${CLOCK.test(end) ? `–${end}` : ""}`;
}

/** The calendar or list, only when it isn't the account's main one (a Google main calendar is named by its address). */
function containerFact(change: PlannerChange): string {
  const name = change.containerName;
  return change.containerMain || name.toLowerCase() === change.account.toLowerCase() ? "" : name;
}

/** A draft's recipients, or that a message is in the trash. */
function mailFacts(change: PlannerChange): string[] {
  const after = change.after ?? {};
  if (change.action !== "create") return change.action === "delete" ? ["In Trash"] : [];
  return [
    after.to ? `To ${after.to}` : "No recipient",
    after.cc ? `Cc ${after.cc}` : "",
    after.bcc ? `Bcc ${after.bcc}` : "",
    "Not sent",
  ];
}

/** A change to a repeating todo's overdue copies: how many, since when and where. */
function copyFacts(change: PlannerChange): string[] {
  const n = change.copies!.length;
  return [
    `${change.state === "asking" ? "All " : ""}${n}${change.of ? ` of ${change.of}` : ""} overdue copies`,
    isDay(change.day) ? `since ${short(change.day)}` : "",
    containerFact(change),
  ];
}

/** The long values a card that asks holds whole, behind a line that opens each. */
function longTexts(change: PlannerChange): { label: string; text: string }[] {
  const after = (change.after ?? {}) as Record<string, unknown>;
  const value = (key: string) => String(after[key] ?? "");
  const texts: [string, string][] = [];
  if (change.action === "create") {
    if (value("notes")) texts.push(["Notes", value("notes")]);
    if (value("body")) texts.push(["Text", value("body")]);
  } else
    for (const [key, label] of LABELS)
      if (typeof after[key] === "string" && value(key).length > ROW_MAX)
        texts.push([label, value(key)]);
  return texts.map(([label, text]) => ({ label, text }));
}

/** A change as its row draws it: was and now for each field that changed, or a new or deleted item's facts. */
export function changeCardOf(change: PlannerChange, tone: Tone): ChangeCardData {
  const before = (change.before ?? {}) as Record<string, unknown>;
  const after = (change.after ?? {}) as Record<string, unknown>;
  const changed = change.action === "change" || change.action === "complete";
  const was = changed
    ? LABELS.filter(([key]) => key in before || key in after)
        // The last day says something only for an event over several.
        .filter(
          ([key]) =>
            key !== "lastDate" || before.lastDate !== before.date || after.lastDate !== after.date,
        )
        // Ticking says it all with its verb.
        .filter(([key]) => !(change.action === "complete" && key === "done"))
        .filter(([key]) => before[key] !== after[key] || key === "notes")
        .map(([key, label]) => ({ label, was: said(key, before[key]), now: said(key, after[key]) }))
    : [];
  const item = change.action === "delete" ? before : after;
  const facts = (
    change.copies
      ? copyFacts(change)
      : change.kind === "email"
        ? mailFacts(change)
        : changed
          ? // A change that leaves the day alone still says which day's item it is.
            [
              was.some((w) => LABELS.some(([k, l]) => l === w.label && WHEN.has(k))) || !change.day
                ? ""
                : dayWords(change.day, change.zone),
              containerFact(change),
            ]
          : change.answer
            ? [change.state === "asking" ? "The organizer isn’t told" : "", containerFact(change)]
            : [whenFact(change, item), String(item.place ?? ""), containerFact(change)]
  ).filter(Boolean);
  const body =
    change.kind === "email" ? (change.after?.body ?? "").replace(/\s+/g, " ").trim() : "";
  const asking = change.state === "asking";
  const answered = change.answer && change.state === "done";
  return {
    action: change.action,
    kind: change.kind,
    title: change.title || "Untitled",
    tone,
    account: change.account,
    ...(change.byDefault ? { byDefault: true } : {}),
    ...(facts.length ? { facts } : {}),
    ...(was.length ? { was } : {}),
    ...(asking ? { texts: longTexts(change) } : {}),
    ...(!asking && change.action === "create" && body ? { preview: body } : {}),
    ...(change.answer ? { answer: change.answer } : {}),
    state: change.state,
    ...(answered
      ? { reason: "The organizer isn’t told. Can’t be undone." }
      : change.reason
        ? { reason: change.reason }
        : {}),
    ...(change.signIn ? { signIn: true } : {}),
    undoable: change.undoable,
    // Undo of a delete can only make it again.
    ...(change.action === "delete" && change.kind !== "email"
      ? {
          undoNote: change.copies
            ? "Undo makes them again as new items"
            : "Undo makes it again as a new item",
        }
      : {}),
  };
}

type ChangesApi = {
  jai?: {
    planner?: { undo?(chatId: string, callId: string): Promise<unknown> };
    answerDecision?(id: string, option: number): Promise<unknown>;
  };
};

/** The changes of a message's write calls, in the order they were made: one card, a row each. */
export function PlannerChanges({
  entries,
  chatId,
}: {
  entries: readonly ToolActivityEntry[];
  chatId: string;
}) {
  const {
    prefs = NO_PREFS,
    openFull,
    openTodos,
    available,
  } = React.useContext(PlannerActionsContext);
  const [rows, setRows] = React.useState<Record<string, { busy?: boolean; error?: string }>>({});
  const changes = entries.filter((entry) => entry.plannerChange);
  if (!changes.length) return null;
  const run = (id: string, start: () => Promise<unknown> | undefined) => {
    setRows((all) => ({ ...all, [id]: { busy: true } }));
    void Promise.resolve(start()).then(
      () => setRows((all) => ({ ...all, [id]: {} })),
      (e: unknown) => setRows((all) => ({ ...all, [id]: { error: cleanIpcErrorMessage(e) } })),
    );
  };
  const jai = (window as unknown as ChangesApi).jai;
  return (
    <PlannerChangeCard
      items={changes.map((entry) => {
        const { change, decisionId } = entry.plannerChange!;
        const id = entry.id;
        return {
          key: id,
          change: changeCardOf(change, prefs.accountTones[change.account] ?? "accent"),
          ...rows[id],
          onUndo:
            available === false ? undefined : () => run(id, () => jai?.planner?.undo?.(chatId, id)),
          onApply:
            available !== false && decisionId
              ? () => run(id, () => jai?.answerDecision?.(decisionId, 0))
              : undefined,
          onDecline:
            available !== false && decisionId
              ? () => run(id, () => jai?.answerDecision?.(decisionId, 1))
              : undefined,
          // A todo is in the Todos pane, whatever its day; mail has no pane here.
          onOpen:
            change.kind === "todo"
              ? openTodos
              : change.kind === "event" && openFull && isDay(change.day)
                ? () => openFull("day", change.day)
                : undefined,
          onSignIn: () => run(id, () => api()?.accounts?.connect(change.provider)),
        };
      })}
    />
  );
}
