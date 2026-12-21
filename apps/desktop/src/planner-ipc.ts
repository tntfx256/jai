// The Planner's IPC channels, the window's own reads and writes (Mac only: the capability they call is @jai/accounts' createPlanner).
export interface PlannerWindow {
  windowWrite(tool: unknown, args: unknown): unknown;
  windowItem(key: unknown): unknown;
  windowChoices(): unknown;
  windowCard(tool: unknown, args: unknown, freshTodos?: unknown): unknown;
}

export function registerPlanner(
  planner: PlannerWindow,
  handle: (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void,
) {
  handle("jai:planner-write", (_e, tool, args) => planner.windowWrite(tool, args));
  handle("jai:planner-item", (_e, key) => planner.windowItem(key));
  handle("jai:planner-choices", () => planner.windowChoices());
  handle("jai:planner-card", (_e, tool, args, freshTodos) =>
    planner.windowCard(tool, args, freshTodos),
  );
}
