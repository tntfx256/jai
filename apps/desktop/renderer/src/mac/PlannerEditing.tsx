import * as React from "react";
import { Alert, AlertDescription } from "@jai/ui/components/ui/alert";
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
import { hhmm } from "@jai/engine/zoned-time";
import type { PlannerPrefs } from "@jai/plugin-api/contracts";
import {
  EventEditor,
  TodoAdd,
  calendarName,
  type EventDraft,
  type PickOption,
  type PlannerCalendar,
  type PlannerDrag,
} from "./Planner";
import {
  NO_PREFS,
  PlannerActionsContext,
  type AddLimits,
  type PlannerEditActions,
} from "./PlannerCards";
import { todoBlock, toggleKey, type TodoReceipt, type TodoToggle } from "./plannerTodoToggle";
import { clockOf } from "./plannerDates";

/**
 * What the user changes themselves in the Planner (docs/planner-plan.md, part 4): the event editor, the question before a delete, ticking
 * and adding todos, answering an invitation and Ask about it. Each goes through the same checks as a tool's write, in the main process,
 * and a refusal is said where it was asked, keeping what was typed.
 */

/** `message`: a change to a repeating todo's copies that went through only in part. `unsure`: it may have been saved. */
type Answer =
  | { ok: true; message?: string; todoReceipt?: TodoReceipt }
  | { ok: false; message: string; unsure?: boolean };
type Item = {
  key: string;
  title: string;
  place: string;
  notes: string;
  notesLocked?: string;
  allDay: boolean;
  date: string;
  lastDate: string;
  start: string;
  end: string;
  account: string;
  calendar: string;
  calendarId?: string;
  recurring: boolean;
};
type Choice = {
  id?: string;
  account: string;
  provider?: "google" | "microsoft";
  name: string;
  primary: boolean;
  preselect?: boolean;
  byDefault?: boolean;
};
type Choices = {
  calendars: Choice[];
  lists: Choice[];
  unavailable?: { calendar?: string; tasks?: string };
};
export type PlannerWriteApi = {
  write(tool: string, args: Record<string, unknown>): Promise<Answer>;
  item(key: string): Promise<{ ok: true; event: Item } | { ok: false; message: string }>;
  choices(): Promise<Choices>;
};
const api = () => (window as unknown as { jai?: { planner?: PlannerWriteApi } }).jai?.planner;

const gone = "The Planner isn’t available in this build.";

/** Listens for the accounts changing, where the app says so; returns how to stop. */
const accountsChanged = (changed: () => void): (() => void) | undefined =>
  (
    window as unknown as {
      jai?: { accounts?: { onChange?(callback: () => void): () => void } };
    }
  ).jai?.accounts?.onChange?.(changed);

/** The colours of a calendar choice: the calendar's own if it has one, and its account's. */
function coloursOf(prefs: PlannerPrefs, account: string, id?: string) {
  const own = prefs.accountTones[account] ?? "accent";
  return { tone: prefs.calendarTones[`${account}|${id}`] ?? own, accountTone: own };
}

/** A calendar as the new event's menu offers it: under its account, the default marked. */
function calendarOption(c: Choice, prefs: PlannerPrefs): PickOption {
  const { tone, accountTone } = coloursOf(prefs, c.account, c.id);
  const name = calendarName(c.name, c.account);
  return {
    label: `${name} · ${c.account}`,
    row: name,
    swatch: tone,
    group: { name: c.account, tone: accountTone },
    ...(c.byDefault ? { isDefault: true } : {}),
  };
}

/** The editor's own picture of a choice. */
const editorCalendar = (c: Choice | undefined, prefs: PlannerPrefs): PlannerCalendar => ({
  id: "",
  name: c?.name ?? "",
  account: c?.account ?? "",
  provider: c?.provider ?? "google",
  ...coloursOf(prefs, c?.account ?? "", c?.id),
  shown: true,
});

/** The live add row. The lists are asked for only when a row is on screen, and again when what can be reached changes. */
function LiveTodoAdd({
  write,
  off,
  unreachable = [],
  why,
}: AddLimits & {
  write: (tool: string, args: Record<string, unknown>) => Promise<string | null>;
}) {
  const [lists, setLists] = React.useState<Choice[]>();
  // The default's list can't be offered: no other is taken in its place.
  const [held, setHeld] = React.useState(false);
  // Read again when an account is added, removed or made the default.
  const [accounts, setAccounts] = React.useState(0);
  React.useEffect(() => accountsChanged(() => setAccounts((n) => n + 1)), []);
  const { prefs = NO_PREFS } = React.useContext(PlannerActionsContext);
  // By name, not by place: the lists can change under the row.
  const [picked, setPicked] = React.useState<string>();
  const down = [...unreachable].sort().join("\n");
  React.useEffect(() => {
    let live = true;
    void api()
      ?.choices?.()
      .then((choices) => {
        if (!live) return;
        const lost = new Set(down.split("\n"));
        setHeld(Boolean(choices.unavailable?.tasks));
        // An account that can't be reached offers no list: the ones known of it are kept, so a picked one stays.
        setLists((known = []) =>
          [
            ...choices.lists,
            ...known.filter(
              (l) => lost.has(l.account) && !choices.lists.some((c) => c.account === l.account),
            ),
          ].sort(
            (a, b) => a.account.localeCompare(b.account) || Number(b.primary) - Number(a.primary),
          ),
        );
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [down, accounts]);
  const reached = (l: Choice) => !unreachable.includes(l.account);
  const idOf = (l: Choice) => `${l.provider}\n${l.account}\n${l.name}`;
  // The one picked, else the default's, else (with no default) the first that can be reached.
  const chosen = lists?.findIndex((l) => idOf(l) === picked) ?? -1;
  const preset = lists?.findIndex((l) => l.preselect) ?? -1;
  const at =
    chosen >= 0
      ? chosen
      : preset >= 0
        ? reached(lists![preset])
          ? preset
          : -1
        : held
          ? -1
          : Math.max(0, lists?.findIndex(reached) ?? 0);
  const none = unreachable.length > 0 && lists !== undefined && !lists.some(reached);
  return (
    <TodoAdd
      off={off ?? (none ? why : undefined)}
      onAdd={(title) => {
        const to = lists?.[at];
        // With none picked, the main process takes the default and says why it can't.
        return write("todo_create", {
          title,
          ...(to
            ? {
                account: to.account,
                ...(to.provider ? { provider: to.provider } : {}),
                list: to.name,
              }
            : {}),
        });
      }}
      lists={lists?.map((l) => ({
        label: `${l.name} · ${l.account}`,
        tone: prefs.accountTones[l.account] ?? "accent",
        ...(l.byDefault ? { isDefault: true } : {}),
      }))}
      list={at}
      onList={(index) => setPicked(idOf(lists![index]))}
    />
  );
}

/** The tool arguments that save an edit: only what differs from what was opened. */
export function changedArgs(was: EventDraft, now: EventDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (now.title !== was.title) out.title = now.title;
  if ((now.place ?? "") !== (was.place ?? "")) out.place = now.place ?? "";
  if ((now.notes ?? "") !== (was.notes ?? "")) out.notes = now.notes ?? "";
  const timing = ["allDay", "date", "start", "end"].some(
    (k) => now[k as keyof EventDraft] !== was[k as keyof EventDraft],
  );
  if (timing) {
    if (Boolean(now.allDay) !== Boolean(was.allDay)) out.allDay = Boolean(now.allDay);
    if (now.date !== was.date) out.date = now.date;
    if (!now.allDay) {
      if (now.start !== was.start || out.allDay !== undefined) out.start = now.start;
      if (now.end !== was.end || out.allDay !== undefined) out.end = now.end;
    }
  }
  return out;
}

type Asked = Parameters<PlannerEditActions["remove"]>[0] & { busy?: boolean; error?: string };

/** The question before a delete: what an open AlertDialog shows, live and on the boards. */
export function DeleteQuestion({
  asked,
  onConfirm,
  ...popup
}: {
  asked: Asked | null;
  onConfirm?: () => void;
} & React.ComponentProps<typeof AlertDialogContent>) {
  return (
    <AlertDialogContent {...popup}>
      <AlertDialogHeader>
        <AlertDialogTitle>Delete “{asked?.title}”?</AlertDialogTitle>
        {/* One description for the whole question, so all of it is read out with the title. */}
        <AlertDialogDescription render={<div />}>
          <p>It’s removed from {asked?.account}. No one is told.</p>
          {asked?.todo && <p>It can’t be undone.</p>}
          {!asked?.todo?.copies ? null : asked.todo.repeats ? (
            <p>
              It repeats: this deletes all {asked.todo.copies} overdue copies of it. Copies not yet
              due stay.
            </p>
          ) : (
            // Google names no repeat: that they are one task is only how they look.
            <p>
              {asked.todo.copies} overdue todos look like the same task (same title, list and
              notes): all {asked.todo.copies} will be deleted. Those not yet due stay.
            </p>
          )}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {asked?.error && (
        <Alert variant="destructive">
          <AlertDescription>{asked.error}</AlertDescription>
        </Alert>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={asked?.busy} onClick={onConfirm}>
          {asked?.busy && asked.todo?.copies ? "Deleting…" : "Delete"}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

/** Why a change didn't go through: what an open AlertDialog shows, live and on the boards. */
export function ChangeMessage({
  said,
  onClose,
  ...popup
}: {
  /** `unsure`: it may have been saved all the same, so it isn't said that nothing changed. */
  said: { text: string; unsure?: boolean };
  onClose?: () => void;
} & React.ComponentProps<typeof AlertDialogContent>) {
  return (
    <AlertDialogContent {...popup}>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {said.unsure ? "Check before trying again" : "Nothing changed"}
        </AlertDialogTitle>
        <AlertDialogDescription>{said.text}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogAction onClick={onClose}>OK</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

type Editor = {
  draft: EventDraft;
  /** Editing this one; absent for a new event. */
  key?: string;
  was?: EventDraft;
  calendars?: Choice[];
  index: number;
  recurring?: boolean;
  busy?: boolean;
  /** Why no calendar is picked for a new event. */
  held?: string;
};

export function PlannerEditing({
  onAsk,
  children,
}: {
  /** Put the item in a chat's box; no chat id means the Planner's. */
  onAsk: (item: PlannerDrag, chatId?: string | null) => void;
  children: React.ReactNode;
}) {
  const parent = React.useContext(PlannerActionsContext);
  const [editor, setEditor] = React.useState<Editor | null>(null);
  const [asked, setAsked] = React.useState<Asked | null>(null);
  const plannerEpoch = React.useRef(0);
  React.useEffect(() => {
    plannerEpoch.current++;
    if (parent.available === false) {
      setEditor(null);
      setAsked(null);
    }
  }, [parent.available]);
  // What went wrong, and whether it may have been saved all the same: then it isn't said that nothing changed.
  const [said, setSaid] = React.useState({ text: "", unsure: false });
  const setMessage = React.useCallback(
    (text: string, unsure = false) => setSaid({ text, unsure }),
    [],
  );
  /** One call to the main process: why it failed, else what it gave. */
  const call = React.useCallback(async (run: (planner: PlannerWriteApi) => Promise<Answer>) => {
    const planner = api();
    if (!planner) return { why: gone };
    try {
      const out = await run(planner);
      return out.ok ? { why: null, part: out.message } : { why: out.message, unsure: out.unsure };
    } catch (error) {
      return { why: String((error as Error)?.message ?? error) };
    }
  }, []);
  const write = React.useCallback(
    async (tool: string, args: Record<string, unknown>) =>
      (await call((planner) => planner.write(tool, args))).why,
    [call],
  );

  const claimed = React.useRef(new Map<string, TodoToggle>());
  const nextToggle = React.useRef(0);
  const [todoToggles, setTodoToggles] = React.useState<readonly TodoToggle[]>([]);
  const publishToggles = () => setTodoToggles([...claimed.current.values()]);

  const actions: PlannerEditActions = {
    todoToggles,
    edit(key) {
      const epoch = plannerEpoch.current;
      void api()
        ?.item(key)
        .then((out) => {
          if (epoch !== plannerEpoch.current) return;
          if (!out.ok) return setMessage(out.message);
          const e = out.event;
          const draft: EventDraft = {
            title: e.title,
            allDay: e.allDay,
            date: e.date,
            start: e.start,
            end: e.end,
            calendar: editorCalendar(
              { id: e.calendarId, account: e.account, name: e.calendar, primary: false },
              parent.prefs ?? NO_PREFS,
            ),
            place: e.place,
            notes: e.notes,
            notesLocked: e.notesLocked,
          };
          setEditor({ draft, was: draft, key, index: 0, recurring: e.recurring });
        })
        .catch((error: unknown) => setMessage(String((error as Error)?.message ?? error)));
    },
    add(day, start = 9 * 60) {
      const epoch = plannerEpoch.current;
      void api()
        ?.choices()
        .then(({ calendars, unavailable }) => {
          if (epoch !== plannerEpoch.current) return;
          if (!calendars.length)
            return setMessage("No calendar of your own is connected to add to.");
          const preset = calendars.findIndex((c) => c.preselect);
          const index = preset >= 0 ? preset : unavailable?.calendar ? -1 : 0;
          setEditor({
            index,
            calendars,
            ...(index < 0 ? { held: unavailable!.calendar } : {}),
            draft: {
              title: "",
              date: day,
              start: hhmm(start),
              // An hour, kept inside the day: 24:00 can't be saved.
              end: hhmm(Math.min(start + 60, 24 * 60 - 1)),
              calendar: editorCalendar(calendars[index], parent.prefs ?? NO_PREFS),
            },
          });
        })
        .catch((error: unknown) => setMessage(String((error as Error)?.message ?? error)));
    },
    remove(event) {
      setAsked(event);
    },
    answer(key, answer) {
      void call((planner) => planner.write("calendar_answer", { event: key, answer })).then(
        ({ why, unsure }) => why && setMessage(why, unsure),
      );
    },
    toggle(todo, checked, current, origin) {
      if (
        !current() ||
        todo.shared ||
        todo.readOnly ||
        todoBlock(claimed.current.values(), todo, checked)
      )
        return;
      const done = !todo.done;
      const key = toggleKey(todo);
      const previous = claimed.current.get(key);
      const number = ++nextToggle.current;
      const batch = origin
        ? ([...claimed.current.values()].find((op) => op.origin === origin && op.state === "saving")
            ?.batch ?? number)
        : number;
      const change: TodoToggle = {
        number,
        batch,
        todo,
        done,
        origin,
        state: "saving",
      };
      claimed.current.set(key, change);
      publishToggles();
      const all = done && todo.copies ? { all: true } : {};
      const finish = (state: TodoToggle["state"] | "refused", receipt?: TodoReceipt) => {
        if (state !== "refused") claimed.current.set(key, { ...change, state, receipt });
        // This attempt did not change anything, but other cards may still show a snapshot from before the previous write.
        else if (previous) claimed.current.set(key, previous);
        else claimed.current.delete(key);
        publishToggles();
      };
      void (async () => {
        const planner = api();
        if (!planner) {
          setMessage(gone);
          finish("refused");
          return;
        }
        try {
          const result = await planner.write("todo_change", { todo: todo.id, done, ...all });
          if (!result.ok) {
            setMessage(result.message, result.unsure);
            finish(result.unsure ? "check" : "refused");
          } else if (result.message) {
            setMessage(result.message, true);
            finish("check");
          } else finish("confirmed", result.todoReceipt);
        } catch {
          setMessage(
            "Couldn’t confirm whether this todo was changed. Check the list before trying again.",
            true,
          );
          finish("transport");
        }
      })();
    },
    ask: onAsk,
    addRow: (limits) => <LiveTodoAdd write={write} {...limits} />,
  };

  const save = async () => {
    if (!editor || editor.busy) return;
    const { key, was, calendars, index } = editor;
    // Return saves from inside a time field, before leaving it has made the time whole.
    const draft = {
      ...editor.draft,
      start: clockOf(editor.draft.start) ?? editor.draft.start,
      end: clockOf(editor.draft.end) ?? editor.draft.end,
    };
    // A time that can't be read is never sent, nor quietly left as it was.
    if (!draft.allDay && [draft.start, draft.end].some((time) => time && !clockOf(time)))
      return setEditor({
        ...editor,
        draft: { ...editor.draft, error: "A time is like 09:30 or 9:30 pm." },
      });
    const calendar = calendars?.[index];
    const args = key
      ? { event: key, ...changedArgs(was!, draft) }
      : {
          title: draft.title,
          date: draft.date,
          ...(draft.allDay ? { allDay: true } : { start: draft.start, end: draft.end }),
          ...(draft.place ? { place: draft.place } : {}),
          ...(draft.notes ? { notes: draft.notes } : {}),
          ...(calendar
            ? {
                account: calendar.account,
                ...(calendar.provider ? { provider: calendar.provider } : {}),
                calendar: calendar.name,
              }
            : {}),
        };
    // Nothing changed: closing is all that Save does.
    if (key && Object.keys(args).length === 1) return setEditor(null);
    setEditor({ ...editor, busy: true, draft: { ...draft, error: undefined } });
    const why = await write(key ? "calendar_change" : "calendar_create", args);
    setEditor((now) =>
      why && now ? { ...now, busy: false, draft: { ...now.draft, error: why } } : null,
    );
  };

  const confirm = async () => {
    if (!asked || asked.busy) return;
    setAsked({ ...asked, busy: true, error: undefined });
    const all = asked.todo?.copies ? { all: true } : {};
    const { why, part } = await call((planner) =>
      asked.todo
        ? planner.write("todo_delete", { todo: asked.key, ...all })
        : planner.write("calendar_delete", { event: asked.key }),
    );
    setAsked(why ? { ...asked, busy: false, error: why } : null);
    if (part) setMessage(part, true);
  };

  const value = React.useMemo(
    () => ({ ...parent, editing: parent.available === false ? undefined : actions }),
    [parent, onAsk, write, todoToggles],
  );

  return (
    <PlannerActionsContext.Provider value={value}>
      {children}
      <Dialog
        open={parent.available !== false && editor !== null}
        onOpenChange={(open) => !open && setEditor(null)}
      >
        <DialogContent className="flex max-h-[calc(100%-24px)] flex-col">
          {editor && (
            <EventEditor
              editing={Boolean(editor.key)}
              draft={editor.draft}
              busy={editor.busy}
              note={
                editor.recurring
                  ? "Only this one of the repeating events changes."
                  : editor.held && editor.index < 0
                    ? editor.held
                    : undefined
              }
              calendars={editor.calendars?.map((c) => calendarOption(c, parent.prefs ?? NO_PREFS))}
              calendarIndex={editor.index}
              onCalendar={(index) => setEditor({ ...editor, index })}
              onChange={(patch) =>
                setEditor((now) => now && { ...now, draft: { ...now.draft, ...patch } })
              }
              onCancel={() => setEditor(null)}
              onSubmit={() => void save()}
            />
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog open={asked !== null} onOpenChange={(open) => !open && setAsked(null)}>
        <DeleteQuestion asked={asked} onConfirm={() => void confirm()} />
      </AlertDialog>
      <AlertDialog open={said.text !== ""} onOpenChange={(open) => !open && setMessage("")}>
        <ChangeMessage said={said} onClose={() => setMessage("")} />
      </AlertDialog>
    </PlannerActionsContext.Provider>
  );
}
