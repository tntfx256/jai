import { useId, type Ref } from "react";
import { ArrowUp } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";

/**
 * The first thing in a transcript that shows only its latest messages: it shows the ones before them, and says how many are not on screen.
 * It sits above the first message, before the transcript's content, and goes when nothing is hidden. The count is a status beside the button,
 * not part of its label, so "142" is never read as "show 142". Design: docs/design/transcript-window.md.
 */
export function EarlierMessages({
  hidden,
  onShow,
  buttonRef,
  preview,
}: {
  /** How many earlier messages are not on screen. */
  hidden: number;
  onShow?: () => void;
  /** The button, so that the transcript can tell whether it has focus when it is clicked. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** Design preview only: draws the button hovered, focused or pressed. */
  preview?: "hover" | "focus" | "pressed";
}) {
  const count = useId();
  return (
    <div className="tw-earlier">
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size="sm"
        className="tw-earlier-button"
        aria-describedby={count}
        data-preview={preview}
        onClick={onShow}
      >
        <ArrowUp aria-hidden="true" data-icon="inline-start" />
        Show Earlier Messages
      </Button>
      <span id={count} className="tw-earlier-count">
        {hidden.toLocaleString()} not shown
      </span>
    </div>
  );
}
