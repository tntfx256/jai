import type { ReactNode } from "react";
import {
  ArrowDownToLine,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Gauge,
  Megaphone,
  PauseCircle,
  X,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";

/** What a toast is about: it picks the icon and its colour. The words say the same, so colour is never the only sign. */
export type NotificationKind =
  | "question"
  | "failed"
  | "limit"
  | "paused"
  | "done"
  | "download"
  | "announcement";

const icons = {
  question: CircleHelp,
  failed: CircleAlert,
  limit: Gauge,
  paused: PauseCircle,
  done: CircleCheck,
  download: ArrowDownToLine,
  announcement: Megaphone,
};

export type NotificationAction = { label: string; primary?: boolean; run?: () => void };

/**
 * One toast: what happened, where, and what can be done about it. It never takes focus. One that needs a decision stays until it is acted on
 * or closed; one that only informs leaves by itself (docs/design/notifications.md).
 */
export function NotificationToast({
  kind,
  title,
  source,
  children,
  actions = [],
  onClose,
  preview,
}: {
  kind: NotificationKind;
  title: string;
  /** The chat or agent it is from. */
  source?: string;
  children?: ReactNode;
  actions?: NotificationAction[];
  onClose?: () => void;
  /** Design preview only: draws one control's state. */
  preview?: "close-hover" | "action-focus" | "action-pressed";
}) {
  const Icon = icons[kind];
  return (
    <article className="nt" data-kind={kind} aria-label={title}>
      <Icon className="nt-icon" size={16} aria-hidden="true" />
      <div className="nt-text">
        <strong className="nt-title">{title}</strong>
        {source && <span className="nt-source">{source}</span>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="nt-close"
        aria-label="Dismiss"
        data-preview={preview === "close-hover" ? "hover" : undefined}
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </Button>
      {children && <p className="nt-body">{children}</p>}
      {actions.length > 0 && (
        <div className="nt-actions">
          {actions.map((action, index) => (
            <Button
              key={`${index}:${action.label}`}
              type="button"
              size="xs"
              variant={action.primary ? "default" : "secondary"}
              data-preview={
                index === 0 && preview === "action-focus"
                  ? "focus"
                  : index === 0 && preview === "action-pressed"
                    ? "pressed"
                    : undefined
              }
              onClick={action.run}
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
    </article>
  );
}

/** The toasts at the top right of the window, newest first, three at most; the rest wait behind a line that says how many. */
export function NotificationStack({
  children,
  more = 0,
  onShowAll,
  onDismissAll,
  all,
}: {
  children: ReactNode;
  /** Every one is shown, however many: the stack scrolls. */
  all?: boolean;
  more?: number;
  onShowAll?: () => void;
  onDismissAll?: () => void;
}) {
  return (
    <section className="nt-stack" aria-label="Notifications" data-all={all || undefined}>
      {children}
      {more > 0 && (
        <div className="nt-more">
          <span>{more} more</span>
          <Button type="button" size="xs" variant="ghost" onClick={onShowAll}>
            Show All
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={onDismissAll}>
            Dismiss All
          </Button>
        </div>
      )}
    </section>
  );
}
