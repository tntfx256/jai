import { useRef, type MouseEvent, type ReactNode, type Ref } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Calendar } from "@jai/ui/components/ui/calendar";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import { ToggleGroup, ToggleGroupItem } from "@jai/ui/components/ui/toggle-group";
import {
  AgendaRow,
  TodoRow,
  type PlannerCalendar,
  type PlannerDrag,
  type PlannerEvent,
  type PlannerTodo,
  type PlannerView,
} from "./Planner";
import { pickedDate, pickedDay } from "./plannerDates";

/**
 * The Planner's Calendar and Todos panes of the inspector (docs/design/planner-panes.md). Every part here draws from its props, so the
 * design boards hold them in fixed states and PlannerPanesHost.tsx feeds them live data.
 */

const VIEWS: [PlannerView, string][] = [
  ["day", "Day"],
  ["week", "Week"],
  ["month", "Month"],
];

/** The header's button for the calendars menu. */
export function CalendarsButton(props: React.ComponentProps<typeof Button>) {
  return (
    <Button variant="ghost" size="sm" {...props}>
      Calendars
      <ChevronDown aria-hidden="true" />
    </Button>
  );
}

/** The Calendar pane: the range and its controls on the pane, the grid or list in the body inset in it. */
export function CalendarPane({
  view,
  title,
  calendarsMenu,
  onView,
  onMove,
  onToday,
  notices,
  children,
  ref,
}: {
  view: PlannerView;
  title: string;
  calendarsMenu?: ReactNode;
  onView?: (view: PlannerView) => void;
  onMove?: (by: -1 | 1) => void;
  onToday?: () => void;
  notices?: ReactNode;
  children: ReactNode;
  /** The pane itself, for its width. */
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div className="pl-pane" ref={ref}>
      <header className="pl-pane-head">
        <div className="pl-pane-row">
          <h2 className="pl-pane-title">{title}</h2>
          {calendarsMenu ?? <CalendarsButton aria-haspopup="dialog" />}
        </div>
        <div className="pl-pane-row">
          <ToggleGroup
            className="pl-seg"
            aria-label="View"
            value={[view]}
            // Pressing the one that is on would leave none on.
            onValueChange={([next]) => next && onView?.(next as PlannerView)}
          >
            {VIEWS.map(([v, label]) => (
              <ToggleGroupItem key={v} value={v} className="pl-plain pl-seg-item">
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <div className="pl-nav" role="group" aria-label="Move in time">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Previous"
              onClick={() => onMove?.(-1)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button variant="outline" size="sm" onClick={onToday}>
              Today
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Next" onClick={() => onMove?.(1)}>
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        </div>
      </header>
      {notices}
      <div className="pl-pane-body">{children}</div>
    </div>
  );
}

/** What a pane says in place of its grid or list: no account, every calendar hidden. */
export function PaneEmpty({
  title,
  text,
  children,
}: {
  title?: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <div className="pl-pane-empty">
      {title && <p className="pl-empty-title">{title}</p>}
      {text && <p className="pl-empty">{text}</p>}
      {children}
    </div>
  );
}

/** A day, and a time in it when one was pointed at (minutes after midnight). */
export type NewAt = { day: string; start?: number };

/** What a press is on: a day of a list, a month or a column, and in a column the half hour under the pointer. */
function newAt(event: MouseEvent): NewAt | null {
  const at = (event.target as Element).closest<HTMLElement>("[data-new-day], td[data-day]");
  if (!at) return null;
  const day = at.dataset.newDay ?? at.dataset.day!;
  const { newFrom, newTo } = at.dataset;
  if (newFrom === undefined) return { day };
  const box = at.getBoundingClientRect();
  const share = box.height ? (event.clientY - box.top) / box.height : 0;
  const [from, to] = [Number(newFrom) * 60, Number(newTo) * 60];
  const start = Math.floor((from + share * (to - from)) / 30) * 30;
  return { day, start: Math.min(Math.max(start, from), to - 30) };
}

/** A press on one of these is the event's, not a place for a new one. */
const AN_EVENT = ".pl-event, .pl-agenda-row, .pl-line, .pl-more, .pl-chip";

/**
 * Where a new event can be asked for by hand: double-click a day or a time, or right-click it for "New Event…".
 * `fallback` is the day a right-click outside any day means.
 */
export function NewEventArea({
  fallback,
  onNew,
  children,
}: {
  fallback: string;
  /** Without it (the design boards) the area only holds what is in it. */
  onNew?: (at: NewAt) => void;
  children: ReactNode;
}) {
  const pointed = useRef<NewAt>({ day: fallback });
  if (!onNew) return <div className="pl-pane-new">{children}</div>;
  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={<div />}
        className="pl-pane-new"
        onContextMenu={(event) => (pointed.current = newAt(event) ?? { day: fallback })}
        onDoubleClick={(event) => {
          if ((event.target as Element).closest(AN_EVENT)) return;
          const at = newAt(event);
          if (at) onNew(at);
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={() => onNew(pointed.current)}>New Event…</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** One day's events under its name: the Week pane is seven of these, the Month pane shows the picked one. */
export function DayList({
  heading,
  day,
  events,
  calendars,
  today,
  selected,
  onOpen,
  drag,
}: {
  heading: string;
  /** YYYY-MM-DD, where a new event can be asked for. */
  day?: string;
  /** That day's. Those of hidden calendars are left out. */
  events: PlannerEvent[];
  calendars: PlannerCalendar[];
  today?: boolean;
  /** The id of the opened event. */
  selected?: string;
  onOpen?: (id: string, element: HTMLElement) => void;
  /** What an event's row carries when dragged onto the chat's box. */
  drag?: (event: PlannerEvent) => PlannerDrag;
}) {
  const tones = new Map(calendars.filter((c) => c.shown).map((c) => [c.id, c.tone]));
  const listed = events
    .filter((e) => tones.has(e.calendar))
    .sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
  return (
    <section className="pl-pane-day" data-today={today || undefined} data-new-day={day}>
      <h3>
        {heading}
        {today && <span>Today</span>}
        {!listed.length && <span className="pl-pane-none">Nothing on</span>}
      </h3>
      {listed.length > 0 && (
        <ul>
          {listed.map((e) => (
            <AgendaRow
              key={e.id}
              event={e}
              tone={tones.get(e.calendar)!}
              look={e.id === selected ? "hover" : undefined}
              onOpen={onOpen}
              drag={drag}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** A small month, a dot on each day with something on, and what is under it (the picked day's events). */
export function MonthList({
  picked,
  today,
  busy,
  onPick,
  children,
}: {
  /** YYYY-MM-DD: the month shown is its month. */
  picked: string;
  today?: string;
  /** The days with a dot. */
  busy: string[];
  onPick?: (day: string) => void;
  children?: ReactNode;
}) {
  const date = pickedDate(picked)!;
  const month = new Date(date.getFullYear(), date.getMonth(), 1);
  return (
    <div className="pl-pane-month">
      <Calendar
        mode="single"
        required
        weekStartsOn={1}
        month={month}
        // The keyboard can walk out of the month: the picked day follows it.
        onMonthChange={(next) => onPick?.(pickedDay(next))}
        today={today ? pickedDate(today) : undefined}
        selected={date}
        onSelect={(day) => day && onPick?.(pickedDay(day))}
        modifiers={{ busy: busy.map((day) => pickedDate(day)!) }}
        modifiersClassNames={{ busy: "pl-has-events" }}
        classNames={{ month_caption: "pl-hidden", nav: "pl-hidden" }}
      />
      {children}
    </div>
  );
}

/** The Todos pane: the add row and the groups in the body. It has no days of its own. */
export function TodosPane({
  sub,
  notices,
  add,
  children,
}: {
  /** How many are open. */
  sub?: string;
  notices?: ReactNode;
  add?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="pl-pane">
      <header className="pl-pane-head">
        <div className="pl-pane-row">
          <h2 className="pl-pane-title">Todos</h2>
          {sub && <span className="pl-card-sub">{sub}</span>}
        </div>
      </header>
      {notices}
      <div className="pl-pane-body">
        <div className="pl-todos">
          {add}
          {children}
        </div>
      </div>
    </div>
  );
}

export type Due = "overdue" | "today" | "upcoming" | "none";
const HEADINGS: [Due, string][] = [
  ["overdue", "Overdue"],
  ["today", "Today"],
  ["upcoming", "Upcoming"],
  ["none", "No date"],
];
export const dueOf = (todo: PlannerTodo, today: string): Due =>
  todo.group === "overdue"
    ? "overdue"
    : !todo.dueDay
      ? "none"
      : todo.dueDay <= today
        ? "today"
        : "upcoming";

/** The open todos by when they are due. */
export function TodoGroups({
  todos,
  today,
  hover,
  pending,
  onToggle,
  onAsk,
  onDelete,
}: {
  todos: PlannerTodo[];
  today: string;
  /** The row drawn under the pointer. */
  hover?: string;
  /** Why this row can't be changed now: its circle is disabled with this as its title, and it has no buttons. */
  pending?: (todo: PlannerTodo) => string | undefined;
  onToggle?: (todo: PlannerTodo) => void;
  onAsk?: (todo: PlannerTodo) => void;
  onDelete?: (todo: PlannerTodo) => void;
}) {
  return HEADINGS.map(([key, label]) => {
    const list = todos.filter((t) => dueOf(t, today) === key);
    if (!list.length) return null;
    return (
      <section key={key} className="pl-todo-group">
        <h3 data-overdue={key === "overdue" || undefined}>{label}</h3>
        <ul>
          {list.map((t) => {
            const why = pending?.(t);
            return (
              <TodoRow
                key={t.id}
                todo={t}
                look={t.id === hover ? "hover" : undefined}
                pending={why}
                onToggle={onToggle}
                onAsk={why ? undefined : onAsk}
                onDelete={why ? undefined : onDelete}
              />
            );
          })}
        </ul>
      </section>
    );
  });
}
