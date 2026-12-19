// The Planner's IPC channels, the window's own reads and writes (Mac only: the capability they call is @jai/accounts' createPlanner).
import type { Planner } from "@jai/accounts/planner";

export function registerPlanner(
  planner: Planner,
  handle: (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void,
) {
  handle("jai:planner-write", (_e, tool, args) => planner.windowWrite(tool, args));
  handle("jai:planner-item", (_e, key) => planner.windowItem(key));
  handle("jai:planner-choices", () => planner.windowChoices());
  handle("jai:planner-card", (_e, tool, args, freshTodos) =>
    planner.windowCard(tool, args, freshTodos),
  );
}
