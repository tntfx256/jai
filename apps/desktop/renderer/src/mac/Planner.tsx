import { useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { hhmm } from "@jai/engine/zoned-time";
import { clockOf, laneOut, pickedDate, pickedDay } from "./plannerDates";
import {
  CalendarDays,
  Check,
  CircleCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ListTodo,
  Mail,
  ExternalLink,
  Maximize2,
  MapPin,
  MessageSquarePlus,
  MessageSquareText,
  Pencil,
  Plus,
  Repeat,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { DialogFooter, DialogHeader, DialogTitle } from "@jai/ui/components/ui/dialog";
import { Button } from "@jai/ui/components/ui/button";
import { Calendar } from "@jai/ui/components/ui/calendar";
import { Checkbox } from "@jai/ui/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import { Input } from "@jai/ui/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@jai/ui/components/ui/popover";
import { Switch } from "@jai/ui/components/ui/switch";
import { Textarea } from "@jai/ui/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@jai/ui/components/ui/toggle-group";
import { ScheduleNotice } from "./Schedules";

/**
 * The Planner (docs/design/planner.md): events and todos from the accounts in Settings > Accounts, as cards in its chat and in the
 * inspector's Calendar and Todos panes (PlannerPanes.tsx).
 * Every part here draws from its props, so the design boards hold them in fixed states and the app feeds them live data.
 */

export type PlannerView = "day" | "week" | "month";
export type Tone = "accent" | "green" | "purple" | "orange" | "teal" | "red";

/** The colours a calendar or an account can take, in the order the colour menu shows them. */
export const TONES: readonly Tone[] = ["red", "orange", "green", "teal", "accent", "purple"];
const TONE_NAMES: Record<Tone, string> = {
  red: "Red",
  orange: "Orange",
  green: "Green",
  teal: "Teal",
  accent: "Blue",
  purple: "Purple",
};

export type PlannerCalendar = {
  /** Its account's colour: the dot beside the address, whatever the calendar's own is. */
  accountTone?: Tone;
  id: string;
  name: string;
  /** The account address it belongs to. */
  account: string;
  provider: "microsoft" | "google";
  tone: Tone;
  shown: boolean;
  readOnly?: boolean;
};

export type Attendee = { name: string; response: "accepted" | "tentative" | "declined" | "none" };

export type PlannerEvent = {
  id: string;
  title: string;
  /** Day index in the visible range (0 = first column or cell). */
  day: number;
  /** Minutes from midnight; absent for an all-day event. */
  start?: number;
  end?: number;
  /** All-day events may span days. */
  days?: number;
  calendar: string;
  place?: string;
  notes?: string;
  repeats?: string;
  organizer?: string;
  attendees?: Attendee[];
  /** the user's own answer when he is invited. */
  response?: Attendee["response"];
  /** Someone else is on it (the live app knows this, never who: no names are kept). */
  others?: boolean;
  /** Why JAI doesn't change it, when the live app says so: other people, not the organizer, a read-only calendar. */
  locked?: "others" | "organizer" | "calendar" | "special";
  /** A weekday shown before its time, for a card that lists several days. */
  dayLabel?: string;
  look?: "selected";
};

export type PlannerTodo = {
  todoAccount?: string;
  overdueKey?: string;
  /** The day it is due as YYYY-MM-DD, for the chat's ref. */
  dueDay?: string;
  id: string;
  title: string;
  due?: string;
  /** Overdue, in the range on screen, or without a date. */
  group: "overdue" | "range" | "none";
  done?: boolean;
  list: string;
  tone: Tone;
  /** On a shared or assigned list: JAI doesn't change it. */
  shared?: boolean;
  /** From Apple Reminders, which JAI only reads. */
  readOnly?: "reminders";
  account?: string;
  /** More than one: the overdue copies of a repeating todo this row stands for, deleted and ticked as one. */
  copies?: number;
  /** The task says it repeats; without it, copies are only alike. */
  repeats?: boolean;
  /** For such a row, the latest copy's day: what a day card ranks it by, as its own day is the earliest. */
  latestDay?: string;
  /** Later copies still to come that aren't listed: the row says how many. */
  later?: number;
};

export function PlannerEntry({
  active,
  look,
  onClick,
}: {
  active?: boolean;
  look?: "hover" | "focus";
  onClick?: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="pl-plain sc-entry"
      data-active={active || undefined}
      data-look={look}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      <CalendarDays size={16} aria-hidden="true" />
      <span>Planner</span>
    </Button>
  );
}

const toneOf = (cals: PlannerCalendar[], id: string): Tone =>
  cals.find((c) => c.id === id)?.tone ?? "accent";

/** An event of a grid was picked: its id, and the element, for a popover beside it. */
export type OpenEvent = (id: string, element: HTMLElement) => void;

function AllDay({
  events,
  cals,
  columns,
  onOpen,
}: {
  events: PlannerEvent[];
  cals: PlannerCalendar[];
  columns: number;
  onOpen?: OpenEvent;
}) {
  return (
    <div
      className="pl-allday"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
    >
      {events.map((e) => (
        <Button
          key={e.id}
          type="button"
          variant="ghost"
          className="pl-plain pl-chip"
          data-tone={toneOf(cals, e.calendar)}
          data-look={e.look}
          style={{ gridColumn: `${e.day + 1} / span ${e.days ?? 1}` }}
          onClick={onOpen ? (click) => onOpen(e.id, click.currentTarget) : undefined}
        >
          {e.title}
        </Button>
      ))}
    </div>
  );
}

/** Day and Week: a time grid from `from` to `to` (hours), columns for days, the now line on today. */
export function TimeGrid({
  days,
  events,
  calendars,
  today,
  now,
  from = 8,
  to = 20,
  draft,
  opened,
  onOpen,
  newDays,
}: {
  onOpen?: OpenEvent;
  /** The columns' days (YYYY-MM-DD), where a new event can be asked for (NewEventArea in PlannerPanes.tsx). */
  newDays?: string[];
  /** Column headings: weekday and date. */
  days: { weekday: string; date: number }[];
  events: PlannerEvent[];
  calendars: PlannerCalendar[];
  /** Index of today's column, if it is on screen. */
  today?: number;
  /** Minutes from midnight. */
  now?: number;
  from?: number;
  to?: number;
  /** A new event being placed. */
  draft?: { day: number; start: number; end: number };
  /** An opened event's popover, drawn beside it, on the side with room. */
  opened?: { id: string; side: "left" | "right"; node: ReactNode };
}) {
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id));
  const visible = events.filter((e) => shown.has(e.calendar));
  const timed = visible.filter((e) => e.start !== undefined);
  const allDay = visible.filter((e) => e.start === undefined);
  const hours = Array.from({ length: to - from }, (_, i) => from + i);
  const top = (m: number) => `${((m - from * 60) / ((to - from) * 60)) * 100}%`;
  const height = (a: number, b: number) => `${((b - a) / ((to - from) * 60)) * 100}%`;
  const cols = days.length;
  return (
    <div className="pl-time" data-cols={cols}>
      <div
        className="pl-days"
        style={{ gridTemplateColumns: `48px repeat(${cols}, minmax(0, 1fr))` }}
      >
        <span />
        {days.map((d, i) => (
          <div
            key={i}
            className="pl-dayhead"
            data-today={i === today || undefined}
            data-new-day={newDays?.[i]}
          >
            <span className="pl-weekday">{d.weekday}</span>
            <span className="pl-date">{d.date}</span>
          </div>
        ))}
      </div>
      {allDay.length > 0 && (
        <div className="pl-allday-row">
          <span className="pl-hour-label">all-day</span>
          <AllDay events={allDay} cals={calendars} columns={cols} onOpen={onOpen} />
        </div>
      )}
      <div
        className="pl-hours"
        style={{ gridTemplateColumns: `48px repeat(${cols}, minmax(0, 1fr))` }}
      >
        <div className="pl-hour-labels">
          {hours.map((h) => (
            <span key={h} className="pl-hour-label">
              {hhmm(h * 60)}
            </span>
          ))}
        </div>
        {days.map((_, i) => {
          const column = timed.filter((e) => e.day === i);
          // Events that overlap share the column's width.
          const lanes = laneOut(column);
          return (
            <div
              key={i}
              className="pl-col"
              data-today={i === today || undefined}
              data-new-day={newDays?.[i]}
              data-new-from={newDays ? from : undefined}
              data-new-to={newDays ? to : undefined}
            >
              {hours.map((h) => (
                <span key={h} className="pl-slot" />
              ))}
              {column.map((e) => {
                const { lane, lanes: of } = lanes.get(e.id)!;
                return (
                  <Button
                    key={e.id}
                    type="button"
                    variant="ghost"
                    className="pl-plain pl-event"
                    data-tone={toneOf(calendars, e.calendar)}
                    data-look={e.look}
                    data-short={e.end! - e.start! < 45 || undefined}
                    data-answer={
                      e.response === "none"
                        ? "pending"
                        : e.response === "declined"
                          ? "declined"
                          : undefined
                    }
                    style={{
                      top: top(e.start!),
                      height: height(e.start!, e.end!),
                      ...(of > 1
                        ? {
                            left: `calc(${(lane / of) * 100}% + 2px)`,
                            right: `calc(${((of - lane - 1) / of) * 100}% + 3px)`,
                          }
                        : {}),
                    }}
                    onClick={onOpen ? (click) => onOpen(e.id, click.currentTarget) : undefined}
                  >
                    <span className="pl-event-title">{e.title}</span>
                    <span className="pl-event-time">
                      {hhmm(e.start!)}–{hhmm(e.end!)}
                      {e.place ? ` · ${e.place}` : ""}
                    </span>
                  </Button>
                );
              })}
              {opened &&
                timed
                  .filter((e) => e.day === i && e.id === opened.id)
                  .map((e) => (
                    <div
                      key="pop"
                      className="pl-anchor"
                      data-side={opened.side}
                      style={{ top: top(e.start!) }}
                    >
                      {opened.node}
                    </div>
                  ))}
              {draft?.day === i && (
                <div
                  className="pl-event pl-draft"
                  style={{ top: top(draft.start), height: height(draft.start, draft.end) }}
                >
                  <span className="pl-event-title">New Event</span>
                  <span className="pl-event-time">
                    {hhmm(draft.start)}–{hhmm(draft.end)}
                  </span>
                </div>
              )}
              {i === today && now !== undefined && (
                <span className="pl-now" style={{ top: top(now) }} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Month: six weeks of seven days; each day shows what fits, then "+n more". */
export function MonthGrid({
  weekdays,
  cells,
  events,
  calendars,
  today,
  max = 3,
  onOpen,
  onMore,
  newDays,
}: {
  onOpen?: OpenEvent;
  /** The cells' days (YYYY-MM-DD), where a new event can be asked for. */
  newDays?: string[];
  /** "n more" was picked, on that cell. */
  onMore?: (cell: number) => void;
  weekdays: string[];
  /** 42 cells: the date and whether it belongs to the month. */
  cells: { date: number; out?: boolean }[];
  events: PlannerEvent[];
  calendars: PlannerCalendar[];
  today?: number;
  max?: number;
}) {
  const shown = new Set(calendars.filter((c) => c.shown).map((c) => c.id));
  return (
    <div className="pl-month">
      <div className="pl-month-head">
        {weekdays.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>
      <div className="pl-month-cells">
        {cells.map((c, i) => {
          const list = events
            .filter((e) => shown.has(e.calendar) && e.day === i)
            .sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
          return (
            <div
              key={i}
              className="pl-cell"
              data-out={c.out || undefined}
              data-today={i === today || undefined}
              data-new-day={newDays?.[i]}
            >
              <span className="pl-cell-date">{c.date}</span>
              {list.slice(0, max).map((e) => (
                <Button
                  key={e.id}
                  type="button"
                  variant="ghost"
                  className="pl-plain pl-line"
                  data-tone={toneOf(calendars, e.calendar)}
                  data-allday={e.start === undefined || undefined}
                  data-look={e.look}
                  onClick={onOpen ? (click) => onOpen(e.id, click.currentTarget) : undefined}
                >
                  {e.start !== undefined && <span className="pl-line-time">{hhmm(e.start)}</span>}
                  <span className="pl-line-title">{e.title}</span>
                </Button>
              ))}
              {list.length > max && (
                <Button
                  type="button"
                  variant="ghost"
                  className="pl-plain pl-more"
                  onClick={onMore ? () => onMore(i) : undefined}
                >
                  {list.length - max} more
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const SHARED_TODO = "On a shared or assigned list, so JAI doesn’t change it.";
export const REMINDERS_TODO = "JAI only reads Apple Reminders. Change it in the Reminders app.";

/** What "+1 later" means on a row (the Todos pane's Upcoming). */
const laterNote = (n: number) =>
  `${n} later ${n === 1 ? "todo" : "todos"} with the same name, list and notes ${n === 1 ? "isn’t" : "aren’t"} shown. The next one appears once this one is done or deleted.`;

export function TodoRow({
  todo,
  look,
  pending,
  saving,
  onToggle,
  onAsk,
  onDelete,
}: {
  /** Ask to delete it. A shared or assigned one can't be. */
  onDelete?: (todo: PlannerTodo) => void;
  /** Tick it, or open it again. A shared or assigned one can't be. */
  onToggle?: (todo: PlannerTodo) => void;
  /** Put it in the chat's box; the row can then be dragged there too. */
  onAsk?: (todo: PlannerTodo) => void;
  todo: PlannerTodo;
  look?: "hover" | "focus";
  /** Why it can't be ticked yet (the live app has no way to change a todo so far): the check is shown, disabled, with this as its title. */
  pending?: string;
  /** The save or the card refresh makes this checkbox temporarily unavailable. */
  saving?: string;
}) {
  /** Why JAI doesn't change this one, if it doesn't. */
  const locked = todo.readOnly ? REMINDERS_TODO : todo.shared ? SHARED_TODO : undefined;
  const check = useRef<HTMLElement>(null);
  const busy = useRef(false);
  useLayoutEffect(() => {
    busy.current = Boolean(saving);
  }, [saving]);
  useLayoutEffect(() => {
    const control = check.current;
    return () => {
      if (!control || !busy.current || control.ownerDocument.activeElement !== control) return;
      const title = control.closest(".pl-card")?.querySelector<HTMLElement>("[data-todo-focus]");
      queueMicrotask(() => {
        if (
          !control.isConnected &&
          title?.isConnected &&
          control.ownerDocument.activeElement === control.ownerDocument.body
        ) {
          title.focus();
        }
      });
    };
  }, []);
  return (
    <li
      className="pl-todo"
      data-look={look}
      data-done={todo.done || undefined}
      {...(onAsk ? dragRef(() => todoRef(todo)) : {})}
    >
      <Checkbox
        className="pl-check"
        ref={check}
        data-tone={todo.tone}
        checked={!!todo.done}
        aria-label={`Done: ${todo.title}`}
        disabled={Boolean(pending || (onToggle && locked))}
        {...(saving ? { "aria-disabled": true } : {})}
        title={saving ?? pending ?? locked}
        onCheckedChange={onToggle && !saving ? () => onToggle(todo) : undefined}
      />
      <div className="pl-todo-main">
        <span className="pl-todo-title">{todo.title}</span>
        <span
          className="pl-todo-meta"
          data-overdue={
            !saving && (todo.group === "overdue" || Boolean(todo.copies)) ? true : undefined
          }
        >
          <span role="status" aria-atomic="true">
            {saving && (
              <>
                <span className="sr-only">{todo.title}: </span>
                {saving}
              </>
            )}
          </span>
          {saving && " · "}
          {[
            saving ? undefined : todo.due,
            todo.list,
            todo.shared && "shared",
            todo.readOnly && "read only",
          ]
            .filter(Boolean)
            .join(" · ")}
          {todo.later ? <span title={laterNote(todo.later)}> · +{todo.later} later</span> : null}
        </span>
      </div>
      {onAsk && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="pl-todo-ask"
          aria-label={`Add ${todo.title} to Chat`}
          onClick={() => onAsk(todo)}
        >
          <MessageSquarePlus aria-hidden="true" />
        </Button>
      )}
      {onDelete && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="pl-todo-ask pl-todo-delete"
          aria-label={`Delete ${todo.title}`}
          // Not `disabled`: it stays reachable by keyboard, and its title can still say why.
          aria-disabled={locked ? true : undefined}
          aria-description={locked}
          title={locked}
          onClick={() => !locked && onDelete(todo)}
        >
          <Trash2 aria-hidden="true" />
        </Button>
      )}
    </li>
  );
}

/** A main calendar is named by its address at Google, which its account already says. */
export const calendarName = (name: string, account: string) =>
  name.toLowerCase() === account.toLowerCase() ? "Main calendar" : name;

/** A calendar and its account: the main one is the account alone. */
function CalendarAccount({ calendar }: { calendar: PlannerCalendar }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {calendar.name.toLowerCase() === calendar.account.toLowerCase() ? "" : `${calendar.name} · `}
      {calendar.accountTone && <AccountDot tone={calendar.accountTone} />}
      {calendar.account}
    </span>
  );
}

/** Something a menu offers: an account's calendar or list, or a mailbox. A string is a name alone. */
export type PickOption = {
  /** What the button says. */
  label: string;
  /** The account's dot, before the name. */
  tone?: Tone;
  /** A calendar's own colour, before the name. */
  swatch?: Tone;
  /** The account it stands under in the menu: its address and colour. */
  group?: { name: string; tone?: Tone };
  /** What its row says, where the heading above already says the rest. */
  row?: string;
  /** The default took it. */
  isDefault?: boolean;
};

const optionOf = (option: string | PickOption): PickOption =>
  typeof option === "string" ? { label: option } : option;

function Mark({ option }: { option: PickOption }) {
  if (option.swatch) return <span className="pl-swatch" data-tone={option.swatch} />;
  return option.tone ? <AccountDot tone={option.tone} /> : null;
}

/** One of a few named things, picked from a menu drawn by the app: a native select would open the system's. */
export function PickMenu({
  label,
  options,
  index,
  onPick,
  size = "default",
  empty = "Choose one",
  className = "pl-control",
  children,
}: {
  label: string;
  options: readonly (string | PickOption)[];
  /** -1 when nothing is picked. */
  index: number;
  onPick?: (index: number) => void;
  size?: "default" | "xs" | "sm";
  /** What the button says when nothing is picked. */
  empty?: string;
  className?: string;
  /** Before the name on the button. */
  children?: ReactNode;
}) {
  const picked = options[index] === undefined ? undefined : optionOf(options[index]);
  // Under each account's name, in the order they are given.
  const groups: { group?: PickOption["group"]; rows: { option: PickOption; i: number }[] }[] = [];
  options.map(optionOf).forEach((option, i) => {
    const last = groups.at(-1);
    if (last && last.group?.name === option.group?.name) last.rows.push({ option, i });
    else groups.push({ group: option.group, rows: [{ option, i }] });
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={size === "xs" ? "ghost" : "secondary"}
            size={size}
            className={className}
            aria-label={`${label}: ${picked?.label ?? empty}`}
          />
        }
      >
        {children}
        {picked && <Mark option={picked} />}
        <span className="pl-control-text">{picked?.label ?? empty}</span>
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto min-w-(--anchor-width)">
        <DropdownMenuRadioGroup value={index} onValueChange={(value) => onPick?.(Number(value))}>
          {groups.map(({ group, rows }, n) => {
            const items = rows.map(({ option, i }) => (
              <DropdownMenuRadioItem key={i} value={i} closeOnClick>
                <Mark option={option} />
                <span className="truncate">{option.row ?? option.label}</span>
                {option.isDefault && <span className="ml-auto text-muted-foreground">default</span>}
              </DropdownMenuRadioItem>
            ));
            if (!group) return items;
            return (
              <DropdownMenuGroup key={group.name}>
                {n > 0 && <DropdownMenuSeparator />}
                <DropdownMenuLabel className="flex items-center gap-1.5">
                  {group.tone && <AccountDot tone={group.tone} />}
                  {group.name}
                </DropdownMenuLabel>
                {items}
              </DropdownMenuGroup>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A day picked from a calendar in a popover. A value that isn't "YYYY-MM-DD" (the design boards') is shown as it is. */
function DateField({ value, onChange }: { value: string; onChange?: (day: string) => void }) {
  const [open, setOpen] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const date = pickedDate(value);
  const shown = date
    ? date.toLocaleDateString("en-US", {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : value || "Pick a date";
  return (
    <Popover open={open} onOpenChange={(next) => setOpen(next && Boolean(onChange))}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="secondary"
            className="pl-control"
            aria-label={`Date: ${shown}`}
          />
        }
      >
        <span className="pl-control-text">{shown}</span>
        <CalendarDays aria-hidden="true" />
      </PopoverTrigger>
      {/* Focus goes to the picked day, not to the popover's first button, so the arrows move from it. */}
      <PopoverContent
        aria-label="Choose a date"
        ref={popup}
        className="w-auto p-0"
        align="start"
        initialFocus={() =>
          popup.current?.querySelector<HTMLElement>('[data-selected-single="true"]') ?? true
        }
      >
        <Calendar
          mode="single"
          weekStartsOn={1}
          selected={date}
          defaultMonth={date}
          onSelect={(day) => {
            // Picking the picked day again unpicks it in the calendar; here it only closes.
            if (day) onChange?.(pickedDay(day));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** A time as typed, in 24 hours or with am or pm: made HH:MM on leaving the field. Never cut short: what can't be read says so. */
function TimeField({ value, onChange }: { value: string; onChange?: (time: string) => void }) {
  return (
    <Input
      value={value}
      readOnly={!onChange}
      placeholder="HH:MM"
      autoComplete="off"
      aria-invalid={(value !== "" && !clockOf(value)) || undefined}
      onChange={onChange ? (e) => onChange(e.target.value) : undefined}
      onBlur={() => {
        const time = clockOf(value);
        if (time && time !== value) onChange?.(time);
      }}
    />
  );
}

/** The row a new todo is typed into: Return adds it. */
export function TodoAdd({
  onAdd,
  lists,
  list,
  onList,
  off,
  draft,
}: {
  /** Design preview only: what is typed, and why it wasn't added. */
  draft?: { title: string; error?: string };
  /** Why nothing can be added now: the row is shown disabled with this as its title. */
  off?: string;
  /** Resolves to why it wasn't added, or null. The text stays when it wasn't. */
  onAdd: (title: string) => Promise<string | null>;
  /** The lists it can go to, as "List · account"; `list` is the one picked, or -1. */
  lists?: readonly (string | PickOption)[];
  list?: number;
  onList?: (index: number) => void;
}) {
  const [title, setTitle] = useState(draft?.title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(draft?.error ?? "");
  const add = async () => {
    if (!title.trim() || busy || off) return;
    setBusy(true);
    setError("");
    const why = await onAdd(title.trim());
    setBusy(false);
    if (why) setError(why);
    else setTitle("");
  };
  return (
    <>
      <form
        className="pl-todo-add"
        title={off}
        data-pending={off ? true : undefined}
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <span className="pl-check" />
        <Input
          className="pl-todo-add-input"
          aria-label="New todo"
          placeholder="New todo"
          value={title}
          maxLength={200}
          disabled={busy || Boolean(off)}
          onChange={(e) => setTitle(e.target.value)}
        />
        {lists && (lists.length > 1 || (lists.length === 1 && (list ?? 0) < 0)) ? (
          <span className="pl-todo-add-list">
            <PickMenu
              label="List"
              size="xs"
              options={lists}
              index={list ?? 0}
              empty="Choose a list"
              onPick={onList}
            />
          </span>
        ) : lists?.length ? (
          <span className="pl-todo-add-list inline-flex items-center gap-1">
            <Mark option={optionOf(lists[0])} />
            {optionOf(lists[0]).label}
          </span>
        ) : null}
      </form>
      {error && (
        <p role="alert" className="pl-error">
          {error}
        </p>
      )}
    </>
  );
}

/** What a row carries when it is dragged onto the chat's box, where it becomes a chip. */
export type PlannerDrag = {
  kind: "event" | "todo";
  key: string;
  day: string;
  title: string;
  meta: string;
};
export const PLANNER_DRAG = "application/x-jai-planner-ref";
const dragRef = (item: () => PlannerDrag) => ({
  draggable: true,
  onDragStart: (e: DragEvent) => {
    e.dataTransfer.setData(PLANNER_DRAG, JSON.stringify(item()));
    e.dataTransfer.effectAllowed = "copy";
  },
});
const todoRef = (todo: PlannerTodo): PlannerDrag => ({
  kind: "todo",
  key: todo.id,
  day: todo.dueDay ?? "",
  title: todo.title,
  meta: [todo.due, todo.list].filter(Boolean).join(" · "),
});

const SPECIAL = "This is an out-of-office, focus or other special event, so JAI doesn’t change it.";

const ANSWER_OF = { accepted: "accept", tentative: "tentative", declined: "decline" } as const;

const ANSWERS: [Attendee["response"], string][] = [
  ["accepted", "Accept"],
  ["tentative", "Maybe"],
  ["declined", "Decline"],
];

/** An event opened from the grid: what, when, where, who; answering when invited; Edit and Delete when it can change. */
export function EventPopover({
  event,
  calendar,
  when,
  pending,
  onOpenProvider,
  onAsk,
  onEdit,
  onDelete,
  onAnswer,
  bare,
}: {
  /** It is inside a popover that is already the named dialog. */
  bare?: boolean;
  onAsk?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onAnswer?: (answer: "accept" | "tentative" | "decline") => void;
  event: PlannerEvent;
  calendar: PlannerCalendar;
  when: string;
  /** Why nothing here can change anything yet: the buttons are shown disabled with this as their title. */
  pending?: string;
  /** "Open in Outlook" or "Open in Google Calendar" was picked. */
  onOpenProvider?: () => void;
}) {
  // The live app knows only that others are on it, not who (no names are kept).
  const invited =
    event.response !== undefined && (event.organizer !== undefined || Boolean(event.others));
  // Nothing in JAI tells other people anything (docs/planner-plan.md, the no-send rule): an event with other people on it is read-only.
  const withOthers = invited || Boolean(event.attendees?.length) || Boolean(event.others);
  const locked = Boolean(event.locked) || withOthers || Boolean(calendar.readOnly);
  const disabled = pending ? true : undefined;
  const provider = calendar.provider === "microsoft" ? "Outlook" : "Google Calendar";
  return (
    <div
      className="pl-pop"
      role={bare ? undefined : "dialog"}
      aria-label={bare ? undefined : event.title}
    >
      <div className="pl-pop-head">
        <span className="pl-swatch" data-tone={calendar.tone} />
        <h3>{event.title}</h3>
        <div className="pl-pop-actions">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Add to Chat"
            disabled={disabled}
            title={pending}
            onClick={onAsk}
          >
            <MessageSquarePlus aria-hidden="true" />
          </Button>
          {!locked && (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Edit event"
                disabled={disabled}
                title={pending}
                onClick={onEdit}
              >
                <Pencil aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Delete event"
                disabled={disabled}
                title={pending}
                onClick={onDelete}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </div>
      <dl className="pl-pop-facts">
        <div>
          <dt>
            <Clock size={14} aria-label="When" />
          </dt>
          <dd>
            {when}
            {event.repeats && (
              <span className="pl-repeats">
                <Repeat size={12} aria-hidden="true" /> {event.repeats}
              </span>
            )}
          </dd>
        </div>
        {event.place && (
          <div>
            <dt>
              <MapPin size={14} aria-label="Where" />
            </dt>
            <dd>{event.place}</dd>
          </div>
        )}
        {event.attendees && (
          <div>
            <dt>
              <Users size={14} aria-label="Who" />
            </dt>
            <dd>
              {event.organizer && <span className="pl-who">{event.organizer} (organizer)</span>}
              {event.attendees.map((a) => (
                <span key={a.name} className="pl-who" data-response={a.response}>
                  {a.name}
                </span>
              ))}
            </dd>
          </div>
        )}
        <div>
          <dt>
            <CalendarDays size={14} aria-label="Calendar" />
          </dt>
          <dd>
            <CalendarAccount calendar={calendar} />
            {calendar.readOnly && <span className="pl-ro"> · read-only</span>}
          </dd>
        </div>
      </dl>
      {event.notes && <p className="pl-pop-notes">{event.notes}</p>}
      {invited && (
        <ToggleGroup
          className="pl-answer"
          aria-label="Your answer"
          disabled={disabled}
          value={[event.response ?? ""]}
          onValueChange={([next]) => next && onAnswer?.(ANSWER_OF[next as keyof typeof ANSWER_OF])}
        >
          {ANSWERS.map(([r, label]) => (
            <ToggleGroupItem key={r} value={r} className="pl-plain pl-seg-item" title={pending}>
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {invited && (
        <p className="pl-pop-note">{event.organizer ?? "The organizer"} isn’t told your answer.</p>
      )}
      {event.locked === "organizer" && !withOthers && (
        <p className="pl-pop-note">You don’t organize this event, so JAI doesn’t change it.</p>
      )}
      {event.locked === "special" && <p className="pl-pop-note">{SPECIAL}</p>}
      {withOthers && !invited && (
        <p className="pl-pop-note">
          Has other people on it, so JAI doesn’t change it.{" "}
          {/* A link to the provider's page, not a control: Button would tell a screen reader it is a button. */}
          <a
            href="#provider"
            onClick={
              onOpenProvider
                ? (click) => {
                    click.preventDefault();
                    onOpenProvider();
                  }
                : undefined
            }
          >
            Open in {provider} <ExternalLink size={11} aria-hidden="true" />
          </a>
        </p>
      )}
    </div>
  );
}

export type EventDraft = {
  title: string;
  allDay?: boolean;
  date: string;
  start: string;
  end: string;
  calendar: PlannerCalendar;
  place?: string;
  notes?: string;
  /** The notes can't be edited here: where they are edited. */
  notesLocked?: string;
  /** Editing one of a series. */
  series?: "this" | "all";
  error?: string;
};

/** Create or edit an event: a sheet with the fields, and for a repeating event, which ones change. */
export function EventEditor({
  draft,
  editing,
  onChange,
  onSubmit,
  onCancel,
  calendars,
  calendarIndex,
  onCalendar,
  busy,
  note,
}: {
  draft: EventDraft;
  editing?: boolean;
  /** Without it the fields are only shown (the design boards). */
  onChange?: (patch: Partial<EventDraft>) => void;
  onSubmit?: () => void;
  onCancel?: () => void;
  /** For a new event: the calendars it can go to, as "Calendar · account"; `calendarIndex` -1 when none is picked. */
  calendars?: readonly (string | PickOption)[];
  calendarIndex?: number;
  onCalendar?: (index: number) => void;
  busy?: boolean;
  note?: string;
}) {
  const field = (key: "title" | "place" | "notes") => ({
    value: draft[key] ?? "",
    readOnly: !onChange,
    onChange: onChange
      ? (e: { target: { value: string } }) => onChange({ [key]: e.target.value })
      : undefined,
  });
  return (
    <form
      className="pl-editor flex min-h-0 flex-col gap-6"
      aria-label={editing ? "Edit event" : "New event"}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.();
      }}
    >
      <DialogHeader>
        <DialogTitle>{editing ? "Edit Event" : "New Event"}</DialogTitle>
      </DialogHeader>
      <div className="pl-editor-body">
        <label className="pl-field">
          <span>Title</span>
          <Input {...field("title")} placeholder="New Event" maxLength={200} />
        </label>
        <div className="pl-field-row">
          {/* Not a label: pressing its text would press the button. */}
          <div className="pl-field">
            <span>Date</span>
            <DateField value={draft.date} onChange={onChange && ((date) => onChange({ date }))} />
          </div>
          {!draft.allDay && (
            <>
              <label className="pl-field pl-narrow">
                <span>Starts</span>
                <TimeField
                  value={draft.start}
                  onChange={onChange && ((start) => onChange({ start }))}
                />
              </label>
              <label className="pl-field pl-narrow">
                <span>Ends</span>
                <TimeField value={draft.end} onChange={onChange && ((end) => onChange({ end }))} />
              </label>
            </>
          )}
        </div>
        <label className="pl-toggle">
          <Switch
            size="sm"
            readOnly={!onChange}
            checked={!!draft.allDay}
            onCheckedChange={(allDay) => onChange?.({ allDay })}
          />
          All day
        </label>
        <div className="pl-field">
          <span>Calendar</span>
          {calendars ? (
            <PickMenu
              label="Calendar"
              options={calendars}
              index={calendarIndex ?? 0}
              empty="Choose a calendar"
              onPick={onCalendar}
            />
          ) : (
            // An event that exists stays in its calendar.
            <Button
              type="button"
              variant="secondary"
              className="pl-control"
              disabled={onChange ? true : undefined}
            >
              <span className="pl-swatch" data-tone={draft.calendar.tone} />
              <span className="pl-control-text">
                {calendarName(draft.calendar.name, draft.calendar.account)} ·{" "}
                {draft.calendar.account}
              </span>
            </Button>
          )}
        </div>
        <label className="pl-field">
          <span>Place</span>
          <Input {...field("place")} placeholder="Add a place" maxLength={500} />
        </label>
        {/* No People field: JAI never invites anyone (the no-send rule). */}
        <label className="pl-field">
          <span>Notes</span>
          <Textarea
            {...field("notes")}
            {...(draft.notesLocked ? { readOnly: true } : {})}
            placeholder="Add notes"
            rows={3}
            maxLength={8000}
          />
        </label>
        {draft.notesLocked && (
          <p className="pl-pop-note">Edit these notes in {draft.notesLocked}.</p>
        )}
        {note && <p className="pl-pop-note">{note}</p>}
        {draft.series && (
          <div className="pl-field">
            <span>Change</span>
            <ToggleGroup className="pl-seg" aria-label="Which events change" value={[draft.series]}>
              <ToggleGroupItem value="this" className="pl-plain pl-seg-item">
                This event
              </ToggleGroupItem>
              <ToggleGroupItem value="all" className="pl-plain pl-seg-item">
                All events
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        )}
        {draft.error && (
          <p role="alert" className="pl-error">
            {draft.error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy ? true : undefined}>
          {editing ? "Save" : "Add"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Show or hide each calendar, grouped by account. */
/** An account's colour, always beside the address it stands for, never alone. */
export function AccountDot({ tone, className = "" }: { tone: Tone; className?: string }) {
  return (
    <span
      className={`pl-account-dot inline-block shrink-0 ${className}`}
      data-tone={tone}
      aria-hidden="true"
    />
  );
}

/** A colour for a calendar or an account: six swatches, the current one checked. Kept in JAI; Outlook and Google keep their own. */
export function ColorMenu({
  label,
  tone,
  onPick,
}: {
  label: string;
  tone: Tone;
  onPick?: (tone: Tone) => void;
}) {
  return (
    <ToggleGroup
      className="pl-colors"
      aria-label={label}
      value={[tone]}
      onValueChange={([next]) => next && onPick?.(next as Tone)}
    >
      {TONES.map((t) => (
        <ToggleGroupItem
          key={t}
          value={t}
          aria-label={TONE_NAMES[t]}
          className="pl-plain pl-color"
          data-tone={t}
        >
          {t === tone && <Check size={11} className="size-[11px]" aria-hidden="true" />}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/**
 * Show or hide each calendar, grouped by account, and set their colours. An account's colour is its dot here and the colour its new
 * calendars start with; a calendar's colour is its events'. `coloring` draws one colour menu open: a calendar's id, or "account:" and
 * the address.
 */
export function CalendarsMenu({
  calendars,
  accountTones = {},
  coloring,
  onToggle,
  onColoring,
  onColor,
  onAccounts,
}: {
  calendars: PlannerCalendar[];
  accountTones?: Record<string, Tone>;
  coloring?: string;
  /** A calendar was shown or hidden; with `account`, every calendar of its account with it (Option-click). */
  onToggle?: (id: string, account: boolean) => void;
  /** A swatch opened or closed its colour menu. */
  onColoring?: (key: string | undefined) => void;
  /** A colour was picked: for a calendar's id, or "account:" and the address. */
  onColor?: (key: string, tone: Tone) => void;
  onAccounts?: () => void;
}) {
  const swatch = (key: string) =>
    onColoring ? () => onColoring(coloring === key ? undefined : key) : undefined;
  const accounts = [...new Set(calendars.map((c) => c.account))];
  return (
    <div className="pl-cals">
      {accounts.map((a) => {
        const accountTone = accountTones[a] ?? "accent";
        return (
          <section key={a}>
            <h4>
              <Button
                type="button"
                variant="ghost"
                className="pl-plain pl-swatch-button"
                aria-label={`Colour for ${a}`}
                aria-expanded={coloring === `account:${a}`}
                onClick={swatch(`account:${a}`)}
              >
                <span className="pl-account-dot" data-tone={accountTone} />
              </Button>
              {a}
            </h4>
            {coloring === `account:${a}` && (
              <ColorMenu
                label={`Colour for ${a}`}
                tone={accountTone}
                onPick={onColor ? (tone) => onColor(`account:${a}`, tone) : undefined}
              />
            )}
            {calendars
              .filter((c) => c.account === a)
              .map((c) => (
                <div key={c.id}>
                  <div className="pl-cal-row">
                    <label className="pl-cal">
                      <Checkbox
                        className="pl-check pl-cal-check"
                        data-tone={c.tone}
                        data-on={c.shown || undefined}
                        checked={c.shown}
                        onCheckedChange={
                          onToggle
                            ? (_, details) => onToggle(c.id, (details.event as MouseEvent).altKey)
                            : undefined
                        }
                        // Return toggles a row too: the checkbox alone takes only Space.
                        onKeyDown={
                          onToggle
                            ? (key) => {
                                if (key.key !== "Enter") return;
                                key.preventDefault();
                                onToggle(c.id, key.altKey);
                              }
                            : undefined
                        }
                      />
                      {c.name}
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      className="pl-plain pl-swatch-button"
                      aria-label={`Colour for ${c.name}`}
                      aria-expanded={coloring === c.id}
                      onClick={swatch(c.id)}
                    >
                      <span className="pl-swatch" data-tone={c.tone} />
                    </Button>
                  </div>
                  {coloring === c.id && (
                    <ColorMenu
                      label={`Colour for ${c.name}`}
                      tone={c.tone}
                      onPick={onColor ? (tone) => onColor(c.id, tone) : undefined}
                    />
                  )}
                </div>
              ))}
          </section>
        );
      })}
      <Button type="button" variant="ghost" className="pl-plain pl-cals-foot" onClick={onAccounts}>
        Accounts…
      </Button>
    </div>
  );
}

export const PlannerNotice = ScheduleNotice;

/* The Planner's chat (docs/design/planner.md, "Chat"): one chat, kept with the Planner, which is its page. */

/** An event or a todo put into the chat as context. */
export type PlannerRef = {
  id: string;
  kind: "event" | "todo";
  title: string;
  /** When, and the calendar or list. */
  meta: string;
  tone: Tone;
  /** It has other people on it: the chat can read it, not change it. */
  locked?: boolean;
};

const RefKindIcon = ({ kind, size }: { kind: PlannerRef["kind"] | "email"; size: number }) =>
  kind === "email" ? (
    <Mail size={size} aria-hidden="true" />
  ) : kind === "event" ? (
    <CalendarDays size={size} aria-hidden="true" />
  ) : (
    <CircleCheck size={size} aria-hidden="true" />
  );

/** The refs above the composer's text: the attachment chips, with Remove. */
export function PlannerRefChips({ refs }: { refs: PlannerRef[] }) {
  return (
    <div className="mm-draft-strip" role="list" aria-label="Context">
      {refs.map((ref) => (
        <div
          key={ref.id}
          role="listitem"
          className="mm-draft-chip ref-chip pl-ref"
          data-tone={ref.tone}
        >
          <Button type="button" variant="ghost" className="pl-plain ref-chip-open">
            <span className="mm-draft-chip-icon">
              <RefKindIcon kind={ref.kind} size={15} />
            </span>
            <span className="mm-draft-chip-body">
              <span className="mm-draft-chip-name">{ref.title}</span>
              <span className="mm-draft-chip-meta">
                {ref.locked ? `${ref.meta} · read-only` : ref.meta}
              </span>
            </span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="mm-chip-remove"
            aria-label={`Remove ${ref.title}`}
          >
            <X size={13} aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  );
}

/** The same refs in a sent message: each opens its item on the page. */
export function PlannerSentRefs({ refs }: { refs: PlannerRef[] }) {
  return (
    <div className="mm-transcript-files">
      {refs.map((ref) => (
        <Button
          key={ref.id}
          type="button"
          variant="ghost"
          className="pl-plain mm-file-chip pl-ref"
          data-tone={ref.tone}
        >
          <span className="mm-file-chip-icon">
            <RefKindIcon kind={ref.kind} size={16} />
          </span>
          <span className="mm-file-chip-body">
            <span className="mm-file-chip-name">{ref.title}</span>
            <span className="mm-file-chip-meta">{ref.meta}</span>
          </span>
        </Button>
      ))}
    </div>
  );
}

/** What `@` lists in the Planner's chat: the events and todos in view first. */
export function PlannerRefPicker({
  groups,
  active,
}: {
  groups: { heading: string; rows: PlannerRef[] }[];
  active?: string;
}) {
  return (
    <div className="ref-picker pl-picker" role="listbox" aria-label="Events and todos">
      {groups.map((group) => (
        <div key={group.heading} role="group" aria-label={group.heading}>
          <div className="pl-picker-heading">{group.heading}</div>
          {group.rows.map((row) => (
            <div
              key={row.id}
              role="option"
              aria-selected={row.id === active}
              className="pl-picker-row"
              data-tone={row.tone}
            >
              <RefKindIcon kind={row.kind} size={15} />
              <span className="ref-row-label">{row.title}</span>
              <span className="ref-row-meta">{row.meta}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Before the first message: what the chat can do, and what it never does. */
export function PlannerChatEmpty() {
  return (
    <div className="sc-chat-empty">
      <MessageSquareText size={20} aria-hidden="true" />
      <p>Ask about your days, or have JAI change your events and todos.</p>
    </div>
  );
}

/** The Planner is its chat, laid out as any chat is: events and todos come up in it as cards. */
export function PlannerChatPage({
  work,
  composer,
  children,
}: {
  work?: ReactNode;
  composer?: ReactNode;
  /** The app's chat view, transcript and composer together, in place of work and composer. */
  children?: ReactNode;
}) {
  return (
    <div className="pl-chat-page">
      {children ?? (
        <section className="ws-session">
          {work}
          {composer}
        </section>
      )}
    </div>
  );
}

/** What every card can do: add to it, and open it in the Calendar pane (the week, the month, the day). */
/** What a card's buttons say when the thing they do isn't built yet: shown disabled, with this as the title. */
export type CardPending = { add?: string; open?: string };
function CardTools({
  children,
  pending,
  onOpen,
  onAdd,
}: {
  children?: ReactNode;
  pending?: CardPending;
  onOpen?: () => void;
  onAdd?: () => void;
}) {
  return (
    <span className="pl-card-tools">
      {children}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Add here"
        disabled={pending?.add ? true : undefined}
        title={pending?.add}
        onClick={onAdd}
      >
        <Plus aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Open in Calendar"
        disabled={pending?.open ? true : undefined}
        title={pending?.open}
        onClick={onOpen}
      >
        <Maximize2 aria-hidden="true" />
      </Button>
    </span>
  );
}

/** What a live card can say about itself: offline and how old it is, a failed read, an item gone, a week not saved. */
export function CardNote({
  tone,
  children,
  action,
  onAction,
}: {
  tone?: "error";
  children: ReactNode;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <p className="pl-card-note" data-tone-note={tone}>
      <span>{children}</span>
      {action && (
        <Button variant="outline" size="sm" onClick={onAction}>
          {action}
        </Button>
      )}
    </p>
  );
}

const withOthers = (e: PlannerEvent) =>
  Boolean(e.attendees?.length) || Boolean(e.response) || Boolean(e.others);

export function AgendaRow({
  event,
  tone,
  look,
  onOpen,
  drag,
}: {
  event: PlannerEvent;
  tone: Tone;
  look?: "hover" | "focus";
  drag?: (event: PlannerEvent) => PlannerDrag;
  onOpen?: (id: string, element: HTMLElement) => void;
}) {
  const time =
    event.start === undefined
      ? "All day"
      : event.dayLabel
        ? hhmm(event.start)
        : `${hhmm(event.start)}–${hhmm(event.end ?? event.start)}`;
  return (
    <li>
      <Button
        type="button"
        variant="ghost"
        className="pl-plain pl-agenda-row"
        data-tone={tone}
        data-look={look}
        // Only the panes draw it (styles/08b-planner-chat.css): an invitation still to answer, or one declined.
        data-answer={
          event.response === "none"
            ? "pending"
            : event.response === "declined"
              ? "declined"
              : undefined
        }
        onClick={onOpen ? (click) => onOpen(event.id, click.currentTarget) : undefined}
        {...(drag ? dragRef(() => drag(event)) : {})}
      >
        <span className="pl-agenda-time">
          {event.dayLabel ? `${event.dayLabel} ${time}` : time}
        </span>
        <span className="pl-agenda-bar" />
        <span className="pl-agenda-title">{event.title}</span>
        {withOthers(event) && (
          <Users size={12} className="size-3" aria-label="Has other people on it" />
        )}
      </Button>
    </li>
  );
}

/** A day as a card: its events by time, then its todos. Open an event, tick a todo, add. */
/** How many overdue todos a day's card lists. */
const OVERDUE_SHOWN = 3;
export function AgendaCard({
  heading,
  sub,
  events,
  calendars,
  todos,
  empty,
  hover,
  note,
  loading,
  pending,
  onOpenEvent,
  keepOrder,
  todoPending,
  todoStatus,
  onOpenFull,
  onAdd,
  onToggle,
  onAsk,
  onDelete,
  drag,
}: {
  onDelete?: (todo: PlannerTodo) => void;
  onAdd?: () => void;
  onToggle?: (todo: PlannerTodo) => void;
  onAsk?: (todo: PlannerTodo) => void;
  /** What an event's row carries when dragged onto the chat's box. */
  drag?: (event: PlannerEvent) => PlannerDrag;
  onOpenFull?: () => void;
  note?: ReactNode;
  /** The first read has not come back: rows drawn as placeholders. */
  loading?: boolean;
  /** What the card's buttons say while what they do isn't built. */
  pending?: CardPending;
  /** An event's row was picked. */
  onOpenEvent?: (id: string) => void;
  /** The events come in the order to show (a span of days), not to be sorted by time of day. */
  keepOrder?: boolean;
  /** Why a todo can't be ticked yet. */
  todoPending?: string;
  todoStatus?: (todo: PlannerTodo) => string | undefined;
  heading: string;
  sub?: string;
  events: PlannerEvent[];
  calendars: PlannerCalendar[];
  todos?: PlannerTodo[];
  empty?: string;
  /** The id of the row held in its hover state. */
  hover?: string;
}) {
  // A long backlog would bury the day: the latest few overdue stand, the rest are a count.
  const overdue = (todos ?? [])
    .filter((t) => t.group === "overdue" && !t.done)
    .sort((a, b) => (b.latestDay ?? b.dueDay ?? "").localeCompare(a.latestDay ?? a.dueDay ?? ""));
  const hidden = new Set(overdue.slice(OVERDUE_SHOWN).map((t) => t.id));
  const listed = todos?.filter((t) => !hidden.has(t.id));
  return (
    <div className="sc-card pl-card pl-agenda">
      <div className="sc-card-head">
        <CalendarDays size={14} aria-hidden="true" />
        <span className="sc-card-title" data-todo-focus tabIndex={-1}>
          {heading}
        </span>
        {sub && <span className="pl-card-sub">{sub}</span>}
        <CardTools pending={pending} onOpen={onOpenFull} onAdd={onAdd} />
      </div>
      {note}
      {loading ? (
        <ul className="pl-agenda-list" aria-busy="true" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <li key={i} className="pl-skeleton-row">
              <span />
              <span />
            </li>
          ))}
        </ul>
      ) : events.length ? (
        <ul className="pl-agenda-list">
          {(keepOrder ? events : [...events].sort((x, y) => (x.start ?? -1) - (y.start ?? -1))).map(
            (e) => (
              <AgendaRow
                key={e.id}
                event={e}
                tone={toneOf(calendars, e.calendar)}
                look={e.id === hover ? "hover" : undefined}
                onOpen={onOpenEvent}
                drag={drag}
              />
            ),
          )}
        </ul>
      ) : (
        <p className="pl-empty">{empty ?? "Nothing on."}</p>
      )}
      {listed?.length ? (
        <ul className="pl-agenda-todos">
          {listed.map((t) => (
            <TodoRow
              key={t.id}
              todo={t}
              pending={todoPending}
              saving={todoStatus?.(t)}
              onToggle={onToggle}
              onAsk={onAsk}
              onDelete={onDelete}
            />
          ))}
        </ul>
      ) : null}
      {hidden.size > 0 && <p className="pl-empty">+{hidden.size} more overdue</p>}
    </div>
  );
}

/** A week as a card: seven small days, each with its events. */
export function WeekCard({
  title,
  days,
  events,
  calendars,
  today,
  note,
  pending,
  onOpenEvent,
  onPrevious,
  onNext,
  onOpenFull,
}: {
  onOpenFull?: () => void;
  note?: ReactNode;
  onPrevious?: () => void;
  onNext?: () => void;
  /** Why Open in Calendar isn't available yet. */
  pending?: Pick<CardPending, "open">;
  /** An event's button was picked. */
  onOpenEvent?: (id: string) => void;
  title: string;
  days: { weekday: string; date: number }[];
  events: PlannerEvent[];
  calendars: PlannerCalendar[];
  today?: number;
}) {
  return (
    <div className="sc-card pl-card pl-weekcard">
      <div className="sc-card-head">
        <CalendarDays size={14} aria-hidden="true" />
        <span className="sc-card-title">{title}</span>
        <span className="pl-card-tools">
          <Button variant="ghost" size="icon-sm" aria-label="Previous week" onClick={onPrevious}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Next week" onClick={onNext}>
            <ChevronRight aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Open in Calendar"
            disabled={pending?.open ? true : undefined}
            title={pending?.open}
            onClick={onOpenFull}
          >
            <Maximize2 aria-hidden="true" />
          </Button>
        </span>
      </div>
      {note}
      <div className="pl-weekcard-grid">
        {days.map((d, i) => {
          const list = events
            .filter((e) => e.day === i)
            .sort((a, b) => (a.start ?? -1) - (b.start ?? -1));
          return (
            <div key={d.date} className="pl-weekcard-day" data-today={i === today || undefined}>
              <div className="pl-weekcard-name">
                {d.weekday}
                <b>{d.date}</b>
              </div>
              {list.slice(0, 3).map((e) => (
                <Button
                  key={e.id}
                  type="button"
                  variant="ghost"
                  className="pl-plain pl-weekcard-ev"
                  data-tone={toneOf(calendars, e.calendar)}
                  onClick={onOpenEvent ? () => onOpenEvent(e.id) : undefined}
                >
                  {e.start === undefined ? "" : `${hhmm(e.start)} `}
                  {e.title}
                </Button>
              ))}
              {list.length > 3 && <span className="pl-weekcard-more">+{list.length - 3} more</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Open the pane on a card with nothing to add to. */
function OpenPane({ label, onOpen }: { label: string; onOpen?: () => void }) {
  return onOpen ? (
    <span className="pl-card-tools">
      <Button variant="ghost" size="icon-sm" aria-label={label} onClick={onOpen}>
        <Maximize2 aria-hidden="true" />
      </Button>
    </span>
  ) : null;
}

/** One event as a card: its facts, what can be done to it, and why not when other people are on it. */
export function EventCard({
  event,
  calendar,
  when,
  gone,
  pending,
  onOpenFull,
  onEdit,
  onDelete,
  onAsk,
}: {
  onOpenFull?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onAsk?: () => void;
  event: PlannerEvent;
  calendar: PlannerCalendar;
  when: string;
  /** Deleted since the card was drawn: struck through, nothing to do. */
  gone?: boolean;
  /** Why Edit, Delete and Ask about it can't be used yet: shown disabled with this as their title. */
  pending?: string;
}) {
  const others = withOthers(event);
  const reason = event.locked ?? (others ? "others" : calendar.readOnly ? "calendar" : null);
  const locked = Boolean(reason) || gone;
  return (
    <div className="sc-card pl-card pl-eventcard" data-gone={gone || undefined}>
      <div className="sc-card-head">
        <span className="pl-swatch" data-tone={calendar.tone} />
        <span className="sc-card-title">{event.title}</span>
        <OpenPane label="Open in Calendar" onOpen={onOpenFull} />
      </div>
      <ul className="pl-facts">
        <li>
          <Clock size={13} aria-hidden="true" />
          {when}
        </li>
        {event.place && (
          <li>
            <MapPin size={13} aria-hidden="true" />
            {event.place}
          </li>
        )}
        <li>
          <CalendarDays size={13} aria-hidden="true" />
          <CalendarAccount calendar={calendar} />
        </li>
        {event.attendees?.length ? (
          <li>
            <Users size={13} aria-hidden="true" />
            {event.attendees.map((a) => a.name).join(", ")}
          </li>
        ) : null}
      </ul>
      {gone && (
        <CardNote>
          This event was deleted since. It is no longer in Outlook or Google Calendar.
        </CardNote>
      )}
      {locked && !gone && (
        <p className="pl-pop-note">
          {reason === "others"
            ? "Has other people on it, so JAI doesn’t change it."
            : reason === "organizer"
              ? "You don’t organize this event, so JAI doesn’t change it."
              : reason === "special"
                ? SPECIAL
                : "This calendar is read-only."}
        </p>
      )}
      <div className="sc-card-actions">
        {!locked && (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={pending ? true : undefined}
              title={pending}
              onClick={onEdit}
            >
              <Pencil aria-hidden="true" />
              Edit
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={pending ? true : undefined}
              title={pending}
              onClick={onDelete}
            >
              <Trash2 aria-hidden="true" />
              Delete
            </Button>
          </>
        )}
        <Button
          variant="outline"
          size="sm"
          disabled={pending || gone ? true : undefined}
          title={pending}
          onClick={onAsk}
        >
          <MessageSquarePlus aria-hidden="true" />
          Ask about it
        </Button>
      </div>
    </div>
  );
}

/** The todos as a card: tick one, add one. */
export function TodoCard({
  heading,
  sub,
  todos,
  adding,
  note,
  pending,
  todoStatus,
  addRow,
  onOpenFull,
  onToggle,
  onAsk,
  onDelete,
  liveAdd,
}: {
  onDelete?: (todo: PlannerTodo) => void;
  onToggle?: (todo: PlannerTodo) => void;
  onAsk?: (todo: PlannerTodo) => void;
  /** The live add row, in place of the drawn one. */
  liveAdd?: ReactNode;
  onOpenFull?: () => void;
  heading: string;
  sub?: string;
  todos: PlannerTodo[];
  /** The add row, typing a new todo. */
  adding?: string;
  note?: ReactNode;
  /** Why a todo can't be ticked or added yet: the checks and the add row are shown disabled with this as their title. */
  pending?: string;
  todoStatus?: (todo: PlannerTodo) => string | undefined;
  /** The add row's list (the design shows the first list's name and account). Without it the row names none. */
  addRow?: string;
}) {
  return (
    <div className="sc-card pl-card pl-todocard">
      <div className="sc-card-head">
        <ListTodo size={14} aria-hidden="true" />
        <span className="sc-card-title" data-todo-focus tabIndex={-1}>
          {heading}
        </span>
        {sub && <span className="pl-card-sub">{sub}</span>}
        <OpenPane label="Open in Todos" onOpen={onOpenFull} />
      </div>
      {note}
      <ul className="pl-agenda-todos">
        {todos.map((t) => (
          <TodoRow
            key={t.id}
            todo={t}
            pending={pending}
            saving={todoStatus?.(t)}
            onToggle={onToggle}
            onAsk={onAsk}
            onDelete={onDelete}
          />
        ))}
        {liveAdd ? <li>{liveAdd}</li> : null}
        {!liveAdd && (
          <li className="pl-todo-add" title={pending} data-pending={pending ? true : undefined}>
            <span className="pl-check" />
            <span className="pl-todo-add-text">{adding || "New todo"}</span>
            {addRow !== "" && <span className="pl-todo-add-list">{addRow ?? "My Tasks"}</span>}
          </li>
        )}
      </ul>
    </div>
  );
}
