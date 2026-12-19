import * as React from "react";
import { LoaderCircle, Mic, MicOff, X } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { InputGroupButton } from "@jai/ui/components/ui/input-group";
import type { DictationState } from "./useDictation";

/**
 * The composer's mic button and its notices (docs/design/voice-mic.md). Presentational: it is given a state and a level and draws them;
 * what starts, holds and stops the microphone is the dictation hook's. Design preview and product draw the same parts.
 *
 * One name for every state ("Dictate") with `aria-pressed` while the microphone is on, as a toggle has; what is going on is said in a
 * polite status line beside it, since a label that changes while the button is pressed is read as a second button.
 */

/**
 * The states are the dictation hook's (`DictationState`): the button draws what the hook says and nothing else. Two looks are not
 * states: `held` (listening, and the pointer is still down, so releasing it stops: push to talk) and `restricted` (denied, because
 * this Mac does not allow it: there is nothing for the person to turn on).
 */
export type MicState = DictationState;

/** The tooltip: what a click does now. */
export const MIC_TIPS: Record<MicState, string> = {
  idle: "Dictate. Click to start, or hold to talk.",
  asking: "Waiting for your answer to the macOS microphone question",
  installing: "Downloading English dictation.",
  listening: "Stop dictating (Esc)",
  finishing: "Finishing the last words",
  denied: "The microphone is off for JAI",
  "asset-needed": "Dictate. English dictation is not installed.",
  failed: "Dictate. Dictation stopped working.",
  unavailable: "Dictation is not available on this Mac",
};
/** The tooltips of the two looks that are not states. */
export const MIC_TIP_HELD = "Release to stop";
export const MIC_TIP_RESTRICTED = "This Mac does not let JAI use the microphone";
/** What is read out when the state changes. */
const MIC_STATUS: Record<MicState, string> = {
  idle: "",
  asking: "Waiting for microphone access",
  installing: "Downloading English dictation",
  listening: "Listening",
  finishing: "Finishing the last words",
  denied: "The microphone is off for JAI",
  "asset-needed": "English dictation is not installed",
  failed: "Dictation stopped working",
  unavailable: "Dictation is not available on this Mac",
};

const LEVEL_STEPS = 4;
/** The level, 0 to 1, as a whole number of steps: the meter moves in steps, so Reduce Motion has nothing to ease. */
export const levelSteps = (level: number) =>
  Math.max(0, Math.min(LEVEL_STEPS, Math.round(level * LEVEL_STEPS)));

/**
 * The microphone with its capsule filling from the bottom as the voice gets louder. The fill is a shape, and the button's ring thickens
 * with it (styles/04-settings-chat.css `[data-level]`), so the meter does not depend on colour.
 */
function MicLevel({ steps }: { steps: number }) {
  const id = "mic" + React.useId().replace(/[^a-zA-Z0-9]/g, "");
  const filled = (13 * steps) / LEVEL_STEPS;
  return (
    <svg
      viewBox="0 0 24 24"
      width={18}
      height={18}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-steps={steps}
    >
      <clipPath id={id}>
        <rect x={8} y={15 - filled} width={8} height={filled + 1} />
      </clipPath>
      {steps > 0 && (
        <rect
          x={9}
          y={2}
          width={6}
          height={13}
          rx={3}
          fill="currentColor"
          stroke="none"
          clipPath={`url(#${id})`}
        />
      )}
      <rect x={9} y={2} width={6} height={13} rx={3} />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1={12} x2={12} y1={19} y2={22} />
    </svg>
  );
}

const ON: readonly MicState[] = ["listening", "finishing"];
const BUSY: readonly MicState[] = ["asking", "installing"];

export type MicButtonProps = {
  state: MicState;
  /** 0 to 1, while listening. */
  level?: number;
  /** Listening, and the pointer is still down on the button: releasing it stops (push to talk). */
  held?: boolean;
  /** Denied, because this Mac does not allow the microphone for JAI: nothing the person can turn on. */
  restricted?: boolean;
  /** For the design boards: how a state that needs the pointer or the keyboard looks at rest. */
  look?: "hover" | "focus" | "pressed";
  /** Read out in place of the state's own line (for example "Dictation stopped"). */
  status?: string;
} & Pick<
  React.ComponentProps<"button">,
  "onClick" | "onPointerDown" | "onPointerUp" | "onPointerCancel" | "onKeyDown" | "onKeyUp"
>;

export function MicButton({
  state,
  level = 0,
  held = false,
  restricted = false,
  look,
  status,
  ...events
}: MicButtonProps) {
  const on = ON.includes(state);
  const busy = BUSY.includes(state);
  const isHeld = held && state === "listening";
  const isRestricted = restricted && state === "denied";
  const dead = state === "unavailable" || isRestricted;
  const icon = busy ? (
    <LoaderCircle size={16} className="mm-spin" aria-hidden="true" />
  ) : on ? (
    <MicLevel steps={state === "finishing" ? 0 : levelSteps(level)} />
  ) : state === "denied" || dead ? (
    <MicOff size={16} aria-hidden="true" />
  ) : (
    <Mic size={16} aria-hidden="true" />
  );
  return (
    <>
      <InputGroupButton
        type="button"
        size="icon-sm"
        variant="ghost"
        className="ws-mic"
        aria-label="Dictate"
        aria-pressed={state === "listening" ? true : undefined}
        aria-busy={busy || state === "finishing" ? true : undefined}
        aria-disabled={dead ? true : undefined}
        title={isHeld ? MIC_TIP_HELD : isRestricted ? MIC_TIP_RESTRICTED : MIC_TIPS[state]}
        data-state={state}
        data-held={isHeld || undefined}
        data-level={state === "listening" ? levelSteps(level) : undefined}
        data-preview={look}
        {...events}
      >
        {icon}
      </InputGroupButton>
      <span className="sr-only" role="status">
        {status ??
          (isHeld
            ? "Listening. Release to stop"
            : isRestricted
              ? MIC_TIP_RESTRICTED
              : MIC_STATUS[state])}
      </span>
    </>
  );
}

/* ---------- Notices ---------- */

/**
 * A line above the text, in the composer's own notice (`.mm-banner`, as AttachmentUI's). `tone` says how much it matters: `wait` and
 * `info` are neutral, `warn` is something the person can fix, `error` is something that failed. One button at most, which does what its
 * words say; × puts the notice away, and the mic button keeps showing the state.
 */
export type MicNoticeTone = "wait" | "info" | "warn" | "error";

export function MicNotice({
  tone,
  children,
  action,
  onAction,
  onDismiss,
  progress,
  cancel,
  onCancel,
}: {
  tone: MicNoticeTone;
  children: React.ReactNode;
  action?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  /** 0 to 1: a bar under the words (the download). */
  progress?: number;
  cancel?: string;
  onCancel?: () => void;
}) {
  return (
    <div
      className={
        "mm-banner mic-notice " +
        (tone === "error"
          ? "mm-banner-error"
          : tone === "warn"
            ? "mm-banner-warning"
            : "mic-notice-quiet")
      }
      role={tone === "error" ? "alert" : "status"}
    >
      {tone === "wait" ? (
        <LoaderCircle size={15} className="mm-banner-icon mm-spin" aria-hidden="true" />
      ) : (
        <MicOff size={15} className="mm-banner-icon" aria-hidden="true" />
      )}
      <div className="mm-banner-text">
        <p>{children}</p>
        {progress !== undefined && (
          <div
            className="mic-progress"
            role="progressbar"
            aria-label="Download"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
          >
            <span style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </div>
      {cancel && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="mm-banner-action"
          onClick={onCancel}
        >
          {cancel}
        </Button>
      )}
      {action && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="mm-banner-action"
          onClick={onAction}
        >
          {action}
        </Button>
      )}
      {onDismiss && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="mm-banner-dismiss"
          aria-label="Dismiss dictation message"
          onClick={onDismiss}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

/** The words, one place for the product and the boards. */
export const MIC_WORDS = {
  asking: "Answer the macOS question to start dictating.",
  denied: "Dictation needs the microphone, which is off for JAI.",
  restricted: "This Mac does not let JAI use the microphone, so JAI cannot dictate.",
  needsModel: "English dictation is not installed on this Mac.",
  installing: "Downloading English dictation… Dictation starts when it is done.",
  downloadFailed: "English dictation did not download. Check the connection.",
  failed: "Dictation stopped working. The words so far are kept.",
  noSound: "Cannot hear you. Check the input in System Settings, Sound.",
  silence: "Stopped listening: no speech for 30 seconds.",
  unavailable: "Dictation is not available on this Mac. It needs macOS 26 or later.",
};
