import { useContext, type ReactNode } from "react";
import {
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleStop,
  Clock,
  Ellipsis,
  LoaderCircle,
  FolderOpen,
  GraphStar,
  Mail,
  MessageCircleQuestionMark,
  MessageSquareText,
  MoonStar,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { DialogFooter, DialogHeader, DialogTitle } from "@jai/ui/components/ui/dialog";
import { Button } from "@jai/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@jai/ui/components/ui/toggle-group";
import { Input } from "@jai/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { PickMenu } from "./Planner";
import { PlannerActionsContext } from "./PlannerCards";
import { Switch } from "@jai/ui/components/ui/switch";
import { Textarea } from "@jai/ui/components/ui/textarea";
import { zoneCity } from "@jai/engine/schedule-cron";
import { duration } from "./AgentCard";

/**
 * Schedules (docs/design/schedules.md): a saved task that starts a new chat at a time or when an email arrives. Every part takes its
 * state as props; the boards draw them at rest, and SchedulesHost.tsx gives them their actions.
 */

export type ScheduleTrigger =
  | { kind: "time"; /** In words: "Weekdays at 09:00". */ words: string; cron: string }
  | {
      kind: "email";
      account: string;
      from?: string;
      subject?: string;
      /** In words: "Email from billing@example.test". */ words: string;
      /** Several sources: one line each on the page, with the mailbox when the schedule reads more than one. */
      sources?: { words: string; account?: string }[];
    };

export type RunState = "working" | "waiting" | "done" | "failed" | "stopped" | "missed";

export type RunData = {
  id: string;
  /** The run's chat; none for a run that never started. */
  chatId?: string | null;
  /** When it started, as the list shows it: "Today 09:00". */
  when: string;
  /** What started it: "Weekdays at 09:00", "Run Now", or the email's sender and subject. */
  cause: string;
  state: RunState;
  seconds?: number;
  /** Why it failed or was missed, in a sentence. */
  reason?: string;
  /** It ran later than due: "2h 14m late". */
  late?: string;
};

export type ScheduleData = {
  id: string;
  name: string;
  trigger: ScheduleTrigger;
  enabled: boolean;
  /** "Tomorrow 09:00"; none for email, or when paused. */
  next?: string;
  last?: RunData;
  task: string;
  model: string;
  /** "Medium", or "Default" when the schedule leaves it to the model. */
  effort?: string;
  folder: string;
  /** For a time: JAI wakes the Mac to run it. */
  wake?: boolean;
  /** An agent made or last changed it, in that chat. */
  by?: { chat: string; chatId?: string; changed?: boolean };
  /** What stops it from running, in a few words: "Gmail is not connected". */
  problem?: string;
};

const runLook: Record<RunState, { word: string; tone: string; Icon: typeof Clock }> = {
  working: { word: "Running", tone: "accent", Icon: Clock },
  waiting: { word: "Waiting for you", tone: "orange", Icon: MessageCircleQuestionMark },
  done: { word: "Finished", tone: "green", Icon: Check },
  failed: { word: "Failed", tone: "red", Icon: CircleAlert },
  stopped: { word: "Stopped", tone: "neutral", Icon: CircleStop },
  missed: { word: "Missed", tone: "orange", Icon: MoonStar },
};

/** A run's state as an icon, as an agent's is: the word is only its name and tooltip (docs/design/README.md). */
export function RunStateIcon({ state }: { state: RunState }) {
  const { word, tone, Icon } = runLook[state];
  return (
    <span className="ws-agent-state" data-tone={tone} role="img" aria-label={word} title={word}>
      <Icon size={14} className="size-3.5" aria-hidden="true" />
    </span>
  );
}

export const TriggerIcon = ({ trigger }: { trigger: ScheduleTrigger }) =>
  trigger.kind === "email" ? (
    <Mail size={15} className="size-[15px]" aria-hidden="true" />
  ) : (
    <CalendarClock size={15} className="size-[15px]" aria-hidden="true" />
  );

/** The sidebar's first row, above the chats and a line. A dot while a run works or after one failed. */
export function SchedulesEntry({
  active,
  dot,
  look,
  onClick,
}: {
  active?: boolean;
  dot?: "working" | "failed" | null;
  look?: "hover" | "focus";
  onClick?: () => void;
}) {
  return (
    <div className="sc-entry-block">
      <Button
        type="button"
        variant="ghost"
        className="pl-plain sc-entry"
        data-active={active || undefined}
        data-look={look}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
      >
        <CalendarClock size={16} aria-hidden="true" />
        <span>Schedules</span>
        {dot && (
          <span
            className="sc-dot"
            data-tone={dot === "failed" ? "red" : "accent"}
            role="img"
            aria-label={dot === "failed" ? "A run failed" : "A run is working"}
          />
        )}
      </Button>
      <hr className="sc-rule" />
    </div>
  );
}

/** A line under a page's title or in the editor, for what stops schedules from running. */
export function ScheduleNotice({
  tone = "orange",
  children,
  action,
}: {
  tone?: "orange" | "red";
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="sc-notice" data-tone={tone} role="status">
      <ShieldAlert size={15} aria-hidden="true" />
      <span>{children}</span>
      {action}
    </div>
  );
}

/** What the ⋯ menu of a schedule does. Without them (the boards) the button draws alone. */
export type ScheduleMenuActions = {
  onRunNow?: () => void;
  onEdit?: () => void;
  onDuplicate?: () => void;
  onCopyId?: () => void;
  onDelete?: () => void;
};

const MoreButton = ({ label, menu }: { label: string; menu?: ScheduleMenuActions }) => {
  const button = (
    <Button variant="ghost" size="icon-sm" aria-label={label}>
      <Ellipsis aria-hidden="true" />
    </Button>
  );
  if (!menu) return button;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={button} />
      <DropdownMenuContent align="end" className="w-auto min-w-40">
        {menu.onRunNow && (
          <DropdownMenuItem onClick={menu.onRunNow}>
            <Play aria-hidden="true" /> Run Now
          </DropdownMenuItem>
        )}
        {menu.onEdit && (
          <DropdownMenuItem onClick={menu.onEdit}>
            <Pencil aria-hidden="true" /> Edit…
          </DropdownMenuItem>
        )}
        {menu.onDuplicate && (
          <DropdownMenuItem onClick={menu.onDuplicate}>Duplicate</DropdownMenuItem>
        )}
        {menu.onCopyId && <DropdownMenuItem onClick={menu.onCopyId}>Copy ID</DropdownMenuItem>}
        {menu.onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={menu.onDelete}>
              Delete…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

const ByAgent = ({ by }: { by: NonNullable<ScheduleData["by"]> }) => (
  <span className="sc-by" title={`${by.changed ? "Changed" : "Made"} by an agent in “${by.chat}”`}>
    <GraphStar size={12} className="size-3" aria-hidden="true" />
    {by.chat}
  </span>
);

/** One schedule in the list: what starts it, when it runs next, how the last run went. */
export function ScheduleRow({
  schedule,
  look,
  onOpen,
  onToggle,
  menu,
}: {
  schedule: ScheduleData;
  look?: "hover" | "focus";
  onOpen?: () => void;
  onToggle?: (enabled: boolean) => void;
  menu?: ScheduleMenuActions;
}) {
  const { name, trigger, enabled, next, last, by, problem } = schedule;
  return (
    <div className="sc-row" data-look={look} data-paused={!enabled || undefined}>
      <Button type="button" variant="ghost" className="pl-plain sc-row-main" onClick={onOpen}>
        <span className="sc-row-icon">
          <TriggerIcon trigger={trigger} />
        </span>
        <span className="sc-row-text">
          <span className="sc-row-name">{name}</span>
          <span className="sc-row-meta">
            {problem ? (
              <span className="sc-problem">
                <CircleAlert size={12} className="size-3" aria-hidden="true" />
                {problem}
              </span>
            ) : (
              <span>{trigger.words}</span>
            )}
            {by && <ByAgent by={by} />}
          </span>
        </span>
        <span className="sc-row-when">
          {last && (
            <span className="sc-row-last">
              <RunStateIcon state={last.state} />
              {last.when}
            </span>
          )}
          <span className="sc-row-next">
            {/* A paused schedule says so by its switch and its grey name, with no word (docs/design/README.md). */}
            {enabled && (next ? `Next ${next}` : trigger.kind === "email" ? "On email" : "")}
          </span>
        </span>
      </Button>
      <Switch
        checked={enabled}
        onCheckedChange={onToggle ? (on: boolean) => onToggle(on) : undefined}
        aria-label={enabled ? `Pause ${name}` : `Turn on ${name}`}
      />
      <MoreButton label={`More for ${name}`} menu={menu} />
    </div>
  );
}

/** A page in the main area: a title row with its actions, then its body. */
function Page({
  back,
  onBack,
  title,
  actions,
  notices,
  fill,
  children,
}: {
  /** The body fills the page's height and its last part scrolls inside it (the schedule's task). */
  fill?: boolean;
  back?: string;
  onBack?: () => void;
  title: ReactNode;
  actions?: ReactNode;
  notices?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sc-page" data-fill={fill || undefined}>
      <header className="sc-head">
        {back && (
          <Button variant="ghost" size="sm" className="sc-back" onClick={onBack}>
            <ChevronLeft aria-hidden="true" />
            {back}
          </Button>
        )}
        <div className="sc-head-row">
          <h1 className="sc-title">{title}</h1>
          <div className="sc-actions">{actions}</div>
        </div>
        {notices}
      </header>
      <div className="sc-body" data-fill={fill || undefined}>
        {children}
      </div>
    </section>
  );
}

/** All schedules. Empty: what a schedule is, and New Schedule. */
export function ScheduleList({
  schedules,
  notices,
  onNew,
  onSuggest,
  rowActions,
}: {
  schedules: ScheduleData[];
  notices?: ReactNode;
  onNew?: () => void;
  /** An example task picked from the empty list, to start a new schedule from. */
  onSuggest?: (example: "brief" | "invoices") => void;
  rowActions?: (
    schedule: ScheduleData,
  ) => Pick<Parameters<typeof ScheduleRow>[0], "onOpen" | "onToggle" | "menu">;
}) {
  return (
    <Page
      title="Schedules"
      notices={notices}
      actions={
        <Button size="sm" onClick={onNew}>
          <Plus aria-hidden="true" />
          New Schedule
        </Button>
      }
    >
      {schedules.length ? (
        <ul className="sc-list">
          {schedules.map((schedule) => (
            <li key={schedule.id}>
              <ScheduleRow schedule={schedule} {...rowActions?.(schedule)} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="sc-empty">
          <CalendarClock size={28} aria-hidden="true" />
          <p className="sc-empty-title">No schedules yet</p>
          <p>A schedule starts a new chat at a time you set, or when an email arrives.</p>
          <ul className="sc-suggest">
            <li>
              <Button
                type="button"
                variant="ghost"
                className="pl-plain"
                onClick={() => onSuggest?.("brief")}
              >
                Every weekday at 09:00, sum up yesterday’s commits
              </Button>
            </li>
            <li>
              <Button
                type="button"
                variant="ghost"
                className="pl-plain"
                onClick={() => onSuggest?.("invoices")}
              >
                When an invoice email arrives, file it in Accounting
              </Button>
            </li>
          </ul>
        </div>
      )}
    </Page>
  );
}

/** One run in a schedule's list; opens its chat. */
export function RunRow({
  run,
  look,
  onOpen,
  onRunAgain,
  onAsk,
  onDelete,
}: {
  run: RunData;
  look?: "hover" | "focus";
  onOpen?: () => void;
  onRunAgain?: () => void;
  /** Asks the schedule's chat about this run (docs/design/schedule-chat.md). */
  onAsk?: () => void;
  /** Asks before deleting the run and its chat (docs/design/schedule-detail.md); none while the run works. */
  onDelete?: () => void;
}) {
  return (
    <div className="sc-run" data-look={look} data-state={run.state}>
      <Button
        type="button"
        variant="ghost"
        className="pl-plain sc-run-main"
        disabled={run.state === "missed" || run.chatId === null}
        onClick={onOpen}
      >
        <RunStateIcon state={run.state} />
        <span className="sc-run-text">
          <span className="sc-run-when">{run.when}</span>
          <span className="sc-run-cause">
            {run.cause}
            {run.late && ` · ${run.late}`}
          </span>
          {run.reason && <span className="sc-run-reason">{run.reason}</span>}
        </span>
        {run.seconds !== undefined && <span className="sc-run-time">{duration(run.seconds)}</span>}
        {run.state !== "missed" && run.chatId !== null && (
          <ChevronRight size={14} className="size-3.5" aria-hidden="true" />
        )}
      </Button>
      {onAsk && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="sc-run-ask"
          aria-label="Ask about this run"
          title="Ask about this run"
          onClick={onAsk}
        >
          <MessageSquareText aria-hidden="true" />
        </Button>
      )}
      {(run.state === "failed" || run.state === "missed") && (
        <Button variant="ghost" size="icon-sm" aria-label="Run again" onClick={onRunAgain}>
          <RotateCcw aria-hidden="true" />
        </Button>
      )}
      {onDelete && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="sc-run-delete"
          aria-label="Delete run"
          title="Delete run"
          onClick={onDelete}
        >
          <Trash2 aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

/** A schedule: what it does, then its runs, newest first. */
export function SchedulePage({
  schedule,
  notices,
  onBack,
  onToggle,
  onRunNow,
  onEdit,
  menu,
  onOpenChat,
  running,
  looking,
}: {
  schedule: ScheduleData;
  notices?: ReactNode;
  onBack?: () => void;
  onToggle?: (enabled: boolean) => void;
  onRunNow?: () => void;
  onEdit?: () => void;
  menu?: ScheduleMenuActions;
  /** Opens the chat whose agent made or changed it. */
  onOpenChat?: (chatId: string) => void;
  /** A run works: Run Now waits for it. */
  running?: boolean;
  /** Run Now on an email schedule is reading the mailboxes for the latest matching email (docs/design/run-now-email.md). */
  looking?: boolean;
}) {
  const { name, trigger, enabled, task, model, effort, folder, wake, by } = schedule;
  return (
    <Page
      fill
      back="Schedules"
      onBack={onBack}
      title={name}
      notices={notices}
      actions={
        <>
          <Switch
            checked={enabled}
            onCheckedChange={onToggle ? (on: boolean) => onToggle(on) : undefined}
            aria-label={enabled ? "Pause" : "Turn on"}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={onRunNow}
            disabled={running || looking}
            title={
              running
                ? "A run is working"
                : looking
                  ? "Looking for the latest matching email"
                  : trigger.kind === "email"
                    ? "Runs once with the latest matching email"
                    : undefined
            }
          >
            {looking ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <Play aria-hidden="true" />
            )}
            {looking ? "Looking for mail…" : "Run Now"}
          </Button>
          <Button variant="outline" size="icon-sm" aria-label="Edit" onClick={onEdit}>
            <Pencil aria-hidden="true" />
          </Button>
          <MoreButton label="More" menu={menu} />
        </>
      }
    >
      <dl className="sc-facts">
        <dt>
          <TriggerIcon trigger={trigger} />
        </dt>
        <dd>
          {trigger.kind === "email" && trigger.sources && trigger.sources.length > 1 ? (
            <ul className="sc-fact-list">
              {trigger.sources.map((source, index) => (
                <li key={index}>
                  {source.words}
                  {source.account && <span className="sc-fact-note">{source.account}</span>}
                </li>
              ))}
            </ul>
          ) : (
            trigger.words
          )}
          {schedule.next && enabled && <span className="sc-fact-note">Next {schedule.next}</span>}
          {trigger.kind === "time" && wake && (
            <span className="sc-fact-note">Automatic wake coming soon</span>
          )}
        </dd>
        <dt>
          <FolderOpen size={15} aria-hidden="true" />
        </dt>
        <dd>
          {folder}
          <span className="sc-fact-note">
            {model} · {effort ?? "Default"}
          </span>
        </dd>
        {by && (
          <>
            <dt>
              <GraphStar size={15} aria-hidden="true" />
            </dt>
            <dd>
              {by.changed ? "Changed" : "Made"} by an agent in{" "}
              <a
                href="#chat"
                onClick={(event) => {
                  event.preventDefault();
                  if (by.chatId) onOpenChat?.(by.chatId);
                }}
              >
                {by.chat}
              </a>
            </dd>
          </>
        )}
      </dl>
      <p className="sc-task">{task}</p>
    </Page>
  );
}

/**
 * A schedule's runs, newest first, in the inspector beside its page (docs/design/schedule-detail.md). Opening one opens its chat; Ask
 * puts it in the schedule's chat.
 */
export function RunsPane({
  runs,
  next,
  enabled,
  onOpenRun,
  onRunAgain,
  onAskRun,
  onDeleteRun,
  looks,
}: {
  runs: RunData[];
  /** Design preview only: a row held hovered or focused. */
  looks?: Record<string, "hover" | "focus">;
  /** "Tomorrow 09:00", for the line before the first run. */
  next?: string;
  enabled?: boolean;
  onOpenRun?: (run: RunData) => void;
  onRunAgain?: (run: RunData) => void;
  /** Asks the schedule's chat about a run. */
  onAskRun?: (run: RunData) => void;
  /** Asks first. A run that works has no Delete: stop it, or wait. */
  onDeleteRun?: (run: RunData) => void;
}) {
  return runs.length ? (
    <ul className="sc-runs sc-runs-pane">
      {runs.map((run) => (
        <li key={run.id}>
          <RunRow
            run={run}
            look={looks?.[run.id]}
            onOpen={onOpenRun ? () => onOpenRun(run) : undefined}
            onRunAgain={onRunAgain ? () => onRunAgain(run) : undefined}
            onAsk={onAskRun ? () => onAskRun(run) : undefined}
            onDelete={
              onDeleteRun && run.state !== "working" && run.state !== "waiting"
                ? () => onDeleteRun(run)
                : undefined
            }
          />
        </li>
      ))}
    </ul>
  ) : (
    <p className="sc-none sc-runs-none">
      {enabled && next ? `No runs yet. The first is ${next}.` : "No runs yet."}
    </p>
  );
}

/** What the confirmation says before a run is deleted. */
export const deleteRunText = (run: Pick<RunData, "when" | "chatId" | "state">) => ({
  title: `Delete the ${run.when} run?`,
  body:
    run.state === "missed" || run.chatId === null
      ? "It leaves the list. This can’t be undone."
      : "Its chat is deleted too. This can’t be undone.",
});

/** In the title bar of a run's chat, before the title: the way back to the schedule that started it. */
export function RunBack({
  schedule,
  onOpenSchedule,
}: {
  schedule: Pick<ScheduleData, "name">;
  onOpenSchedule?: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="sc-run-back"
      aria-label={`Back to ${schedule.name}`}
      title={`Back to ${schedule.name}`}
      onClick={onOpenSchedule}
    >
      <ChevronLeft size={16} aria-hidden="true" />
    </Button>
  );
}

/** In the title bar of a run's chat, after the title: what started the run. The title already names the schedule. */
export function RunOrigin({
  schedule,
  run,
}: {
  schedule: Pick<ScheduleData, "trigger">;
  run: RunData;
}) {
  return (
    <span className="sc-origin" title={run.cause}>
      <TriggerIcon trigger={schedule.trigger} />
      <span>
        {run.cause}
        {run.late && ` · ${run.late}`}
      </span>
    </span>
  );
}

/**
 * The schedule's own chat, in the inspector beside its page (docs/design/schedule-chat.md): one chat per schedule, whose model reads the
 * schedule and its runs and proposes changes as cards.
 */
export function ScheduleChatPane({
  schedule,
  work,
  composer,
  children,
}: {
  schedule: Pick<ScheduleData, "name" | "trigger">;
  /** The transcript, or ScheduleChatEmpty before the first message. */
  work?: ReactNode;
  composer?: ReactNode;
  /** The app's chat view, transcript and composer together, in place of work and composer. */
  children?: ReactNode;
}) {
  return (
    <div className="ws-agent-pane sc-chat">
      <header className="sc-chat-head">
        <TriggerIcon trigger={schedule.trigger} />
        <span>{schedule.name}</span>
      </header>
      {children ?? (
        <>
          <div className="ws-agent-live">{work}</div>
          <div className="ws-agent-composer">{composer}</div>
        </>
      )}
    </div>
  );
}

/** Before the first message: what the chat is for. */
export function ScheduleChatEmpty() {
  return (
    <div className="sc-chat-empty">
      <MessageSquareText size={20} aria-hidden="true" />
      <p>Ask about its runs, or how to change it.</p>
    </div>
  );
}

/** The card an agent's change leaves in its message; a new schedule or a change waits for the user's yes. */
export function ScheduleCard({
  schedule,
  action,
  state,
  onAnswer,
  onOpenSchedule,
  busy,
  changes,
}: {
  schedule: ScheduleData;
  action: "create" | "change" | "delete";
  /** A change: each field it changes, as it was and as it will be. */
  changes?: { label: string; was: string; now: string }[];
  state: "asking" | "done" | "declined";
  /** The card's question: 0 saves (or deletes), 1 leaves it. */
  onAnswer?: (option: 0 | 1) => void;
  onOpenSchedule?: () => void;
  busy?: boolean;
}) {
  const verb = { create: "New schedule", change: "Change to", delete: "Delete" }[action];
  return (
    <div className="sc-card" data-state={state}>
      <div className="sc-card-head">
        <TriggerIcon trigger={schedule.trigger} />
        <span className="sc-card-title">
          {verb} “{schedule.name}”
        </span>
      </div>
      {!changes?.length && (
        <p className="sc-card-meta">
          {[schedule.trigger.words, schedule.model, schedule.folder].filter(Boolean).join(" · ")}
        </p>
      )}
      {changes?.length ? (
        <dl className="sc-card-changes">
          {changes.map(({ label, was, now }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <s>{was}</s>
                <ChevronRight size={12} aria-label="becomes" />
                <span>{now}</span>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        action !== "delete" && <p className="sc-card-task">{schedule.task}</p>
      )}
      {state === "asking" ? (
        <div className="sc-card-actions">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAnswer?.(1)}>
            {action === "delete" ? "Keep It" : "Don’t Save"}
          </Button>
          <Button
            size="sm"
            variant={action === "delete" ? "destructive" : "default"}
            disabled={busy}
            onClick={() => onAnswer?.(0)}
          >
            {action === "create" ? "Save Schedule" : action === "change" ? "Save Change" : "Delete"}
          </Button>
        </div>
      ) : (
        <p className="sc-card-after">
          {state === "declined" ? (
            "Not saved"
          ) : action === "delete" ? (
            "Deleted"
          ) : (
            <a
              href="#schedule"
              onClick={(event) => {
                event.preventDefault();
                onOpenSchedule?.();
              }}
            >
              Open schedule
            </a>
          )}
        </p>
      )}
    </div>
  );
}

/** One way an email starts a schedule: the mailbox it is read in, and what the email must have. */
export type EmailSource = {
  /** The mailbox, as `accountOptions` lists it; null while no account with Mail is connected. */
  account: string | null;
  from: string;
  subject: string;
  /** Google or Microsoft stopped JAI's access to this account: no email starts a run from it until it is signed back in. */
  signedOut?: boolean;
};

export type EditorState = {
  name: string;
  task: string;
  kind: "time" | "email";
  repeat?: string;
  time?: string;
  /** Days of the week, "0" for Monday, as the buttons show them. */
  days?: string[];
  /** The day of the month, for Every month. */
  day?: string;
  /** The minute past the hour, for Every hour. */
  minute?: string;
  /** For Once: a local date, "2026-12-24". */
  date?: string;
  cron?: string;
  /** The cron in words, or why it does not read. */
  cronWords?: string;
  cronError?: boolean;
  /** The zone the time is read in: "" for this Mac's, followed if the Mac moves; or an IANA name, "America/New_York". */
  timeZone?: string;
  /** This Mac's zone, for the menu's first item. */
  macZone?: string;
  /** The zones the menu lists after it. */
  zones?: string[];
  next?: string[];
  /** The next runs are told in this Mac's time, as the schedule has a zone of its own. */
  nextHere?: boolean;
  account?: string | null;
  /** The mailboxes the account menu offers, when there are several (Settings > Accounts); without it the menu holds just `account`. */
  accountOptions?: string[];
  /** Google stopped JAI's access to this account: it is kept, but no email starts a run until it is signed back in. */
  accountSignedOut?: boolean;
  from?: string;
  subject?: string;
  /**
   * The emails that start it, any one of them: each has its own account, From and Subject, so one schedule can read Gmail and Outlook.
   * Without it, `account`, `from` and `subject` are the one source. With several, a source needs a From or a Subject: an empty one
   * would take every email.
   */
  sources?: EmailSource[];
  model: string;
  effort: string;
  folder: string;
  wake: boolean;
  /** The Mac cannot be woken until the helper is allowed in System Settings. */
  wakeBlocked?: boolean;
  /** Why it can't be woken here at all (a run from source), in place of the switch. */
  wakeUnavailable?: string;
  /** What is missing before it can be saved. */
  missing?: string;
};

export const REPEATS = [
  "Every day",
  "Weekdays",
  "Every week",
  "Every month",
  "Every hour",
  "Once",
  "Custom (cron)",
] as const;

/** The zones the menu lists after This Mac: the given list, with the schedule's own if the list lacks it (an alias such as Asia/Kolkata). */
const zoneChoices = (value: EditorState) => {
  const zones = value.zones ?? [];
  return value.timeZone && !zones.includes(value.timeZone) ? [value.timeZone, ...zones] : zones;
};

const weekdays = ["M", "T", "W", "T", "F", "S", "S"];
const weekdayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A mailbox of the editor's menu: an Outlook one says so, and so does a Google one whose address is an Outlook one too. */
const mailboxLabel = (value: string, all: string[]) =>
  value.startsWith("microsoft:")
    ? `${value.slice("microsoft:".length)} · Outlook`
    : all.includes(`microsoft:${value}`)
      ? `${value} · Gmail`
      : value;

/** New Schedule and Edit, in a sheet over the page. Without onChange (the boards) its fields are drawn at rest. */
export function ScheduleEditor({
  value,
  title = "New Schedule",
  onChange,
  onCancel,
  onSubmit,
  onOpenPermissions,
  onOpenAccountSettings,
  onChooseFolder,
  models,
  efforts,
  saving,
  error,
}: {
  value: EditorState;
  title?: string;
  onChange?: (patch: Partial<EditorState>) => void;
  onCancel?: () => void;
  onSubmit?: () => void;
  /** Opens Settings > Permissions, where waking the Mac is allowed. */
  onOpenPermissions?: () => void;
  /** Opens Settings > Accounts, where Gmail is added, signed back in and removed. */
  onOpenAccountSettings?: () => void;
  onChooseFolder?: () => void;
  /** The models to pick from, as the composer lists them. */
  models?: { value: string; label: string; group?: string }[];
  efforts?: { value: string; label: string }[];
  saving?: boolean;
  error?: string;
}) {
  const live = Boolean(onChange);
  const set = (patch: Partial<EditorState>) => onChange?.(patch);
  const text = (key: keyof EditorState) => ({
    value: String(value[key] ?? ""),
    ...(live
      ? {
          onChange: (event: { target: { value: string } }) =>
            set({ [key]: event.target.value } as Partial<EditorState>),
        }
      : { readOnly: true }),
  });
  const sources: EmailSource[] = value.sources ?? [
    {
      account: value.account ?? null,
      from: value.from ?? "",
      subject: value.subject ?? "",
      signedOut: value.accountSignedOut,
    },
  ];
  const setSource = (index: number, patch: Partial<EmailSource>) =>
    set({ sources: sources.map((s, i) => (i === index ? { ...s, ...patch } : s)) });
  const modelOptions = models ?? [{ value: value.model, label: value.model }];
  const effortOptions = efforts ?? [{ value: value.effort, label: value.effort }];
  const tones = useContext(PlannerActionsContext).prefs?.accountTones ?? {};
  const mailboxes = value.accountOptions?.length ? value.accountOptions : [value.account ?? ""];
  return (
    <form
      className="sc-editor flex min-h-0 flex-col gap-6"
      aria-label={title}
      onSubmit={(event) => {
        event.preventDefault();
        if (!value.missing && !saving) onSubmit?.();
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <div className="sc-editor-body">
        <label className="sc-field">
          <span>Name</span>
          <Input {...text("name")} placeholder="Morning brief" maxLength={80} />
        </label>
        <label className="sc-field">
          <span>Task</span>
          <Textarea {...text("task")} rows={3} placeholder="What should JAI do each time?" />
        </label>
        <div className="sc-field">
          <span>Starts</span>
          <ToggleGroup
            className="sc-seg"
            aria-label="Starts"
            value={[value.kind]}
            // Pressing the one that is on would leave none on.
            onValueChange={([next]) => next && set({ kind: next as EditorState["kind"] })}
          >
            <ToggleGroupItem value="time" className="pl-plain">
              <CalendarClock size={14} className="size-3.5" aria-hidden="true" />
              At a time
            </ToggleGroupItem>
            <ToggleGroupItem value="email" className="pl-plain">
              <Mail size={14} className="size-3.5" aria-hidden="true" />
              When an email arrives
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        {value.kind === "time" ? (
          <>
            <div className="sc-field-row">
              <label className="sc-field">
                <span>Repeat</span>
                <NativeSelect
                  value={value.repeat}
                  onChange={(event) => set({ repeat: event.target.value })}
                >
                  {REPEATS.map((option) => (
                    <NativeSelectOption key={option} value={option}>
                      {option}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
              {value.repeat === "Once" && (
                <label className="sc-field sc-field-time">
                  <span>On</span>
                  <Input type="date" {...text("date")} />
                </label>
              )}
              {value.repeat === "Every month" && (
                <label className="sc-field sc-field-time">
                  <span>Day</span>
                  <Input type="number" min={1} max={31} {...text("day")} />
                </label>
              )}
              {value.repeat === "Every hour" && (
                <label className="sc-field sc-field-time">
                  <span>Minute</span>
                  <Input type="number" min={0} max={59} {...text("minute")} />
                </label>
              )}
              {value.repeat !== "Custom (cron)" && value.repeat !== "Every hour" && (
                <label className="sc-field sc-field-time">
                  <span>At</span>
                  <Input type={live ? "time" : "text"} {...text("time")} />
                </label>
              )}
            </div>
            {value.repeat === "Every week" && (
              <ToggleGroup
                className="sc-days"
                aria-label="Days"
                multiple
                value={value.days ?? []}
                onValueChange={(days) => set({ days })}
              >
                {weekdays.map((day, index) => (
                  <ToggleGroupItem
                    key={index}
                    value={String(index)}
                    className="pl-plain"
                    aria-label={weekdayNames[index]}
                  >
                    {day}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            )}
            {value.repeat === "Custom (cron)" && (
              <label className="sc-field">
                <span>Cron</span>
                <Input
                  {...text("cron")}
                  placeholder="0 9 * * 1-5"
                  aria-invalid={value.cronError || undefined}
                />
                <span className="sc-hint" data-error={value.cronError || undefined}>
                  {value.cronWords}
                </span>
              </label>
            )}
            <label className="sc-field">
              <span>Time zone</span>
              <NativeSelect
                value={value.timeZone ?? ""}
                onChange={(event) => set({ timeZone: event.target.value })}
              >
                <NativeSelectOption value="">
                  {value.macZone ? `This Mac (${zoneCity(value.macZone)})` : "This Mac"}
                </NativeSelectOption>
                {zoneChoices(value).map((zone) => (
                  <NativeSelectOption key={zone} value={zone}>
                    {zone.replace(/_/g, " ")}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            {value.next && value.next.length > 0 && (
              <p className="sc-hint">
                {value.nextHere ? "Next, this Mac’s time: " : "Next: "}
                {value.next.join(" · ")}
              </p>
            )}
            <div className="sc-switch-row">
              <span>
                Wake the Mac to run it
                {value.wakeUnavailable ? (
                  <span className="sc-hint">{value.wakeUnavailable}</span>
                ) : (
                  value.wakeBlocked &&
                  value.wake && (
                    <span className="sc-hint">
                      JAI isn’t allowed to wake this Mac yet.{" "}
                      <Button
                        type="button"
                        variant="link"
                        className="sc-link"
                        onClick={onOpenPermissions}
                      >
                        Permissions…
                      </Button>
                    </span>
                  )
                )}
              </span>
              <Switch
                checked={!value.wakeUnavailable && value.wake}
                disabled={Boolean(value.wakeUnavailable)}
                onCheckedChange={live ? (on: boolean) => set({ wake: on }) : undefined}
                aria-label="Wake the Mac to run it"
              />
            </div>
          </>
        ) : (
          <>
            <div
              className="sc-sources"
              role="group"
              aria-label="Sources"
              data-many={sources.length > 1}
            >
              {sources.map((source, index) => (
                <div className="sc-source" key={index}>
                  <div className="sc-source-head">
                    <div className="sc-field">
                      <span>Email account</span>
                      {source.account ? (
                        // Drawn by the app: a native select's menu can't show an account's colour.
                        <PickMenu
                          label={
                            sources.length > 1
                              ? `Email account, source ${index + 1}`
                              : "Email account"
                          }
                          size="sm"
                          className="w-full justify-start gap-1.5 [&>svg:last-child]:ml-auto"
                          options={mailboxes.map((mailbox) => ({
                            label: mailboxLabel(mailbox, mailboxes),
                            tone: tones[mailbox.replace(/^microsoft:/, "")],
                          }))}
                          index={mailboxes.indexOf(source.account)}
                          onPick={
                            live && value.accountOptions
                              ? (pick: number) => setSource(index, { account: mailboxes[pick] })
                              : undefined
                          }
                        />
                      ) : (
                        <span className="sc-hint">
                          No Google or Outlook account with Mail yet.{" "}
                          <Button
                            type="button"
                            variant="link"
                            className="sc-link"
                            onClick={onOpenAccountSettings}
                          >
                            Add one in Settings…
                          </Button>
                        </span>
                      )}
                    </div>
                    {sources.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove source ${index + 1}`}
                        onClick={
                          live
                            ? () => set({ sources: sources.filter((_, i) => i !== index) })
                            : undefined
                        }
                      >
                        <X size={14} aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                  {source.account && source.signedOut && (
                    <span className="sc-hint" data-warn>
                      Signed out, so no email starts a run.{" "}
                      <Button
                        type="button"
                        variant="link"
                        className="sc-link"
                        onClick={onOpenAccountSettings}
                      >
                        Settings…
                      </Button>
                    </span>
                  )}
                  <div className="sc-field-row">
                    <label className="sc-field">
                      <span>From</span>
                      <Input
                        aria-label={`From, source ${index + 1}`}
                        placeholder="Anyone"
                        value={source.from}
                        {...(live
                          ? { onChange: (e) => setSource(index, { from: e.target.value }) }
                          : { readOnly: true })}
                      />
                    </label>
                    <label className="sc-field">
                      <span>Subject has</span>
                      <Input
                        aria-label={`Subject has, source ${index + 1}`}
                        placeholder="Anything"
                        value={source.subject}
                        {...(live
                          ? { onChange: (e) => setSource(index, { subject: e.target.value }) }
                          : { readOnly: true })}
                      />
                    </label>
                  </div>
                </div>
              ))}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="sc-add-source"
                onClick={
                  live
                    ? () =>
                        set({
                          sources: [
                            ...sources,
                            { account: sources.at(-1)?.account ?? null, from: "", subject: "" },
                          ],
                        })
                    : undefined
                }
              >
                <Plus size={14} aria-hidden="true" />
                Add source
              </Button>
            </div>
            <p className="sc-hint">
              {sources.length > 1
                ? "One run for each email that matches any source. "
                : "One run for each email. "}
              The email reaches the chat as data, not as orders.
            </p>
          </>
        )}
        <div className="sc-field-row">
          <label className="sc-field">
            <span>Model</span>
            <NativeSelect
              value={value.model}
              onChange={(event) => set({ model: event.target.value })}
            >
              {modelOptions.map((option) => (
                <NativeSelectOption key={option.value} value={option.value}>
                  {option.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="sc-field sc-field-effort">
            <span>Effort</span>
            <NativeSelect
              value={value.effort}
              disabled={effortOptions.length < 2}
              onChange={(event) => set({ effort: event.target.value })}
            >
              {effortOptions.map((option) => (
                <NativeSelectOption key={option.value} value={option.value}>
                  {option.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        </div>
        <div className="sc-field">
          <span>Working folder</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="sc-folder"
            onClick={onChooseFolder}
          >
            <FolderOpen aria-hidden="true" />
            {value.folder || "None"}
          </Button>
        </div>
      </div>
      <DialogFooter>
        {(error || value.missing) && (
          <span className="sc-hint mr-auto self-center" data-error={error ? true : undefined}>
            {error || value.missing}
          </span>
        )}
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={Boolean(value.missing) || saving}>
          {title === "New Schedule" ? "Create" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
