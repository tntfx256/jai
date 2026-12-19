import { Button } from "@jai/ui/components/ui/button";
import type { CoordinationInbox } from "@jai/plugin-api/contracts";
import { waitingTitle } from "./notificationRules";

/** Whether the line shows: reports wait and JAI is not answering them by itself. */
export const showsResume = (inbox: CoordinationInbox, resuming: boolean) =>
  inbox.waiting === "loop" || inbox.waiting === "pending" || resuming;

/**
 * Agent reports, and background jobs' ends, that wait for the person (docs/design/reports-inbox.md): one line with Resume, above the composer, and nothing at any
 * other time. The reports themselves are in the transcript once read, and each agent has its own in the Agents pane.
 */
export function ReportsInbox({
  inbox,
  onResume,
  resuming,
}: {
  inbox: CoordinationInbox;
  onResume: () => void;
  resuming: boolean;
}) {
  if (!showsResume(inbox, resuming)) return null;
  return (
    <section className="ws-inbox" aria-label="Reports waiting">
      <span className="ws-inbox-status" role="status">
        {resuming
          ? "Resuming reports…"
          : inbox.waiting === "loop"
            ? `${waitingTitle(inbox.items)} · paused: going in circles`
            : waitingTitle(inbox.items)}
      </span>
      <Button type="button" variant="outline" size="xs" disabled={resuming} onClick={onResume}>
        Resume
      </Button>
    </section>
  );
}
