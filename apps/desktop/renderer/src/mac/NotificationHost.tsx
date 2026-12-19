import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { NotificationCenter } from "./notificationCenter";
import type { Notice } from "./notificationRules";
import { NotificationStack, NotificationToast } from "./NotificationToast";

const shownMost = 3;
/** How long one that only informs stays. */
export const leaveAfter = 6000;
const step = 500;

/** One toast of the stack: it leaves by itself when it only informs, and waits while the pointer or the keyboard is on it. */
function Live({ notice, center }: { notice: Notice; center: NotificationCenter }) {
  // Apart: the pointer leaving does not let go of one the keyboard is on.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = hovered || focused;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice.needsYou || held) return;
    // Only time on screen counts: the stack is not drawn while the narrow window shows the Browser.
    let seen = 0;
    const timer = setInterval(() => {
      if (box.current?.checkVisibility?.() === false) return;
      seen += step;
      if (seen >= leaveAfter) center.dismiss(notice.key);
    }, step);
    return () => clearInterval(timer);
  }, [notice, held, center]);
  return (
    <div
      ref={box}
      className="nt-live"
      data-notice={notice.key}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        center.dismiss(notice.key);
      }}
    >
      <NotificationToast
        kind={notice.kind}
        title={notice.title}
        source={notice.source}
        actions={notice.actions.map((action, index) => ({
          label: action.label,
          primary: action.primary,
          run: () => center.act(notice.key, index),
        }))}
        onClose={() => center.dismiss(notice.key)}
      >
        {notice.body}
      </NotificationToast>
    </div>
  );
}

/** The window's toasts. `focusRequest` moves the keyboard to the newest one (View → Notifications). */
export function NotificationHost({
  center,
  focusRequest = 0,
}: {
  center: NotificationCenter;
  focusRequest?: number;
}) {
  const toasts = useSyncExternalStore(center.subscribe, center.toasts);
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const asked = useRef(focusRequest);
  useEffect(() => {
    if (asked.current === focusRequest) return;
    asked.current = focusRequest;
    box.current?.querySelector<HTMLElement>(".nt-actions button, .nt-close")?.focus();
  }, [focusRequest]);
  useEffect(() => {
    if (toasts.length <= shownMost) setAll(false);
  }, [toasts.length]);
  const shown = all ? toasts : toasts.slice(0, shownMost);
  // Always mounted, so that a screen reader hears what appears in it.
  return (
    <div ref={box} className="nt-host" aria-live="polite">
      {toasts.length > 0 && (
        <NotificationStack
          more={toasts.length - shown.length}
          onShowAll={() => setAll(true)}
          onDismissAll={center.dismissAll}
          all={all}
        >
          {shown.map((notice) => (
            <Live key={notice.key} notice={notice} center={center} />
          ))}
        </NotificationStack>
      )}
    </div>
  );
}
