import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@jai/ui/components/ui/popover";
import type { PlannerPrefs } from "@jai/plugin-api/contracts";
import { clockAt, dayOf, macZone, minutesOf } from "@jai/engine/zoned-time";
import {
  CalendarsMenu,
  EventPopover,
  MonthGrid,
  PlannerNotice,
  TimeGrid,
  TodoAdd,
  type PlannerCalendar,
  type PlannerEvent,
  type PlannerTodo,
  type PlannerView,
  type Tone,
} from "./Planner";
import {
  NO_PREFS,
  PENDING,
  PLANNER_REFRESH,
  PlannerActionsContext,
  calendarsOf,
  eventOf,
  eventRef,
  parts,
  short,
  todoRemoval,
  todosOf,
  useCardData,
  weekdayOf,
  whenOf,
  type CardData,
} from "./PlannerCards";
import {
  CalendarPane,
  CalendarsButton,
  DayList,
  MonthList,
  NewEventArea,
  PaneEmpty,
  TodoGroups,
  TodosPane,
} from "./PlannerPanes";
import { addDay, dayCount, hoursOf, moveDay, rangeOf, titleOf } from "./plannerDates";

/**
 * The Calendar and Todos panes, live (docs/design/planner-panes.md). They draw from the same store as the cards, through the same reads;
 * what the user changes here goes through PlannerEditing.tsx. The Planner's page, which they are beside, does the refreshing
 * (usePlannerRefresh).
 */

/** From this width of the pane, Week and Month are the full grids; below it, a list of days and a small month. */
export const WIDE_FROM = 560;

/** The view and the day the Calendar pane is on; no day is today, which moves on at midnight. */
export type CalendarAt = { view: PlannerView; day?: string };

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PROVIDER_PAGE = {
  microsoft: "https://outlook.live.com/calendar/",
  google: "https://calendar.google.com/",
};
const OFFLINE_ROW = "Offline. Nothing can be changed until you’re back online.";
const refresh = () => window.dispatchEvent(new window.CustomEvent(PLANNER_REFRESH));

/** Today and the minutes after midnight, in the zone the events were read in; read again every minute. */
function useNow(zone: string | undefined) {
  const [instant, setInstant] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setInstant(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const at = zone || macZone();
  return { today: dayOf(instant, at), minutes: minutesOf(instant, at) };
}

/**
 * The events of a range for its grid or lists, `day` counted from `from`. A timed event that goes past midnight is drawn on each of its
 * days; with `perDay`, so is an all-day one of several days (lists and the month have no bars across days).
 */
export function gridEvents(data: CardData, perDay: boolean): PlannerEvent[] {
  const count = dayCount(data.from, data.to);
  return data.events.flatMap((e) => {
    const base = eventOf(e, data.from);
    if (e.start === undefined) {
      if (!perDay) return [base];
      return Array.from({ length: Math.min(e.days, count - base.day) }, (_, i) => ({
        ...base,
        day: base.day + i,
        days: 1,
      }));
    }
    if (!e.last || e.lastEnd === undefined) return [base];
    const days = dayCount(e.day, e.last);
    return Array.from({ length: days }, (_, i) => ({
      ...base,
      day: base.day + i,
      start: i ? 0 : e.start,
      end: i === days - 1 ? e.lastEnd : 24 * 60,
    })).filter((part) => part.day < count && part.end! > part.start!);
  });
}

/** The pane's title: short while it is narrow, in full where a wide week has the room. */
function paneTitle(view: PlannerView, day: string, today: string, wide: boolean) {
  if (view === "month" || (view === "week" && wide)) return titleOf(view, day);
  const { from, to } = rangeOf(view, day);
  const year = to.slice(0, 4) === today.slice(0, 4) ? "" : `, ${to.slice(0, 4)}`;
  if (view === "day") return `${weekdayOf(day).slice(0, 3)}, ${short(day)}${year}`;
  const end = from.slice(0, 7) === to.slice(0, 7) ? parts(to).d : short(to);
  return `${short(from)} – ${end}${year}`;
}

/** What a pane says about the accounts: offline and how old, signed out, a read that failed. */
function Notices({
  data,
  failed,
  what,
  onSettings,
}: {
  data: CardData | null;
  failed: boolean;
  /** "calendar" or "todos". */
  what: string;
  onSettings?: () => void;
}) {
  const retry = (
    <Button variant="outline" size="sm" onClick={refresh}>
      Try Again
    </Button>
  );
  const issues = data?.issues ?? [];
  const offline = data && (data.offline || issues.some((i) => i.kind === "offline"));
  const out: React.ReactNode[] = [];
  if (failed)
    out.push(
      <PlannerNotice key="failed" tone="red" action={retry}>
        Couldn’t read your {what}.
      </PlannerNotice>,
    );
  if (offline)
    out.push(
      <PlannerNotice key="offline">
        Offline. Showing what JAI read at {clockAt(data.asOf, data.zone)}. Nothing can be changed
        until you’re back online.
      </PlannerNotice>,
    );
  for (const issue of issues) {
    if (issue.kind === "offline") continue;
    const key = `${issue.account}|${issue.kind}`;
    out.push(
      issue.provider === "apple" ? (
        <PlannerNotice
          key={key}
          tone="red"
          action={
            <Button variant="outline" size="sm" onClick={onSettings}>
              Settings…
            </Button>
          }
        >
          {issue.message}
        </PlannerNotice>
      ) : issue.kind === "signed-out" ? (
        <PlannerNotice
          key={key}
          tone="red"
          action={
            <Button variant="outline" size="sm" onClick={onSettings}>
              Settings…
            </Button>
          }
        >
          {issue.provider === "google" ? "Google" : "Microsoft"} stopped JAI’s access to{" "}
          {issue.account}. Its calendars and tasks aren’t shown.
        </PlannerNotice>
      ) : (
        <PlannerNotice
          key={key}
          tone={issue.kind === "not-saved" ? "orange" : "red"}
          action={issue.kind === "failed" ? retry : undefined}
        >
          {issue.message}
        </PlannerNotice>
      ),
    );
  }
  return out.length ? <>{out}</> : null;
}

/** A Popover's own box is taken off: what is put in it draws its own. */
const BARE_POPUP = "w-auto gap-0 overflow-auto p-0 max-h-(--available-height)";

/** The opened event's popover, beside what was picked, kept inside the window. */
function Floating({
  label,
  anchor,
  onClose,
  children,
}: {
  /** The dialog's name. */
  label: string;
  anchor: HTMLElement;
  onClose: () => void;
  children: React.ReactNode;
}) {
  // On the side with room: to the right of what is in the left half of the window, else to its left, over the chat.
  const box = anchor.getBoundingClientRect();
  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        // A press on what opened it is left to its click, which closes it: closing on the press would let that click open it again.
        if (open || anchor.contains(details.event?.target as Node)) return;
        onClose();
      }}
    >
      <PopoverContent
        aria-label={label}
        anchor={anchor}
        side={box.left + box.width / 2 < window.innerWidth / 2 ? "right" : "left"}
        align="start"
        sideOffset={6}
        className={`pl-float ${BARE_POPUP}`}
        finalFocus={() => (anchor.isConnected ? anchor : false)}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** The header's Calendars button and its menu: the one place calendars are shown, hidden and coloured. */
function Calendars({
  calendars,
  prefs,
  setPrefs,
  onAccounts,
}: {
  calendars: PlannerCalendar[];
  prefs: PlannerPrefs;
  setPrefs?: (next: PlannerPrefs) => void;
  onAccounts?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [coloring, setColoring] = React.useState<string>();
  const close = () => {
    setOpen(false);
    setColoring(undefined);
  };
  const accounts = [...new Set(calendars.map((c) => c.account))].sort();
  // The dot of an account with no colour picked: its first calendar's.
  const accountTones = Object.fromEntries(
    accounts.map((a) => [a, prefs.accountTones[a] ?? calendars.find((c) => c.account === a)!.tone]),
  );
  const toggle = (id: string, wholeAccount: boolean) => {
    const calendar = calendars.find((c) => c.id === id)!;
    const ids = wholeAccount
      ? calendars.filter((c) => c.account === calendar.account).map((c) => c.id)
      : [id];
    const rest = prefs.hidden.filter((hidden) => !ids.includes(hidden));
    setPrefs?.({ ...prefs, hidden: calendar.shown ? [...rest, ...ids] : rest });
  };
  const color = (key: string, tone: Tone) => {
    // A calendar follows its account's colour unless it was given its own.
    if (key.startsWith("account:"))
      return setPrefs?.({
        ...prefs,
        accountTones: { ...prefs.accountTones, [key.slice("account:".length)]: tone },
      });
    const calendar = calendars.find((c) => c.id === key)!;
    const { [key]: _was, ...calendarTones } = prefs.calendarTones;
    // Given its account's colour, it follows the account again.
    if (tone !== prefs.accountTones[calendar.account]) calendarTones[key] = tone;
    setPrefs?.({ ...prefs, calendarTones });
  };
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <PopoverTrigger render={<CalendarsButton />} />
      <PopoverContent aria-label="Calendars" align="end" className={`pl-menu-float ${BARE_POPUP}`}>
        <CalendarsMenu
          calendars={calendars}
          accountTones={accountTones}
          coloring={coloring}
          onColoring={setColoring}
          onToggle={toggle}
          onColor={color}
          onAccounts={() => {
            close();
            onAccounts?.();
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** Whether the pane is wide enough for the full grids, followed as it is dragged. */
function useWide(pane: React.RefObject<HTMLDivElement | null>) {
  const [wide, setWide] = React.useState(false);
  React.useLayoutEffect(() => {
    const element = pane.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    setWide(element.clientWidth >= WIDE_FROM);
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= WIDE_FROM));
    observer.observe(element);
    return () => observer.disconnect();
  }, [pane]);
  return wide;
}

export function CalendarPaneHost({
  at,
  onShow,
}: {
  at: CalendarAt;
  onShow: (at: CalendarAt) => void;
}) {
  const {
    prefs = NO_PREFS,
    setPrefs,
    openAccounts,
    editing,
  } = React.useContext(PlannerActionsContext);
  const pane = React.useRef<HTMLDivElement>(null);
  const wide = useWide(pane);
  const { view } = at;
  // The main process's day, the one the reads and the cards go by; the clock's until the first read is back.
  const read = React.useRef<{ zone: string; today: string }>(undefined);
  const now = useNow(read.current?.zone);
  const clockToday = now.today;
  const day = at.day ?? read.current?.today ?? clockToday;
  const { from, to } = rangeOf(view, day);
  const { state } = useCardData("calendar_read", { from, to });
  // For one render after a move the answer is still the last range's: it is not drawn on the new days.
  const data =
    state.status === "ready" && state.data.from === from && state.data.to === to
      ? state.data
      : null;
  if (data) read.current = { zone: data.zone, today: data.today };
  const today = read.current?.today ?? clockToday;
  const failed = state.status === "failed";

  const calendars = data ? calendarsOf(data, prefs) : [];
  // The menu keeps its list while another range is read.
  const known = React.useRef<PlannerCalendar[]>([]);
  if (data) known.current = calendars;
  const menuCalendars = data ? calendars : known.current;

  const grid = view === "day" || wide;
  const events = data ? gridEvents(data, view === "month" || !grid) : [];

  // A grid widened for an early or late event starts scrolled to the morning, not to midnight.
  const drawn = data !== null;
  const scrolled = React.useRef("");
  React.useLayoutEffect(() => {
    const hours = pane.current?.querySelector<HTMLElement>(".pl-hours");
    const slots = pane.current?.querySelectorAll(".pl-hour-labels > .pl-hour-label");
    if (!drawn || !hours || !slots?.length) return;
    // Once for each grid: a hidden pane runs this again when it is shown, and keeps where the person scrolled.
    const shape = `${from}|${to}|${view}|${grid}`;
    if (scrolled.current === shape) return;
    scrolled.current = shape;
    const first = Number(slots[0].textContent?.slice(0, 2));
    if (first < 8) hours.scrollTop = (hours.scrollHeight * (8 - first)) / slots.length;
  }, [drawn, from, to, view, grid]);

  // The opened event: closed by a move or a change of layout, and when a fresh read no longer has it.
  const [opened, setOpened] = React.useState<{ id: string; anchor: HTMLElement } | null>(null);
  React.useEffect(() => setOpened(null), [from, to, view, wide]);
  const openEvent = (id: string, anchor: HTMLElement) =>
    setOpened((was) => (was?.anchor === anchor ? null : { id, anchor }));
  const found = opened ? data?.events.find((e) => e.key === opened.id) : undefined;
  const foundCalendar = found ? calendars.find((c) => c.id === found.calendar) : undefined;
  const drag = editing
    ? (event: PlannerEvent) => eventRef(data!.events.find((e) => e.key === event.id)!)
    : undefined;

  const show = (next: PlannerView, to: string) =>
    onShow({ view: next, ...(to === today ? {} : { day: to }) });
  const onNew = editing
    ? (where: { day: string; start?: number }) => editing.add(where.day, where.start)
    : undefined;
  const area = (fallback: string, children: React.ReactNode) => (
    <NewEventArea fallback={fallback} onNew={onNew}>
      {children}
    </NewEventArea>
  );

  const selected = (e: PlannerEvent) =>
    e.id === opened?.id ? { ...e, look: "selected" as const } : e;
  const days = Array.from({ length: dayCount(from, to) }, (_, i) => addDay(from, i));
  const todayIndex = days.includes(today) ? days.indexOf(today) : undefined;
  const dayList = (date: string, heading: string) => (
    <DayList
      key={date}
      heading={heading}
      day={date}
      events={events.filter((e) => days[e.day] === date)}
      calendars={calendars}
      today={date === today}
      selected={opened?.id}
      onOpen={openEvent}
      drag={drag}
    />
  );
  const reading = !data && !failed && (
    <p className="pl-reading" role="status">
      Reading Outlook and Google…
    </p>
  );
  // Nothing to say about these days: the read failed, or they were never saved. An empty body, not "Nothing on".
  const unread =
    failed || Boolean(!data?.events.length && data?.issues.some((i) => i.kind === "not-saved"));

  let body: React.ReactNode;
  if (data?.none)
    body = (
      <PaneEmpty
        title="No calendars yet"
        text="Add an Outlook or Google account to see its events and todos here."
      >
        <Button size="sm" onClick={openAccounts}>
          Add an Account…
        </Button>
      </PaneEmpty>
    );
  else if (calendars.length && calendars.every((c) => !c.shown))
    body = (
      <PaneEmpty title="All calendars are hidden">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            setPrefs?.({
              ...prefs,
              hidden: prefs.hidden.filter((id) => !calendars.some((c) => c.id === id)),
            })
          }
        >
          Show All
        </Button>
      </PaneEmpty>
    );
  else if (unread) body = <PaneEmpty />;
  else if (view === "day" || (view === "week" && wide)) {
    const hours = hoursOf(events.filter((e) => !prefs.hidden.includes(e.calendar)));
    body = area(
      day,
      <>
        <TimeGrid
          days={days.map((date) => ({
            weekday: weekdayOf(date).slice(0, 3),
            date: parts(date).d,
          }))}
          newDays={days}
          events={events.map(selected)}
          calendars={calendars}
          today={todayIndex}
          now={
            now.minutes >= hours.from * 60 && now.minutes <= hours.to * 60 ? now.minutes : undefined
          }
          from={hours.from}
          to={hours.to}
          onOpen={openEvent}
        />
        {reading}
      </>,
    );
  } else if (view === "week")
    body = data
      ? area(
          todayIndex === undefined ? from : today,
          <div className="pl-pane-agenda">
            {days.map((date) => dayList(date, `${weekdayOf(date).slice(0, 3)}, ${short(date)}`))}
          </div>,
        )
      : reading;
  else if (wide)
    body = area(
      day,
      <>
        <MonthGrid
          weekdays={WEEKDAYS}
          cells={days.map((date) => ({
            date: parts(date).d,
            out: date.slice(0, 7) !== day.slice(0, 7),
          }))}
          newDays={days}
          events={events.map(selected)}
          calendars={calendars}
          today={todayIndex}
          onOpen={openEvent}
          onMore={(cell) => show("day", days[cell])}
        />
        {reading}
      </>,
    );
  else {
    const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id));
    const busy = [
      ...new Set(events.filter((e) => shown.has(e.calendar)).map((e) => days[e.day])),
    ].filter((date) => date?.slice(0, 7) === day.slice(0, 7));
    body = area(
      day,
      <MonthList picked={day} today={today} busy={busy} onPick={(next) => show("month", next)}>
        {data ? dayList(day, `${weekdayOf(day).slice(0, 3)}, ${short(day)}`) : reading}
      </MonthList>,
    );
  }

  return (
    <>
      <CalendarPane
        ref={pane}
        view={view}
        title={paneTitle(view, day, today, wide)}
        calendarsMenu={
          <Calendars
            calendars={menuCalendars}
            prefs={prefs}
            setPrefs={setPrefs}
            onAccounts={openAccounts}
          />
        }
        onView={(next) => show(next, day)}
        onMove={(by) => show(view, moveDay(view, day, by))}
        onToday={() => onShow({ view })}
        notices={<Notices data={data} failed={failed} what="calendar" onSettings={openAccounts} />}
      >
        {body}
      </CalendarPane>
      {opened && found && foundCalendar && (
        <Floating label={found.title} anchor={opened.anchor} onClose={() => setOpened(null)}>
          <EventPopover
            bare
            event={eventOf(found, from)}
            calendar={foundCalendar}
            when={whenOf(found)}
            pending={editing ? undefined : PENDING.edit}
            {...(editing
              ? {
                  onAsk: () => editing.ask(eventRef(found)),
                  onEdit: () => {
                    setOpened(null);
                    editing.edit(found.key);
                  },
                  onDelete: () => {
                    setOpened(null);
                    editing.remove({
                      key: found.key,
                      title: found.title,
                      account: found.account,
                    });
                  },
                  onAnswer: (answer: "accept" | "tentative" | "decline") => {
                    setOpened(null);
                    editing.answer(found.key, answer);
                  },
                }
              : {})}
            onOpenProvider={() =>
              void (
                window as unknown as { jai: { openLink(href: string): Promise<unknown> } }
              ).jai.openLink(PROVIDER_PAGE[foundCalendar.provider])
            }
          />
        </Floating>
      )}
    </>
  );
}

/** No days: every open todo, overdue as of today. Of a repeating todo's copies still to come, only the next. */
const TODOS_ASKED = { upcoming: "next" };

export function TodosPaneHost() {
  const { prefs = NO_PREFS, openAccounts, editing } = React.useContext(PlannerActionsContext);
  const { state, current } = useCardData("todo_read", TODOS_ASKED, editing?.todoToggles);
  const data = state.status === "ready" ? state.data : null;
  const failed = state.status === "failed";
  const today = data?.today ?? "";
  const todos: PlannerTodo[] = data
    ? todosOf(data, prefs).map((t) => (t.dueDay === today ? { ...t, due: "Today" } : t))
    : [];
  const accountsWith = (...kinds: string[]) => [
    ...new Set(data?.issues.filter((i) => kinds.includes(i.kind)).map((i) => i.account)),
  ];
  // The accounts that couldn't be reached: their rows are what was saved, and none can change.
  const offline = new Set(accountsWith("offline", "not-saved"));
  const unread =
    failed || Boolean(!data?.todos.length && data?.issues.some((i) => i.kind === "not-saved"));
  // Adding is off only until the first read, and once no list is left that can be reached.
  const limits = {
    off: data ? undefined : failed ? "Couldn’t read your todos." : "Reading…",
    unreachable: accountsWith("offline", "not-saved", "signed-out"),
    why: offline.size ? OFFLINE_ROW : "No todo list can be reached.",
  };
  return (
    <TodosPane
      sub={data && !data.none && !unread ? `${todos.length} open` : undefined}
      notices={<Notices data={data} failed={failed} what="todos" onSettings={openAccounts} />}
      // The live row stays mounted whatever can't be reached: what is typed in it is kept.
      add={
        data?.none || data?.noList ? undefined : editing ? (
          editing.addRow(limits)
        ) : (
          <TodoAdd off={limits.off ?? PENDING.todo} onAdd={async () => PENDING.todo} />
        )
      }
    >
      {data?.none ? (
        <PaneEmpty
          title="No todo lists yet"
          text="Add an Outlook or Google account, or connect Apple Reminders, to see your todos here."
        >
          <Button size="sm" onClick={openAccounts}>
            Open Accounts…
          </Button>
        </PaneEmpty>
      ) : !data ? (
        !failed && (
          <p className="pl-empty" role="status">
            Reading…
          </p>
        )
      ) : todos.length ? (
        <TodoGroups
          todos={todos}
          today={today}
          pending={(t) =>
            !editing ? PENDING.todo : offline.has(t.account ?? "") ? OFFLINE_ROW : undefined
          }
          onToggle={
            editing ? (t) => editing.toggle(t, state.checked ?? new Set(), current) : undefined
          }
          onAsk={
            editing
              ? (t) =>
                  editing.ask({
                    kind: "todo",
                    key: t.id,
                    day: t.dueDay ?? "",
                    title: t.title,
                    meta: [t.due, t.list].filter(Boolean).join(" · "),
                  })
              : undefined
          }
          onDelete={editing ? (t) => editing.remove(todoRemoval(t)) : undefined}
        />
      ) : unread ? null : (
        <p className="pl-empty">Nothing to do.</p>
      )}
    </TodosPane>
  );
}
