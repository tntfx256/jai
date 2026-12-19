import * as React from "react";
import { History } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@jai/ui/components/ui/alert-dialog";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import type { PaneTab } from "./InspectorPanes";
import { RunsPane, deleteRunText, type RunData } from "./Schedules";
import {
  deleteScheduleRun,
  runAgain,
  runData,
  scheduleOf,
  useSchedulesOverview,
  whenText,
} from "./SchedulesHost";

/**
 * A schedule's runs in the inspector, beside its page (docs/design/schedule-detail.md): open one, ask the schedule's chat about it, run it
 * again, or delete it (after asking). Mounted while the inspector holds it; it reads the runs again when schedules change.
 */

export const scheduleRunsTab: PaneTab = { id: "runs", label: "Runs", Icon: History };

export function ScheduleRunsHost({
  scheduleId,
  onOpenChat,
  onAskRun,
}: {
  scheduleId: string;
  /** Opens a run's chat. */
  onOpenChat: (chatId: string) => void;
  /** Asks the schedule's chat about a run: the app shows that chat. */
  onAskRun: (schedule: { id: string; name: string }, run: RunData) => void;
}) {
  const { revision } = useSchedulesOverview(false);
  const [detail, setDetail] = React.useState<Awaited<ReturnType<typeof scheduleOf>> | null>(null);
  const [deleting, setDeleting] = React.useState<RunData | null>(null);
  const [error, setError] = React.useState("");
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const asked = React.useRef<ReturnType<typeof deleteRunText> | null>(null);
  React.useEffect(() => {
    let live = true;
    scheduleOf(scheduleId)
      .then((next) => live && setDetail(next))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [scheduleId, revision]);
  if (!detail || detail.schedule.id !== scheduleId) return null;
  const { schedule } = detail;
  const runs = detail.runs.map((run) => runData(run, schedule));
  const fail = (work: Promise<unknown>) =>
    void work.then(() => setError("")).catch((e) => setError(cleanIpcErrorMessage(e)));
  // The words stay while the dialog closes.
  if (deleting) asked.current = deleteRunText(deleting);
  const text = asked.current;
  return (
    <>
      {error && (
        <p className="sc-hint" data-error role="alert">
          {error}
        </p>
      )}
      <RunsPane
        runs={runs}
        enabled={schedule.enabled}
        next={whenText(schedule.next)}
        onOpenRun={(run) => run.chatId && onOpenChat(run.chatId)}
        onRunAgain={(run) => fail(runAgain(schedule.id, run.id))}
        onAskRun={(run) => onAskRun({ id: schedule.id, name: schedule.name }, run)}
        onDeleteRun={setDeleting}
      />
      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent initialFocus={cancelRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>{text?.title}</AlertDialogTitle>
            <AlertDialogDescription>{text?.body}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={cancelRef}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const run = deleting;
                setDeleting(null);
                if (run) fail(deleteScheduleRun(run.id));
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
