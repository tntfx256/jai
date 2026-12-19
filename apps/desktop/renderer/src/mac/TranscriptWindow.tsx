import * as React from "react";
import { EarlierMessages } from "./EarlierMessages";

/**
 * A long chat draws only its latest messages, and shows more above them when the person asks, by the control at the top or by
 * scrolling toward it. Design: docs/design/transcript-window.md. Plan: docs/desktop-performance-plan.md, Step 4.
 *
 * A transcript that stays drawn for as long as it is open (the open chat) must not grow with every message that arrives, so the window
 * has a size: the latest `INITIAL_MESSAGE_WINDOW` messages and as many steps (`MESSAGE_WINDOW_STEP`) as the person has asked for. While
 * the person is at the end of the transcript, a message that arrives is drawn below and the first one leaves at the top. While they
 * have scrolled up, the window keeps its first message (what they are reading does not move) and grows with what arrives, and it is cut
 * back to its size when they come back to the end. When a transcript is opened again, only what the person asked for is remembered, not
 * what arrived.
 */
export const INITIAL_MESSAGE_WINDOW = 80;
export const MESSAGE_WINDOW_STEP = 60;
/** How long a wheel turn, a key or a touch toward the top is the person's scroll: the scroll it makes follows within a frame or two. */
const PERSON_SCROLL_MS = 400;
/** How close to the end of the transcript still counts as being at it (the same as the saved scroll position's). */
const AT_END_PX = 8;

/**
 * What the window remembers of a chat it has left (kept as long as the window lives): the messages the person asked for beyond the first
 * window, and where the window began if the chat was left away from its end.
 */
const remembered = new Map<string, { extra: number; first: number }>();
/** The chat was deleted: its window goes with it. */
export const forgetTranscriptWindow = (chatId: string) => void remembered.delete(chatId);

type Expansion = "click" | "scroll";

type WindowState = {
  /** How many messages the person asked for beyond `INITIAL_MESSAGE_WINDOW`: a step each time. */
  extra: number;
  /** Where the window began when the transcript was last left at anywhere but its end: kept while the person reads. */
  start: number;
  /** The transcript is at its end, or was when it was last scrolled (it is read from the scrolls the transcript makes). */
  atEnd: boolean;
  by: Expansion;
  /** What the live region says: set by an expansion and by nothing else, so a message that arrives or a window cut back says nothing. */
  announcement: string;
  quiet: boolean;
};

/** The first message to draw: the latest messages that were asked for while at the end, and where the window began while reading. */
const firstOf = ({ atEnd, start, extra }: WindowState, total: number) =>
  Math.min(Math.max(0, atEnd ? total - (INITIAL_MESSAGE_WINDOW + extra) : start), total);

/**
 * The window of one transcript: the index of the first message to draw (the ones before it are the ones not shown), the control for
 * the rest (`header`, to go before the messages), and whether the scroller keeps the first message in place when messages are drawn
 * above it (`preserveScrollOnPrepend`).
 *
 * Where the transcript stays as the earlier messages are drawn:
 * - after a click, the control stays where it is on the screen and the messages open under it, so the person sees them arrive and can
 *   click again, and keyboard focus stays in sight. The scroller's restore, which keeps the first message where it is, would carry the
 *   control off the top, so it is off for that expansion and the transcript is left where it is;
 * - after a scroll toward the top, the first message the person was reading stays where it is. The browser's own scroll anchoring does
 *   that while the transcript is scrolled at all, and the scroller's restore does where the browser does not (at the very top).
 *
 * A scroll loads more only when the person moves toward the top inside the top zone (one screen from it), after the transcript was out of
 * the zone: a click does not, a scroll the page makes (to show the focused control, say) does not, and neither does what the transcript
 * does by itself as it lays out the messages that came, so one click cannot load every message.
 */
export function useTranscriptWindow({
  chatId,
  total,
  viewportRef,
  leftAtEnd = true,
}: {
  chatId: string;
  /** How many messages the chat has. */
  total: number;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  /** The transcript was last left at its end, or never opened: it opens with a window as long as it was, and not from the message it began at. */
  leftAtEnd?: boolean;
}) {
  // Decided once, as the transcript mounts, so the first render has the window the saved position is restored in.
  const [state, setState] = React.useState<WindowState>(() => {
    const before = remembered.get(chatId);
    return {
      extra: before?.extra ?? 0,
      // Opened away from its end (or an agent's work, which is not left at its end): at the message it began at, else at the latest window.
      start: Math.min(Math.max(0, before ? before.first : total - INITIAL_MESSAGE_WINDOW), total),
      atEnd: leftAtEnd,
      by: "scroll",
      announcement: "",
      quiet: false,
    };
  });
  const first = firstOf(state, total);
  // The control and its status stay once they have been drawn, so that "all earlier messages are shown" is still there to be read.
  const [windowed, setWindowed] = React.useState(first > 0);
  if (!windowed && first > 0) setWindowed(true);

  React.useEffect(() => {
    if (state.extra === 0 && state.atEnd) remembered.delete(chatId);
    else remembered.set(chatId, { extra: state.extra, first });
  }, [chatId, state.extra, state.atEnd, first]);

  const control = React.useRef<HTMLButtonElement>(null);
  const hidden = React.useRef(first);
  const latest = React.useRef({ first, total, atEnd: state.atEnd });
  // Whether the control had focus when it was clicked, for the layout effect below.
  const pending = React.useRef<{ focused: boolean } | null>(null);
  const armed = React.useRef(false);
  const settling = React.useRef(false);

  React.useLayoutEffect(() => {
    hidden.current = first;
    latest.current = { first, total, atEnd: state.atEnd };
  });

  const show = React.useCallback((by: Expansion) => {
    if (hidden.current === 0) return;
    pending.current = {
      focused: control.current !== null && control.current === document.activeElement,
    };
    // Until the messages are laid out and the frames after, nothing the transcript does by itself is a person scrolling; and a person
    // loads more by scrolling only after the transcript has been out of the top zone again.
    armed.current = false;
    settling.current = true;
    setState((now) => {
      const current = firstOf(now, latest.current.total);
      const next = Math.max(0, current - MESSAGE_WINDOW_STEP);
      const revealed = current - next;
      // The window is kept where the person is reading from here on, and a step is theirs to remember.
      return {
        ...now,
        start: next,
        atEnd: false,
        extra: now.extra + MESSAGE_WINDOW_STEP,
        by,
        announcement:
          next > 0
            ? `${revealed} earlier ${revealed === 1 ? "message" : "messages"} shown. ${next.toLocaleString()} not shown.`
            : "All earlier messages are shown.",
        quiet: true,
      };
    });
  }, []);

  // Whether the person is at the end of the transcript decides whether what arrives moves the window. It is read from the scrolls the
  // transcript makes.
  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onScroll = () => {
      const atEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= AT_END_PX;
      if (atEnd === latest.current.atEnd) return;
      latest.current.atEnd = atEnd;
      // Leaving the end keeps the window as it is; coming back to it cuts the window back to its size.
      setState((now) =>
        now.atEnd === atEnd
          ? now
          : { ...now, atEnd, start: now.atEnd ? latest.current.first : now.start },
      );
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [viewportRef]);

  // The messages are in. Where focus goes, and when the transcript is left to itself.
  React.useLayoutEffect(() => {
    const done = pending.current;
    if (!done) return;
    pending.current = null;
    // The control goes with the last messages: if it has focus, focus goes to the transcript, which is a tab stop already.
    if (first === 0 && done.focused) viewportRef.current?.focus({ preventScroll: true });
    let frames = 2;
    const wait = () => {
      if (--frames > 0) requestAnimationFrame(wait);
      else {
        settling.current = false;
        setState((now) => (now.quiet ? { ...now, quiet: false } : now));
      }
    };
    requestAnimationFrame(wait);
  }, [first, viewportRef]);

  // A scroll toward the top, inside the top zone, after the transcript was out of it, and made by the person: with the wheel or the
  // trackpad, a key, a touch, or the scrollbar. A scroll that the page makes (to show the focused control, to restore a position, to
  // follow a reply) is not one.
  React.useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !windowed) return;
    let before = viewport.scrollTop;
    let intentUntil = 0;
    let pressed = false;
    const intend = () => void (intentUntil = performance.now() + PERSON_SCROLL_MS);
    const onWheel = (event: WheelEvent) => event.deltaY < 0 && intend();
    const onKey = (event: KeyboardEvent) =>
      (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home") && intend();
    // A press on the viewport itself is on its scrollbar (or its padding); one on a message is not.
    const onPress = (event: PointerEvent) => void (pressed = event.target === viewport);
    const onRelease = () => void (pressed = false);
    const onScroll = () => {
      const top = viewport.scrollTop;
      const towardTop = top < before - 0.5;
      before = top;
      if (top > viewport.clientHeight) armed.current = true;
      else if (
        towardTop &&
        armed.current &&
        !settling.current &&
        (pressed || performance.now() < intentUntil)
      )
        show("scroll");
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("touchmove", intend, { passive: true });
    viewport.addEventListener("keydown", onKey);
    viewport.addEventListener("pointerdown", onPress);
    window.addEventListener("pointerup", onRelease);
    window.addEventListener("pointercancel", onRelease);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("touchmove", intend);
      viewport.removeEventListener("keydown", onKey);
      viewport.removeEventListener("pointerdown", onPress);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onRelease);
    };
  }, [viewportRef, windowed, show]);

  const header = windowed ? (
    <>
      {first > 0 && (
        <EarlierMessages hidden={first} onShow={() => show("click")} buttonRef={control} />
      )}
      <div role="status" aria-live="polite" className="sr-only">
        {state.announcement}
      </div>
    </>
  ) : null;

  return {
    first,
    header,
    preserveScrollOnPrepend: state.by !== "click",
    // The messages that open above are not read out as additions to the log (the region above says what happened instead).
    announceAdditions: !state.quiet,
  };
}
