import * as React from "react";
import { LoaderCircle, ShieldAlert } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { whenText } from "./SchedulesHost";

/**
 * Settings > Permissions (docs/design/settings-permissions.md). The pieces (`PermissionRow`, `Action`, `Steps`, `Warn`, `Ask`, `Failed`,
 * the words) are drawn by both the Settings dialog and the design boards (PermissionsPreview.tsx), so that the two cannot drift;
 * `PermissionsSettings` is the section itself, which asks the main process (permissions.ts) and keeps no answer it was not given:
 * a row's status is what macOS said when the section opened or the window came back to the front, never a guess.
 */

export const PERMISSION_IDS = [
  "fullDisk",
  "microphone",
  "screen",
  "accessibility",
  "automation",
  "localNetwork",
  "reminders",
] as const;
export type PermissionId = (typeof PERMISSION_IDS)[number];
/** What the main process says of a row (permissions.ts `StatusCode`): a code, never text. */
export type StatusCode =
  | "on"
  | "off"
  | "not-determined"
  | "denied"
  | "restricted"
  | "per-app"
  | "unknown";
export type PermissionsAPI = {
  status(): Promise<Record<PermissionId, StatusCode>>;
  request(id: PermissionId): Promise<"answered" | "granted" | "alert" | "opened" | "failed">;
  revoke(id: PermissionId): Promise<"reset" | "opened" | "refused" | "failed">;
  open(id: PermissionId): Promise<"opened" | "failed">;
  reopen(): Promise<"ok" | "failed">;
};
/** The chats and agents with work running, which a reopen would stop. */
export type Working = { chats: number; agents: number };

/* ---------- The words ---------- */

export const COPY: Record<PermissionId, { title: string; hint: string; pane: string }> = {
  fullDisk: {
    title: "Full Disk Access",
    hint: "Lets agents’ commands read Mail, Messages and Safari data.",
    pane: "Full Disk Access",
  },
  microphone: {
    title: "Microphone",
    hint: "Lets agents’ commands record sound.",
    pane: "Microphone",
  },
  screen: {
    title: "Screen Recording",
    hint: "Lets JAI and agents’ commands see the screen.",
    pane: "Screen & System Audio Recording",
  },
  accessibility: {
    title: "Device Control and Data Access",
    hint: "Lets agents’ commands click, type and read in any app.",
    pane: "Device Control and Data Access",
  },
  automation: {
    title: "Automation",
    hint: "Lets agents’ commands send orders to one app at a time.",
    pane: "Automation",
  },
  localNetwork: {
    title: "Local Network",
    hint: "Lets agents’ commands reach devices on your network, such as a Mac, a printer or a Surface.",
    pane: "Local Network",
  },
  reminders: {
    title: "Reminders",
    hint: "Your agents’ commands can read and change them.",
    pane: "Reminders",
  },
};
export const INTRO = "macOS gives JAI’s permissions to the commands its agents run.";
export const OTHER_APPS = "Working with other apps";
export const WAITING = "Waiting for you in System Settings";
export const PER_APP = "Set for each app";
export const SET_IN_SETTINGS = "Set in System Settings";

/** What the person does in System Settings to turn a permission on. */
export const grantSteps: Record<PermissionId, string[]> = {
  fullDisk: [
    "Choose Privacy & Security, then Full Disk Access.",
    "Turn on JAI. Not listed? Add it with +. Already on? Remove it with −, then add it.",
    "Come back here.",
  ],
  microphone: ["Choose Privacy & Security, then Microphone.", "Turn on JAI.", "Come back here."],
  screen: [
    "Choose Privacy & Security, then Screen & System Audio Recording.",
    "Turn on JAI. Not in the list? Add it with +.",
    "Come back here.",
  ],
  accessibility: [
    "In the macOS alert, choose Open System Settings.",
    "Turn on JAI under Device Control and Data Access.",
    "Come back here.",
  ],
  automation: [
    "Choose Privacy & Security, then Automation.",
    "Turn apps on or off under JAI.",
    "Come back here.",
  ],
  localNetwork: [
    "Choose Privacy & Security, then Local Network.",
    "Turn on JAI. Not listed? Run the command again: macOS asks the first time, and lists JAI then.",
    "Come back here.",
  ],
  reminders: ["Choose Privacy & Security, then Reminders.", "Turn on JAI.", "Come back here."],
};
/** … and to turn one off. */
export const revokeSteps = (id: PermissionId) => [
  `Choose Privacy & Security, then ${COPY[id].pane}.`,
  "Turn off JAI, or remove it with −.",
  "Come back here.",
];
/** What revoking costs, said before System Settings opens (Full Disk Access, Screen Recording, Device Control and Data Access). */
export const revokeAsk: Partial<Record<PermissionId, string>> = {
  fullDisk:
    "Agents’ commands lose Mail, Messages and Safari data. Turn JAI off in System Settings.",
  screen: "Agents’ commands stop seeing the screen. Turn JAI off in System Settings.",
  accessibility: "Agents’ commands stop controlling other apps. Turn JAI off in System Settings.",
  reminders: "JAI and agents’ commands lose your reminders. Turn JAI off in System Settings.",
};
export const openFailed = (id: PermissionId) =>
  `System Settings didn’t open. Open it yourself, then Privacy & Security, then ${COPY[id].pane}.`;
export const REVOKE_FAILED = "macOS didn’t revoke it. Turn JAI off in System Settings.";
export const REOPEN_FAILED = "JAI didn’t reopen. Quit it and open it again.";
export const STALE_ENTRY =
  "Already on in System Settings? The entry may be from an older build. Remove JAI with −, then add it with +.";

/** What a reopen stops, in words: nothing about agents when none are at work. */
export function reopenWarning({ chats, agents }: Working): string {
  const parts = [
    ...(chats ? [`${chats} ${chats === 1 ? "chat" : "chats"}`] : []),
    ...(agents ? [`${agents} ${agents === 1 ? "agent" : "agents"}`] : []),
  ];
  return parts.length
    ? `Reopening stops the ${parts.join(" and ")} at work.`
    : "JAI closes and opens again.";
}

/**
 * Chats and agents with work running: the chats from their summaries, which hold no agents, and the agents from each chat's list.
 */
export function countWork(
  summaries: readonly { status?: string }[],
  agents: readonly { workState?: string | null }[],
): Working {
  return {
    chats: summaries.filter((chat) => chat.status === "running").length,
    agents: agents.filter((agent) => agent.workState === "working").length,
  };
}

/* ---------- The parts, drawn by the dialog and by the boards ---------- */

export type Tone = "on" | "off" | "wait" | "warn";
const dots: Record<Exclude<Tone, "wait">, string> = {
  on: "size-1.5 shrink-0 rounded-full bg-emerald-500",
  off: "size-1.5 shrink-0 rounded-full bg-muted-foreground/50",
  warn: "perm-dot-warn size-1.5 shrink-0 rounded-full",
};

/**
 * A button of a row. A label ending in … goes to System Settings or asks first; one without acts at once. `look` is for the boards.
 * `onlyLabel`: the button's own words are its name (Cancel, Reopen JAI…), not the label and the row's title.
 */
export function Action({
  label,
  title,
  disabled,
  look,
  variant = "outline",
  onlyLabel = false,
  onClick,
  buttonRef,
}: {
  label: string;
  title: string;
  disabled?: boolean;
  look?: "hover" | "focus" | "pressed";
  variant?: "outline" | "ghost";
  onlyLabel?: boolean;
  onClick?: () => void;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      ref={buttonRef}
      size="sm"
      variant={variant}
      className="perm-button"
      disabled={disabled}
      data-preview={look}
      aria-label={onlyLabel ? undefined : `${label.replace("…", "")} ${title}`}
      onClick={onClick}
    >
      {label}
    </Button>
  );
}

export type RowProps = {
  title: string;
  hint: string;
  tone: Tone;
  status: string;
  /** The row's button. */
  action?: string;
  disabled?: boolean;
  look?: "hover" | "focus" | "pressed";
  children?: React.ReactNode;
  onAction?: () => void;
  buttonRef?: React.Ref<HTMLButtonElement>;
  rowRef?: React.Ref<HTMLDivElement>;
};

/**
 * One permission: title, status (read out politely when it changes, with the title, since the status alone says nothing to someone who
 * hears it), a line of what it is for, one button, and whatever the row has to say under them.
 */
export function PermissionRow({
  title,
  hint,
  tone,
  status,
  action,
  disabled,
  look,
  children,
  onAction,
  buttonRef,
  rowRef,
}: RowProps) {
  return (
    <div ref={rowRef} className="py-2.5" data-permission={title}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{title}</h3>
          <p
            className="mt-0.5 flex items-center gap-x-1.5 text-xs text-muted-foreground"
            role="status"
          >
            {tone === "wait" ? (
              <LoaderCircle size={12} className="shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <span className={dots[tone]} aria-hidden="true" />
            )}
            <span className="sr-only">{title}, </span>
            <span>{status}</span>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
        </div>
        {action && (
          <Action
            label={action}
            title={title}
            disabled={disabled}
            look={look}
            onClick={onAction}
            buttonRef={buttonRef}
          />
        )}
      </div>
      {children}
    </div>
  );
}

/* ---------- For schedules: what JAI itself needs to run them (docs/design/settings-permissions.md, Schedules) ---------- */

export const FOR_SCHEDULES = "For schedules";
export const SCHEDULE_COPY = {
  wake: {
    title: "Wake the Mac",
    hint: "Automatic wake is planned for a future release. Schedules run while the Mac is awake.",
  },
  login: {
    title: "Open at Login",
    hint: "Opens JAI in the background when you log in, so schedules run.",
  },
} as const;
/** In System Settings, Login Items & Extensions opens by itself: what the person does there. */
export const wakeSteps = [
  "Under Allow in the Background, turn on JAI.",
  "If macOS asks, enter your Mac password.",
  "Come back here.",
];
export const loginSteps = ["Under Open at Login, add JAI with +.", "Come back here."];
export const WAKE_NEEDS_APPROVAL = "Needs your approval";
export const WAKE_UNAVAILABLE = "Not in this build";
export const WAKE_OFF_ASK =
  "Schedules set to wake the Mac run when it’s next awake instead. Turning it on again needs System Settings.";
export const WAKE_STILL_OFF =
  "Not under Allow in the Background? Choose Approve… again, and JAI lists it.";
export const WAKE_FAILED = "macOS didn’t list the wake helper. Quit JAI, open it, and try again.";
export const LOGIN_OFF_IN_SETTINGS = "Off in System Settings";
export const LOGIN_OFF_WARNING = "Schedules don’t run until you open JAI.";
export const WAKE_OFF_FAILED = "macOS didn’t turn it off. Try again.";
export const LOGIN_FAILED = "macOS didn’t change it. Try again.";
export const LOGIN_ITEMS_OPEN_FAILED =
  "System Settings didn’t open. Open it yourself, then General, then Login Items & Extensions.";
/** The status of an On wake helper, with when it next wakes the Mac, or that nothing asks it to. */
export const wakeOnStatus = (next?: string) =>
  next ? `On · next wake ${next}` : "On · no wakes set";

/** The Permissions section's layout: a line on whose permissions these are, rows in groups. `schedules`: JAI's own, for schedules. */
export function PermissionsLayout({
  main,
  other,
  schedules,
}: {
  main: React.ReactNode;
  other: React.ReactNode;
  schedules?: React.ReactNode;
}) {
  return (
    <>
      <p className="py-1 text-xs text-muted-foreground">{INTRO}</p>
      {main}
      <h3 className="pt-3 pb-1 text-xs font-medium text-muted-foreground">{OTHER_APPS}</h3>
      {other}
      {schedules && (
        <>
          <h3 className="pt-3 pb-1 text-xs font-medium text-muted-foreground">{FOR_SCHEDULES}</h3>
          {schedules}
        </>
      )}
    </>
  );
}

/** What the person does in System Settings while the row waits. */
export function Steps({ items }: { items: string[] }) {
  return (
    <ol className="br-steps perm-below text-xs">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ol>
  );
}

export function Warn({ children }: { children: React.ReactNode }) {
  return (
    <div className="br-warn perm-below">
      <ShieldAlert size={14} aria-hidden="true" />
      <div className="grid flex-1 gap-1">{children}</div>
    </div>
  );
}

/** The question and the button that reopens JAI, which a grant or a revoke may need before it shows. */
export function ReopenQuestion({
  question,
  onReopen,
}: {
  question: string;
  onReopen?: () => void;
}) {
  return (
    <span className="flex items-center justify-between gap-3 self-stretch">
      {question}
      <Action label="Reopen JAI…" title="" onlyLabel onClick={onReopen} />
    </span>
  );
}

/** Under a row that came back from System Settings and did not change: what may be the reason. */
export function BackWarning({
  id,
  goal,
  onReopen,
}: {
  id: PermissionId;
  goal: "grant" | "revoke";
  onReopen?: () => void;
}) {
  if (goal === "revoke")
    return (
      <Warn>
        <ReopenQuestion question="Turned it off?" onReopen={onReopen} />
      </Warn>
    );
  if (id === "fullDisk")
    return (
      <Warn>
        <span>{STALE_ENTRY}</span>
        <ReopenQuestion question="Just turned it on?" onReopen={onReopen} />
      </Warn>
    );
  return (
    <Warn>
      <ReopenQuestion question="Turned it on?" onReopen={onReopen} />
    </Warn>
  );
}

/**
 * Asked in place, where going on loses something that takes more than one click to get back, or stops work: a revoke that is a trip to
 * System Settings, a reopen. `focusCancel`: the keyboard goes to Cancel when it appears (the live section; never the boards).
 */
export function Ask({
  label,
  text,
  confirm,
  onCancel,
  onConfirm,
  focusCancel = false,
  busy = false,
}: {
  label: string;
  text: string;
  confirm: string;
  onCancel?: () => void;
  onConfirm?: () => void;
  focusCancel?: boolean;
  /** It was confirmed and is being done: neither button does anything more. */
  busy?: boolean;
}) {
  const cancel = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (focusCancel) cancel.current?.focus();
  }, [focusCancel]);
  return (
    <div className="provider-prompt perm-ask" role="group" aria-label={label}>
      <p>{text}</p>
      <Action
        label="Cancel"
        title=""
        variant="ghost"
        onlyLabel
        disabled={busy}
        onClick={onCancel}
        buttonRef={cancel}
      />
      <Action label={confirm} title="" onlyLabel disabled={busy} onClick={onConfirm} />
    </div>
  );
}

export function Failed({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="perm-failed mt-2 text-xs">
      {children}
    </p>
  );
}

/* ---------- What a row shows ---------- */

type Goal = "grant" | "revoke";
/** What a row is doing besides showing the status macOS gave. */
type Local =
  | { kind: "idle" }
  /** macOS is asking (the Microphone prompt). */
  | { kind: "asking" }
  /** `tccutil` is resetting Microphone. */
  | { kind: "revoking" }
  /** Revoke asks first; `back`: it came from "Still on". */
  | { kind: "confirm-revoke"; back: boolean }
  /** System Settings is open and the row waits for the window to come back; `after`: the number of the last read begun before. */
  | { kind: "waiting"; goal: Goal; after: number }
  /** Back from System Settings and the status is not what was asked for. */
  | { kind: "back"; goal: Goal }
  /** Reopen asks first. */
  | { kind: "confirm-reopen"; goal: Goal }
  /** Reopen was confirmed: JAI is closing. */
  | { kind: "reopening"; goal: Goal };
const IDLE: Local = { kind: "idle" };

type Intent = "request" | "revoke" | "check" | "open";
type View = {
  tone: Tone;
  status: string;
  action?: string;
  disabled?: boolean;
  intent?: Intent;
  steps?: string[];
  warn?: Goal;
  ask?: "revoke" | "reopen";
  busy?: boolean;
};

/** Automation and Local Network are set in System Settings, one app or device at a time, and macOS tells JAI nothing of either. */
const hasNoStatus = (id: PermissionId) => id === "automation" || id === "localNetwork";
const requestLabel = (id: PermissionId) =>
  id === "microphone" || id === "reminders" ? "Request" : hasNoStatus(id) ? "Manage…" : "Request…";
const revokeLabel = (id: PermissionId) => (id === "microphone" ? "Revoke" : "Revoke…");

/** What a status code is for a row: a code the row cannot have (a Microphone `denied` for Screen Recording) is `unknown`. */
const VALID: Record<PermissionId, readonly StatusCode[]> = {
  fullDisk: ["on", "off", "unknown"],
  microphone: ["on", "not-determined", "denied", "restricted", "unknown"],
  screen: ["on", "off", "unknown"],
  accessibility: ["on", "off", "unknown"],
  automation: ["per-app"],
  localNetwork: ["per-app"],
  reminders: ["on", "not-determined", "denied", "restricted", "unknown"],
};
const ALL_UNKNOWN: Record<PermissionId, StatusCode> = {
  fullDisk: "unknown",
  microphone: "unknown",
  screen: "unknown",
  accessibility: "unknown",
  automation: "per-app",
  localNetwork: "per-app",
  reminders: "unknown",
};
function normalize(raw: unknown): Record<PermissionId, StatusCode> {
  const given = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return Object.fromEntries(
    PERMISSION_IDS.map((id) => {
      const code = given[id];
      return [
        id,
        hasNoStatus(id)
          ? "per-app"
          : (VALID[id] as readonly unknown[]).includes(code)
            ? (code as StatusCode)
            : "unknown",
      ];
    }),
  ) as Record<PermissionId, StatusCode>;
}

function idleView(id: PermissionId, code: StatusCode | undefined): View {
  if (code === undefined)
    return { tone: "wait", status: "Checking…", action: requestLabel(id), disabled: true };
  if (hasNoStatus(id))
    return {
      tone: "off",
      status: id === "automation" ? PER_APP : SET_IN_SETTINGS,
      action: "Manage…",
      intent: "request",
    };
  switch (code) {
    case "on":
      return { tone: "on", status: "On", action: revokeLabel(id), intent: "revoke" };
    case "off":
      return { tone: "off", status: "Off", action: "Request…", intent: "request" };
    case "not-determined":
      return { tone: "off", status: "Not asked", action: "Request", intent: "request" };
    case "denied":
      // macOS asks about Reminders once: after that it is changed in System Settings.
      return id === "reminders"
        ? { tone: "off", status: "Off", action: "Manage…", intent: "request" }
        : { tone: "off", status: "Denied", action: "Request…", intent: "request" };
    case "restricted":
      return { tone: "off", status: "Restricted on this Mac" };
    default:
      return { tone: "off", status: "Couldn’t check", action: "Check Again", intent: "check" };
  }
}
const backView = (id: PermissionId, goal: Goal): View =>
  goal === "grant"
    ? { tone: "warn", status: "Still off", action: "Request…", intent: "request", warn: goal }
    : { tone: "warn", status: "Still on", action: revokeLabel(id), intent: "revoke", warn: goal };

function viewOf(id: PermissionId, code: StatusCode | undefined, local: Local): View {
  switch (local.kind) {
    case "asking":
      return {
        tone: "wait",
        status: "Waiting for your answer to macOS",
        action: "Request",
        disabled: true,
      };
    case "revoking":
      return { tone: "wait", status: "Revoking…", action: "Revoke", disabled: true };
    case "waiting":
      return {
        tone: "wait",
        status: WAITING,
        action: "Open Again",
        intent: "open",
        steps: local.goal === "grant" ? grantSteps[id] : revokeSteps(id),
      };
    case "back":
      return backView(id, local.goal);
    case "confirm-reopen":
    case "reopening":
      return {
        ...backView(id, local.goal),
        warn: undefined,
        disabled: true,
        ask: "reopen",
        busy: local.kind === "reopening",
      };
    case "confirm-revoke":
      return {
        ...(local.back ? backView(id, "revoke") : idleView(id, "on")),
        warn: undefined,
        disabled: true,
        ask: "revoke",
      };
    default:
      return idleView(id, code);
  }
}

/**
 * What a row is after a read of its status that began after the row started waiting (or when it was already back): a grant that shows
 * On, or a revoke that no longer does, is done; one that is not is what the row says ("Still off", "Still on"); a status that could not
 * be read ends the wait. Automation and Local Network have no status, so a row that waited for one is just done. A revoke that is asked about and no longer
 * has anything to revoke is not asked about any more.
 */
function reconcile(id: PermissionId, local: Local, code: StatusCode): Local {
  if (local.kind === "confirm-revoke") return code === "on" ? local : IDLE;
  if (local.kind !== "waiting" && local.kind !== "back" && local.kind !== "confirm-reopen")
    return local;
  if (hasNoStatus(id) || code === "unknown") return IDLE;
  const done = local.goal === "grant" ? code === "on" : code !== "on";
  if (done) return IDLE;
  return local.kind === "waiting" ? { kind: "back", goal: local.goal } : local;
}

const noLocals = (): Record<PermissionId, Local> =>
  Object.fromEntries(PERMISSION_IDS.map((id) => [id, IDLE])) as Record<PermissionId, Local>;

/** A call to the main process that never throws: anything it rejects with is `failed`. */
async function attempt<Answer extends string>(
  call: () => Promise<Answer>,
): Promise<Answer | "failed"> {
  try {
    return await call();
  } catch {
    return "failed";
  }
}

/**
 * The keyboard of a row whose buttons come and go: after a click on one of them it goes back to the row's main button as soon as that is
 * enabled again, unless the person moved on meanwhile; so it does when the button that had it is gone. `kept` wraps a click.
 */
function useHeldFocus(action: string | undefined) {
  const button = React.useRef<HTMLButtonElement>(null);
  const row = React.useRef<HTMLDivElement>(null);
  const hold = React.useRef(false);
  // Looked at before the row is drawn again: a button that goes takes the keyboard with it, and says nothing.
  const within = React.useRef(false);
  within.current = Boolean(row.current?.contains(document.activeElement));
  React.useLayoutEffect(() => {
    const active = document.activeElement;
    if (within.current && (!active || active === document.body)) hold.current = true;
    if (!hold.current) return;
    const target = button.current;
    if (!action) hold.current = false;
    if (!target || target.disabled) return;
    hold.current = false;
    if (!active || active === document.body) target.focus();
  });
  const kept = (run: () => void) => () => {
    hold.current = true;
    run();
  };
  return { button, row, kept };
}

/**
 * One row of the section: the shared row with the buttons wired. A button that is disabled while something is asked loses the
 * keyboard in a browser; after a click on one of the row's buttons the row takes it back to its main button as soon as that is enabled
 * again, unless the person moved on to something else meanwhile. So it does when the button that had the keyboard is gone after a read.
 */
function LiveRow({
  id,
  view,
  failure,
  working,
  onAction,
  onCancelRevoke,
  onConfirmRevoke,
  onReopen,
  onCancelReopen,
  onConfirmReopen,
}: {
  id: PermissionId;
  view: View;
  failure: string | undefined;
  working: Working;
  onAction: (intent: Intent) => void;
  onCancelRevoke: () => void;
  onConfirmRevoke: () => void;
  onReopen: () => void;
  onCancelReopen: () => void;
  onConfirmReopen: () => void;
}) {
  const { button, row, kept } = useHeldFocus(view.action);
  const { title, hint } = COPY[id];
  return (
    <PermissionRow
      title={title}
      hint={hint}
      tone={view.tone}
      status={view.status}
      action={view.action}
      disabled={view.disabled}
      buttonRef={button}
      rowRef={row}
      onAction={kept(() => view.intent && onAction(view.intent))}
    >
      {view.steps && <Steps items={view.steps} />}
      {view.warn && <BackWarning id={id} goal={view.warn} onReopen={kept(onReopen)} />}
      {view.ask === "revoke" && (
        <Ask
          label={`Revoke ${title}`}
          text={revokeAsk[id] ?? ""}
          confirm="Open System Settings"
          onCancel={kept(onCancelRevoke)}
          onConfirm={kept(onConfirmRevoke)}
          focusCancel
        />
      )}
      {view.ask === "reopen" && (
        <Ask
          label="Reopen JAI"
          text={reopenWarning(working)}
          confirm="Reopen JAI"
          onCancel={kept(onCancelReopen)}
          onConfirm={kept(onConfirmReopen)}
          focusCancel
          busy={view.busy}
        />
      )}
      {failure && <Failed>{failure}</Failed>}
    </PermissionRow>
  );
}

/* ---------- For schedules, live ---------- */

/** The wake helper as the main process reads it (schedules-host.ts `WakeAnswer`). */
export type WakeAnswer = { state: string; reason?: string; next?: string; failed?: boolean };
/** The login item (schedules-host.ts `LoginStatus`). */
export type LoginAnswer = {
  state: "unavailable" | "on" | "off" | "requires-approval";
  schedulesOn: boolean;
};
export type ScheduleAccessAPI = {
  wakeStatus(): Promise<WakeAnswer>;
  /** Registers the helper, and opens Login Items when macOS waits for the person. */
  allowWake(): Promise<WakeAnswer>;
  /** Cancels JAI's wakes and removes the helper. */
  wakeOff(): Promise<WakeAnswer>;
  openLoginItems(): Promise<{ ok: boolean; reason?: string }>;
  loginItem(): Promise<LoginAnswer>;
  setLoginItem(open: boolean): Promise<LoginAnswer>;
};

type WakeLocal = "idle" | "allowing" | "waiting" | "back" | "confirm-off" | "turning-off";
type LoginLocal = "idle" | "busy" | "waiting";
type WakeIntent = "allow" | "open" | "off" | "check";
type LoginIntent = "on" | "off" | "open";
type RowView<Intent> = {
  tone: Tone;
  status: string;
  action?: string;
  disabled?: boolean;
  intent?: Intent;
  steps?: string[];
  warn?: string;
  ask?: boolean;
};

export function wakeView(
  answer: WakeAnswer | undefined,
  local: WakeLocal,
  now = new Date(),
): RowView<WakeIntent> {
  if (local === "allowing")
    return { tone: "wait", status: "Allowing…", action: "Allow…", disabled: true };
  if (local === "turning-off")
    return { tone: "wait", status: "Turning off…", action: "Turn Off…", disabled: true };
  if (local === "waiting")
    return {
      tone: "wait",
      status: WAITING,
      action: "Open Again",
      intent: "open",
      steps: wakeSteps,
    };
  if (local === "back")
    return {
      tone: "warn",
      status: "Still off",
      action: "Approve…",
      intent: "allow",
      warn: WAKE_STILL_OFF,
    };
  if (!answer) return { tone: "wait", status: "Checking…", action: "Allow…", disabled: true };
  switch (answer.state) {
    case "unavailable":
      return { tone: "off", status: "Coming soon" };
    case "enabled": {
      const next = answer.next ? whenText(answer.next, now) : "";
      const view: RowView<WakeIntent> = {
        tone: "on",
        status: wakeOnStatus(next || undefined),
        action: "Turn Off…",
        intent: "off",
      };
      return local === "confirm-off" ? { ...view, disabled: true, ask: true } : view;
    }
    case "requires-approval":
      return { tone: "off", status: WAKE_NEEDS_APPROVAL, action: "Approve…", intent: "allow" };
    default:
      return answer.reason
        ? { tone: "off", status: "Couldn’t check", action: "Check Again", intent: "check" }
        : { tone: "off", status: "Off", action: "Allow…", intent: "allow" };
  }
}

export function loginView(
  answer: LoginAnswer | undefined,
  local: LoginLocal,
): RowView<LoginIntent> {
  if (local === "waiting")
    return {
      tone: "wait",
      status: WAITING,
      action: "Open Again",
      intent: "open",
      steps: loginSteps,
    };
  if (!answer) return { tone: "wait", status: "Checking…", action: "Turn Off", disabled: true };
  const busy = local === "busy";
  switch (answer.state) {
    case "unavailable":
      return { tone: "off", status: WAKE_UNAVAILABLE };
    case "on":
      return { tone: "on", status: "On", action: "Turn Off", intent: "off", disabled: busy };
    case "requires-approval":
      return {
        tone: "off",
        status: LOGIN_OFF_IN_SETTINGS,
        action: "Turn On…",
        intent: "open",
        disabled: busy,
      };
    default:
      return answer.schedulesOn
        ? {
            tone: "warn",
            status: "Off",
            action: "Turn On",
            intent: "on",
            disabled: busy,
            warn: LOGIN_OFF_WARNING,
          }
        : { tone: "off", status: "Off", action: "Turn On", intent: "on", disabled: busy };
  }
}

/** One row of For schedules, with its buttons wired and the keyboard kept. */
function ScheduleRow<Intent>({
  title,
  hint,
  view,
  failure,
  onAction,
  ask,
}: {
  title: string;
  hint: string;
  view: RowView<Intent>;
  failure?: string;
  onAction: (intent: Intent) => void;
  ask?: { text: string; onCancel: () => void; onConfirm: () => void };
}) {
  const { button, row, kept } = useHeldFocus(view.action);
  return (
    <PermissionRow
      title={title}
      hint={hint}
      tone={view.tone}
      status={view.status}
      action={view.action}
      disabled={view.disabled}
      buttonRef={button}
      rowRef={row}
      onAction={kept(() => view.intent !== undefined && onAction(view.intent))}
    >
      {view.steps && <Steps items={view.steps} />}
      {view.warn && (
        <Warn>
          <span>{view.warn}</span>
        </Warn>
      )}
      {view.ask && ask && (
        <Ask
          label={`Turn off ${title}`}
          text={ask.text}
          confirm="Turn Off"
          onCancel={kept(ask.onCancel)}
          onConfirm={kept(ask.onConfirm)}
          focusCancel
        />
      )}
      {failure && <Failed>{failure}</Failed>}
    </PermissionRow>
  );
}

/**
 * For schedules: waking the Mac and opening at login, which JAI itself needs for schedules (not its agents' commands). Read when the
 * section opens and when the window comes back to the front, as the other rows are; a row that sent the person to Login Items waits
 * for that.
 */
export function ScheduleRows({ api }: { api: ScheduleAccessAPI }) {
  const [wake, setWake] = React.useState<WakeAnswer>();
  const [login, setLogin] = React.useState<LoginAnswer>();
  const [wakeLocal, setWakeLocal] = React.useState<WakeLocal>("idle");
  const [loginLocal, setLoginLocal] = React.useState<LoginLocal>("idle");
  const [wakeFailure, setWakeFailure] = React.useState<string>();
  const [loginFailure, setLoginFailure] = React.useState<string>();
  const mounted = React.useRef(false);
  const reads = React.useRef(0);
  const ops = React.useRef({ wake: 0, login: 0 });
  /** The last read begun when a row started waiting for Login Items. */
  const waitedAt = React.useRef(0);
  const source = React.useRef(api);
  source.current = api;

  const refresh = React.useCallback(async () => {
    const read = ++reads.current;
    // A row asked something after this read began: its answer is newer than this read's, which is not used for that row.
    const at = { ...ops.current };
    const [w, l] = await Promise.all([
      source.current
        .wakeStatus()
        .catch((): WakeAnswer => ({ state: "not-found", reason: "Couldn’t read it." })),
      source.current.loginItem().catch((): LoginAnswer | undefined => undefined),
    ]);
    if (!mounted.current || read !== reads.current) return;
    const wakeFresh = ops.current.wake === at.wake;
    const loginFresh = ops.current.login === at.login;
    if (wakeFresh) setWake(w);
    if (l && loginFresh) setLogin(l);
    // A read that began before a row started waiting knows nothing of Login Items yet.
    if (read <= waitedAt.current) return;
    // Back from Login Items: a wait for an approval that came is done; one that didn't says so.
    if (wakeFresh)
      setWakeLocal((local) =>
        local === "waiting" || local === "back"
          ? w.state === "enabled"
            ? "idle"
            : "back"
          : local === "confirm-off" && w.state !== "enabled"
            ? "idle"
            : local,
      );
    if (loginFresh) setLoginLocal((local) => (local === "waiting" ? "idle" : local));
  }, []);

  React.useEffect(() => {
    mounted.current = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const begin = (row: "wake" | "login") => {
    (row === "wake" ? setWakeFailure : setLoginFailure)(undefined);
    return ++ops.current[row];
  };
  const current = (row: "wake" | "login", token: number) =>
    mounted.current && ops.current[row] === token;

  async function openLoginItems(row: "wake" | "login", token: number): Promise<boolean> {
    let ok = false;
    try {
      ok = (await source.current.openLoginItems()).ok === true;
    } catch {}
    if (current(row, token) && !ok)
      (row === "wake" ? setWakeFailure : setLoginFailure)(LOGIN_ITEMS_OPEN_FAILED);
    return ok;
  }

  async function allow() {
    const token = begin("wake");
    setWakeLocal("allowing");
    let answer: WakeAnswer | undefined;
    try {
      answer = await source.current.allowWake();
    } catch {}
    if (!current("wake", token)) return;
    if (
      answer &&
      (answer.state === "enabled" || answer.state === "unavailable") &&
      !answer.failed
    ) {
      setWake(answer);
      setWakeLocal("idle");
    } else if (answer && answer.state === "requires-approval" && !answer.reason) {
      setWake(answer);
      waitedAt.current = reads.current;
      setWakeLocal("waiting");
    } else {
      setWakeLocal("idle");
      setWakeFailure(WAKE_FAILED);
    }
  }

  async function turnWakeOff() {
    const token = begin("wake");
    setWakeLocal("turning-off");
    let answer: WakeAnswer | undefined;
    try {
      answer = await source.current.wakeOff();
    } catch {}
    if (!current("wake", token)) return;
    setWakeLocal("idle");
    if (!answer || answer.failed) {
      setWakeFailure(WAKE_OFF_FAILED);
      void refresh();
    } else setWake(answer);
  }

  const actWake = (intent: WakeIntent) => {
    if (intent === "allow") void allow();
    else if (intent === "open") void openLoginItems("wake", begin("wake"));
    else if (intent === "check") {
      begin("wake");
      setWake(undefined);
      void refresh();
    } else {
      begin("wake");
      setWakeLocal("confirm-off");
    }
  };

  async function setOpen(open: boolean) {
    const token = begin("login");
    setLoginLocal("busy");
    let answer: LoginAnswer | undefined;
    try {
      answer = await source.current.setLoginItem(open);
    } catch {}
    if (!current("login", token)) return;
    setLoginLocal("idle");
    if (answer) setLogin(answer);
    // macOS may leave it as it was without an error: that is a failure too. One that waits for Login Items says so in its status.
    const unchanged = answer && answer.state === (open ? "off" : "on");
    if (!answer || unchanged) setLoginFailure(LOGIN_FAILED);
  }

  /** Turn On…: the choice is kept first, so that no later sync takes away what the person turns on in Login Items. */
  async function turnOnInLoginItems() {
    const token = begin("login");
    let answer: LoginAnswer | undefined;
    try {
      answer = await source.current.setLoginItem(true);
    } catch {}
    if (!current("login", token)) return;
    if (!answer) {
      setLoginFailure(LOGIN_FAILED);
      return;
    }
    setLogin(answer);
    // macOS took it back at once: nothing to do in Login Items.
    if (answer.state === "on") return;
    if (!(await openLoginItems("login", token)) || !current("login", token)) return;
    waitedAt.current = reads.current;
    setLoginLocal("waiting");
  }

  const actLogin = (intent: LoginIntent) => {
    if (intent === "open") void turnOnInLoginItems();
    else void setOpen(intent === "on");
  };

  return (
    <>
      <ScheduleRow
        {...SCHEDULE_COPY.wake}
        view={wakeView(wake, wakeLocal)}
        failure={wakeFailure}
        onAction={actWake}
        ask={{
          text: WAKE_OFF_ASK,
          onCancel: () => setWakeLocal((local) => (local === "confirm-off" ? "idle" : local)),
          onConfirm: () => void turnWakeOff(),
        }}
      />
      <ScheduleRow
        {...SCHEDULE_COPY.login}
        view={loginView(login, loginLocal)}
        failure={loginFailure}
        onAction={actLogin}
      />
    </>
  );
}

const NONE_WORKING: Working = { chats: 0, agents: 0 };

/**
 * The Permissions section. Statuses are read when it opens and when the window gets the keyboard back (the person has been in System
 * Settings), and not otherwise: nothing polls. An answer is used only if no read began after it, and an answer about a row's own
 * button only if the row has not been asked something since.
 */
export function PermissionsSettings({
  api,
  working,
  schedules,
}: {
  api: PermissionsAPI;
  /** For schedules: shown when the app has the calls (not in a run from tests without them). */
  schedules?: ScheduleAccessAPI;
  /** The chats and agents at work, asked when a reopen asks first. None given: nothing is said about work. */
  working?: () => Working;
}) {
  const [codes, setCodes] = React.useState<Partial<Record<PermissionId, StatusCode>> | null>(null);
  const [locals, setLocals] = React.useState<Record<PermissionId, Local>>(noLocals);
  const [failures, setFailures] = React.useState<Partial<Record<PermissionId, string>>>({});
  const mounted = React.useRef(false);
  const reads = React.useRef(0);
  /** What the last read used said, to tell which rows it changed. */
  const shown = React.useRef<Partial<Record<PermissionId, StatusCode>>>({});
  const ops = React.useRef<Record<PermissionId, number>>(
    Object.fromEntries(PERMISSION_IDS.map((id) => [id, 0])) as Record<PermissionId, number>,
  );
  const latest = React.useRef(locals);
  latest.current = locals;
  // The reads and the window's `focus` listener depend on the section being open, not on which object the answers come through.
  const source = React.useRef(api);
  source.current = api;

  const setLocal = (id: PermissionId, local: Local) =>
    setLocals((previous) => (previous[id] === local ? previous : { ...previous, [id]: local }));
  const fail = (id: PermissionId, text: string | undefined) =>
    setFailures((previous) => (previous[id] === text ? previous : { ...previous, [id]: text }));
  /** A new call about a row: it clears the row's failure and is the only one whose answer the row will take. */
  const begin = (id: PermissionId) => {
    fail(id, undefined);
    return ++ops.current[id];
  };
  const current = (id: PermissionId, token: number) => mounted.current && ops.current[id] === token;

  const refresh = React.useCallback(async () => {
    const read = ++reads.current;
    let answer: Record<PermissionId, StatusCode>;
    try {
      answer = normalize(await source.current.status());
    } catch {
      answer = ALL_UNKNOWN;
    }
    if (mounted.current && read === reads.current) {
      // What failed under a row is about the status it had: once that changes (the person did it by hand), it is no longer so.
      const before = shown.current;
      shown.current = answer;
      setFailures((previous) => {
        const stale = PERMISSION_IDS.filter((id) => previous[id] && before[id] !== answer[id]);
        if (stale.length === 0) return previous;
        const next = { ...previous };
        for (const id of stale) delete next[id];
        return next;
      });
      setCodes(answer);
      setLocals((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const id of PERMISSION_IDS) {
          const local = previous[id];
          // A row that began waiting after this read began has not been to System Settings yet as far as this read can tell.
          if (local.kind === "waiting" && local.after >= read) continue;
          const settled = reconcile(id, local, answer[id]);
          if (settled !== local) {
            next[id] = settled;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
    }
    return answer;
  }, []);

  React.useEffect(() => {
    mounted.current = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const waitingFor = (goal: Goal): Local => ({ kind: "waiting", goal, after: reads.current });
  /** Where a row goes back to when what it asked for did not happen: "Still off" or "Still on" stays, anything else is plain. */
  const settled = (id: PermissionId): Local => {
    const local = latest.current[id];
    if (local.kind === "back") return local;
    return local.kind === "confirm-revoke" && local.back ? { kind: "back", goal: "revoke" } : IDLE;
  };

  async function request(id: PermissionId) {
    const token = begin(id);
    const before = settled(id);
    // Microphone not asked yet is a macOS prompt, which the person may take a while to answer.
    if ((id === "microphone" || id === "reminders") && codes?.[id] === "not-determined")
      setLocal(id, { kind: "asking" });
    const answer = await attempt(() => source.current.request(id));
    if (!current(id, token)) return;
    if (answer === "answered" || answer === "granted") {
      setLocal(id, IDLE);
      await refresh();
    } else if (answer === "alert" || answer === "opened") {
      setLocal(id, waitingFor("grant"));
    } else {
      setLocal(id, before);
      fail(id, openFailed(id));
    }
  }

  async function revoke(id: PermissionId) {
    const token = begin(id);
    const before = settled(id);
    if (id === "microphone") setLocal(id, { kind: "revoking" });
    const answer = await attempt(() => source.current.revoke(id));
    if (!current(id, token)) return;
    if (answer === "reset") {
      const read = await refresh();
      if (!current(id, token)) return;
      // Whether the running app hears of a reset at once is not known: a Microphone that still reads On is said to be.
      setLocal(id, read.microphone === "on" ? { kind: "back", goal: "revoke" } : IDLE);
    } else if (answer === "opened") {
      setLocal(id, waitingFor("revoke"));
    } else {
      setLocal(id, before);
      fail(id, id === "microphone" ? REVOKE_FAILED : openFailed(id));
    }
  }

  async function open(id: PermissionId) {
    const token = begin(id);
    const answer = await attempt(() => source.current.open(id));
    if (current(id, token) && answer !== "opened") fail(id, openFailed(id));
  }

  function check(id: PermissionId) {
    begin(id);
    setCodes((previous) => (previous ? { ...previous, [id]: undefined } : previous));
    void refresh();
  }

  async function reopen(id: PermissionId, goal: Goal) {
    const token = begin(id);
    setLocal(id, { kind: "reopening", goal });
    const answer = await attempt(() => source.current.reopen());
    if (!current(id, token) || answer === "ok") return;
    setLocal(id, { kind: "back", goal });
    fail(id, REOPEN_FAILED);
  }

  const act = (id: PermissionId, intent: Intent) => {
    if (intent === "request") void request(id);
    else if (intent === "open") void open(id);
    else if (intent === "check") check(id);
    else if (id === "microphone") void revoke(id);
    else {
      begin(id);
      setLocal(id, { kind: "confirm-revoke", back: latest.current[id].kind === "back" });
    }
  };
  /** A reopen or a revoke that was asked about and is not wanted: the row is as it was. */
  const unask = (id: PermissionId) => {
    const local = latest.current[id];
    if (local.kind === "confirm-reopen") setLocal(id, { kind: "back", goal: local.goal });
    else if (local.kind === "confirm-revoke")
      setLocal(id, local.back ? { kind: "back", goal: "revoke" } : IDLE);
  };
  const askReopen = (id: PermissionId) => {
    const local = latest.current[id];
    if (local.kind === "back") setLocal(id, { kind: "confirm-reopen", goal: local.goal });
  };

  const atWork = working?.() ?? NONE_WORKING;
  const row = (id: PermissionId) => (
    <LiveRow
      key={id}
      id={id}
      view={viewOf(id, codes ? codes[id] : undefined, locals[id])}
      failure={failures[id]}
      working={atWork}
      onAction={(intent) => act(id, intent)}
      onCancelRevoke={() => unask(id)}
      onConfirmRevoke={() => void revoke(id)}
      onReopen={() => askReopen(id)}
      onCancelReopen={() => unask(id)}
      onConfirmReopen={() => {
        const local = latest.current[id];
        if (local.kind === "confirm-reopen") void reopen(id, local.goal);
      }}
    />
  );
  return (
    <PermissionsLayout
      main={(["fullDisk", "microphone", "screen", "localNetwork", "reminders"] as const).map(row)}
      other={(["accessibility", "automation"] as const).map(row)}
      schedules={schedules && <ScheduleRows api={schedules} />}
    />
  );
}
