import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Globe } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";

/**
 * A page's own `alert()` or `confirm()`, asked by JAI. A tab-modal card at the top of the Browser pane's page area: the page is a still behind
 * it and a scrim covers the page area only, so the address strip, the tabs and the chat stay live. It is a plain element inside the page area
 * (never the shared `DialogContent`, which portals out and covers the whole window), with `data-page-dialog`, so the pane can tell it from an
 * app modal.
 *
 * The page's message is untrusted text. The card never lets it speak as JAI: the first thing it says is who is speaking (the frame's origin,
 * then "says"), in JAI's own type; the message below is plain text in a recessed block that is the page's alone; the checkbox and the buttons
 * are JAI's. No JAI icon, no caution symbol, no title from the page.
 */

/**
 * How long a card that has just appeared ignores clicks and Return (the first moment): a Return held down from the form the page just
 * submitted, or a double click on the page's own button, must not answer a question nobody has read, nor the next card queued behind it.
 * Esc is not held back: a key that dismisses is not an answer by accident.
 */
export const PAGE_DIALOG_GUARD_MS = 400;

export type PageDialogSource = {
  /** The frame's origin as the engine gives it, with no path and never decoded (a punycode host stays punycode). Absent for an opaque origin. */
  host?: string;
  /** Plain http: the scheme is shown and the card says Not Secure, as the address strip does. */
  insecure?: boolean;
  /** The call came from a frame inside the page, not from the page itself. */
  embedded?: boolean;
};

/** The kinds of input that take no typing: one of these with the keyboard is not being typed in. */
const untyped = new Set(
  "button checkbox color file hidden image radio range reset submit".split(" "),
);
/** The person is typing somewhere in the app (the composer, a search, a name): the element that has the keyboard takes text. */
function typing(): boolean {
  const at = document.activeElement;
  if (!(at instanceof HTMLElement)) return false;
  if (at instanceof HTMLInputElement) return !untyped.has(at.type);
  return at instanceof HTMLTextAreaElement || at.isContentEditable;
}

/** The words of the card's first line, in Chromium's wording: "ferries.example says", "An embedded page at widgets.example says", "This page says". */
export function dialogTitle(
  { host, embedded }: PageDialogSource,
  ask: { type?: PageDialogProps["type"]; app?: string } = {},
): {
  lead: string;
  host?: string;
  tail: string;
} {
  const tail =
    ask.type === "app"
      ? ` wants to open ${ask.app || "another app"}`
      : ask.type === "certificate"
        ? " asks for a certificate"
        : " says";
  if (host) return { lead: embedded ? "An embedded page at " : "", host, tail };
  return { lead: embedded ? "An embedded page on this page" : "This page", tail };
}

/** A certificate of the person's that a site asked for, as the card lists it. */
export type CardCertificate = { subject: string; issuer: string; expires: string };

export type PageDialogProps = {
  /**
   * `alert` and `confirm` are the page's own; `app` is a link that opens another app (`message` is the link); `certificate` is a site asking
   * for one of the person's certificates (`certificates`, and no message).
   */
  type: "alert" | "confirm" | "app" | "certificate";
  /** `app`: the app that opens the link, by its name; none known: "another app". */
  app?: string;
  /** `certificate`: the certificates the site will take, from the person's Keychain. */
  certificates?: CardCertificate[];
  /** `certificate`: the row chosen when the card opens (design preview; the app starts on the first). */
  chosen?: number;
  source: PageDialogSource;
  /** The page's words, already cleaned and cut to the limit by the main process. Plain text, never markup. */
  message: string;
  /** The second dialog of a page, or a later one: offers "Don’t allow more dialogs from this page". */
  repeat?: boolean;
  /** The checkbox starts ticked (design preview only; the app starts unticked). */
  ticked?: boolean;
  /**
   * Design preview only: draws the keyboard ring on one control (the person tabbed to it). OK has the keyboard when the card opens, but as on a
   * Mac the ring shows only once the keyboard is used (:focus-visible); until then the default button is the filled one. In the app in the
   * background nothing has the keyboard, so no ring either.
   */
  focused?: "ok" | "cancel" | "check";
  /** Design preview only: draws one button hovered. */
  hover?: "ok" | "cancel";
  /** The app: the person answered. An alert always answers OK; Esc is Cancel, or OK for an alert. `choice`: the certificate chosen. */
  onAnswer?: (accept: boolean, stopMore: boolean, choice?: number) => void;
  /**
   * The app: OK takes the keyboard when the card opens (nothing is moved when the window is in the background). False while the person types an
   * address: the card waits beside the typing, and when it turns true OK takes the keyboard only if nothing else in the app has it.
   */
  autoFocus?: boolean;
  /** The app: for this long after the card appears, clicks and Return answer nothing (`PAGE_DIALOG_GUARD_MS`). The design preview has none. */
  guardMs?: number;
  /**
   * The app: the page had the keyboard when it asked. The app's page then still names the field that had it before, which nobody is typing in;
   * without it, a card that opens while the person types in the app (the composer) leaves the keyboard there.
   */
  pageKeys?: boolean;
};

export function PageDialog({
  type,
  app,
  certificates = [],
  chosen = 0,
  source,
  message,
  repeat,
  ticked,
  focused,
  hover,
  onAnswer,
  autoFocus,
  guardMs = 0,
  pageKeys,
}: PageDialogProps) {
  const id = useId();
  const stop = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  const [scrolls, setScrolls] = useState(false);
  const [more, setMore] = useState(false);
  const { lead, host, tail } = dialogTitle(source, { type, app });
  const [choice, setChoice] = useState(chosen);
  // A card is a new one for every dialog (the app gives it a key), so the first moment starts again with each.
  const [ready, setReady] = useState(guardMs <= 0);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setReady(true), guardMs);
    return () => clearTimeout(timer);
  }, [ready, guardMs]);
  // The typing ended with the card up: OK takes the keyboard, with a first moment of its own, so the Return that ended it answers nothing.
  const waited = useRef(!autoFocus);
  // Whether OK takes the keyboard as the card opens. Decided once, before React moves anything.
  const [takes] = useState(() => Boolean(autoFocus) && (pageKeys === true || !typing()));
  useEffect(() => {
    if (!autoFocus) {
      waited.current = true;
      return;
    }
    if (!waited.current) return;
    // Not at once: this runs inside the field's blur, before what was clicked (the composer, or a button here) has the keyboard.
    const timer = setTimeout(() => {
      waited.current = false;
      if (document.activeElement && document.activeElement !== document.body) return;
      if (guardMs > 0) setReady(false);
      ok.current?.focus();
    });
    return () => clearTimeout(timer);
  }, [autoFocus, guardMs]);
  const answer = (accept: boolean) =>
    type === "certificate"
      ? onAnswer?.(accept, Boolean(stop.current?.checked), choice)
      : onAnswer?.(accept, Boolean(stop.current?.checked));
  // What a click or Return does: not before the first moment is over.
  const press = (accept: boolean) => {
    if (ready) answer(accept);
  };
  const pv = (name: "ok" | "cancel" | "check") =>
    focused === name ? "focus" : hover === name ? "hover" : undefined;
  const measure = () => {
    const element = body.current;
    if (!element) return;
    setScrolls(element.scrollHeight > element.clientHeight + 1);
    setMore(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
  };
  // A long message scrolls inside its block, so the block is reachable by keyboard and shows that there is more below.
  useLayoutEffect(measure, [message]);
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    // A key held down when the card opened, or repeating, never answers it: on a button, a repeating Return would press it after the first moment.
    if (event.repeat) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      answer(type === "alert");
    } else if (event.key === "Enter" && (event.target as HTMLElement).tagName !== "BUTTON") {
      // Return is OK wherever the keyboard is in the card, except on a button, which presses itself (and is a click, held back as one).
      event.preventDefault();
      press(true);
    }
  };
  return (
    <div
      className="br-dlg"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={id + "t"}
      aria-describedby={message ? id + "m" : undefined}
      data-page-dialog=""
      data-type={type}
      onKeyDown={onAnswer ? keys : undefined}
    >
      <header className="br-dlg-head">
        <Globe size={14} aria-hidden="true" />
        <h2 id={id + "t"}>
          {host && lead && <span className="br-dlg-lead">{lead}</span>}
          {!host && lead}
          {host && (
            <bdi dir="ltr">
              {source.insecure && <span className="br-dlg-scheme">http://</span>}
              <b>{host}</b>
            </bdi>
          )}
          <span className="br-dlg-says">{tail}</span>
        </h2>
        {source.insecure && <span className="br-dlg-sec">Not Secure</span>}
      </header>
      {type === "certificate" ? (
        <div className="br-dlg-certs" role="radiogroup" aria-label="Certificates">
          {certificates.map((certificate, index) => (
            <label key={index} className="br-dlg-cert" data-chosen={index === choice || undefined}>
              <input
                type="radio"
                name={id + "c"}
                checked={index === choice}
                onChange={() => setChoice(index)}
              />
              <span className="br-dlg-cert-text">
                <span className="br-dlg-cert-name">{certificate.subject}</span>
                <span className="br-dlg-cert-meta">
                  {certificate.issuer} · expires {certificate.expires}
                </span>
              </span>
            </label>
          ))}
        </div>
      ) : message ? (
        <div
          ref={body}
          id={id + "m"}
          className="br-dlg-msg"
          tabIndex={scrolls ? 0 : undefined}
          data-more={more || undefined}
          onScroll={measure}
        >
          {message}
        </div>
      ) : (
        <p className="br-dlg-none">No message</p>
      )}
      {repeat && (
        <label className="br-dlg-check" data-preview={pv("check")}>
          <input ref={stop} type="checkbox" defaultChecked={ticked} />
          <span>Don’t allow more dialogs from this page</span>
        </label>
      )}
      <footer className="br-dlg-foot">
        {type !== "alert" && (
          <Button
            type="button"
            variant="outline"
            className="br-dlg-button"
            data-preview={pv("cancel")}
            onClick={() => press(false)}
          >
            Cancel
          </Button>
        )}
        <Button
          type="button"
          className="br-dlg-button"
          data-default=""
          data-preview={pv("ok")}
          ref={ok}
          autoFocus={takes}
          onClick={() => press(true)}
        >
          {type === "app"
            ? app
              ? `Open ${app}`
              : "Open"
            : type === "certificate"
              ? "Continue"
              : "OK"}
        </Button>
      </footer>
    </div>
  );
}
