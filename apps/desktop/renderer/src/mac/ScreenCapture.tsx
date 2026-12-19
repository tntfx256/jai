import * as React from "react";
import { LoaderCircle, MonitorOff, MonitorUp, X } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { InputGroupButton } from "@jai/ui/components/ui/input-group";

/**
 * The composer's Attach screen button and its notices (docs/design/fullscreen-overlay.md). Presentational: it is given a state and
 * draws it; taking the picture, hiding JAI for the moment it takes, and asking macOS are the main process's. The design preview and
 * the product draw the same parts.
 *
 * One name for every state ("Attach screen"); what is going on is said in a polite status line beside it, since a label that changes
 * while the button is busy is read as a second button.
 */

/**
 * - `idle`: ready.
 * - `capturing`: JAI has stepped aside and the picture is being taken (a quarter of a second or so).
 * - `waiting`: macOS is asking whether JAI may record the screen; nothing is taken until it is answered.
 * - `needs-access`: Screen Recording is off for JAI.
 * - `needs-reopen`: Screen Recording was turned on after JAI started, and macOS gives it to JAI only when JAI is opened again.
 */
export type ScreenState = "idle" | "capturing" | "waiting" | "needs-access" | "needs-reopen";

export const SCREEN_TIPS: Record<ScreenState, string> = {
  idle: "Attach screen. Nothing is sent until you press Send.",
  capturing: "Taking the picture",
  waiting: "Waiting for your answer to the macOS question",
  "needs-access": "Attach screen. JAI can’t see the screen yet.",
  "needs-reopen": "Attach screen. Reopen JAI to use Screen Recording.",
};
const SCREEN_STATUS: Record<ScreenState, string> = {
  idle: "",
  capturing: "Taking the picture of your screen",
  waiting: "Waiting for macOS to allow screen recording",
  "needs-access": "JAI can’t see the screen yet",
  "needs-reopen": "Reopen JAI to use screen recording",
};

export type ScreenButtonProps = {
  state: ScreenState;
  /** For the design boards: how a state that needs the pointer or the keyboard looks at rest. */
  look?: "hover" | "focus" | "pressed";
  /** Read out in place of the state's own line (for example "Screen attached"). */
  status?: string;
} & Pick<React.ComponentProps<"button">, "onClick">;

export function ScreenButton({ state, look, status, ...events }: ScreenButtonProps) {
  const busy = state === "capturing" || state === "waiting";
  const blocked = state === "needs-access" || state === "needs-reopen";
  return (
    <>
      <InputGroupButton
        type="button"
        size="icon-sm"
        variant="ghost"
        className="ws-screen"
        aria-label="Attach screen"
        aria-busy={busy || undefined}
        title={SCREEN_TIPS[state]}
        data-state={state}
        data-preview={look}
        {...events}
      >
        {busy ? (
          <LoaderCircle size={16} className="mm-spin" aria-hidden="true" />
        ) : blocked ? (
          <MonitorOff size={16} aria-hidden="true" />
        ) : (
          <MonitorUp size={16} aria-hidden="true" />
        )}
      </InputGroupButton>
      <span className="sr-only" role="status">
        {status ?? SCREEN_STATUS[state]}
      </span>
    </>
  );
}

/* ---------- Notices ---------- */

/**
 * A line above the text, in the composer's own notice (`.mm-banner`, as AttachmentUI's and the mic's). `warn` is something the person
 * can fix, `error` is something that failed, `wait` is neutral. One button at most, which does what its words say; × puts the notice
 * away, and the button keeps showing the state.
 */
export type ScreenNoticeTone = "wait" | "warn" | "error";

export function ScreenNotice({
  tone,
  children,
  action,
  onAction,
  cancel,
  onCancel,
  onDismiss,
}: {
  tone: ScreenNoticeTone;
  children: React.ReactNode;
  action?: string;
  onAction?: () => void;
  cancel?: string;
  onCancel?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div
      className={
        "mm-banner screen-notice " +
        (tone === "error"
          ? "mm-banner-error"
          : tone === "warn"
            ? "mm-banner-warning"
            : "screen-notice-quiet")
      }
      role={tone === "error" ? "alert" : "status"}
    >
      {tone === "wait" ? (
        <LoaderCircle size={15} className="mm-banner-icon mm-spin" aria-hidden="true" />
      ) : (
        <MonitorOff size={15} className="mm-banner-icon" aria-hidden="true" />
      )}
      <p className="mm-banner-text">{children}</p>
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
          aria-label="Dismiss screen message"
          onClick={onDismiss}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

/** The words, one place for the product and the boards. */
export const SCREEN_WORDS = {
  waiting:
    "macOS is asking if JAI may record the screen. Answer it, then press Attach screen again.",
  needsAccess:
    "JAI can’t see your screen yet. In System Settings, turn on JAI under Screen & System Audio Recording, then reopen JAI.",
  needsReopen: "Screen recording is on. Reopen JAI so it can use it.",
  failed: "Couldn’t take the picture of your screen. Nothing was attached.",
};
/** The menu bar item, and its second line while Screen Recording is off. */
export const SCREEN_ASK = "Ask About This Screen";
export const SCREEN_NEEDS = "Needs Screen Recording";
