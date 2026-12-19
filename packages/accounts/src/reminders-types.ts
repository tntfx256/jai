// What the Planner needs of Apple Reminders, apart from reading it (apps/desktop/src/reminders.ts, which runs the Mac's helper and stays
// in the desktop). The Planner takes Reminders as a source of todos through `RemindersSource`; the phone has none, and passes none.
import type { TodoRow } from "./planner-sources.ts";

/** The name its todos carry where another has its account's address, and the value `todo_read`'s `account` takes for it. */
export const REMINDERS_ACCOUNT = "Apple Reminders";
export const REMINDERS_LEFT_OUT =
  "Apple Reminders was not searched: left out by the account asked for.";

export type RemindersRead = {
  rows: TodoRow[];
  /** It was read: only then does it count as a source of todos. */
  counted: boolean;
  /** What `todo_read` says of it, so silence is never taken as "searched". */
  line: string;
  /** It is on and couldn't be read: what the Planner says. */
  problem: string | null;
  /** The helper was run for this answer. */
  fetched: boolean;
  asOf: number;
};

/** What the Planner calls: the desktop's `createReminders(...)` result is checked against this where it is made. */
export interface RemindersSource {
  read(options?: { done?: boolean; fresh?: boolean }): Promise<RemindersRead>;
}
