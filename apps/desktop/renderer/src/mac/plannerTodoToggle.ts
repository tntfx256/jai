/** A write's lifetime is shared, but whether a row has caught up belongs to each read. */
export type ToggleTodo = {
  id: string;
  title: string;
  done?: boolean;
  copies?: number;
  todoAccount?: string;
  overdueKey?: string;
  shared?: boolean;
  readOnly?: "reminders";
};
export type TodoReceipt = { revision: number; copies?: string[] };
export type TodoToggle = {
  number: number;
  todo: ToggleTodo;
  done: boolean;
  origin?: string;
  batch: number;
  receipt?: TodoReceipt;
  state: "saving" | "confirmed" | "check" | "transport";
};

export const toggleKey = (todo: ToggleTodo) =>
  todo.copies && todo.overdueKey ? todo.overdueKey : todo.id;
type Target = Pick<ToggleTodo, "id" | "overdueKey" | "copies" | "done">;
const bulk = (todo: Target) => !todo.done && Boolean(todo.copies);
const sameGroup = (a: Target, b: Target) => Boolean(a.overdueKey && a.overdueKey === b.overdueKey);

/** The row stands for the write's target, not merely an overlapping action the row could start. */
export const matchesToggle = (change: TodoToggle, todo: Target) =>
  change.todo.id === todo.id || (bulk(change.todo) && sameGroup(change.todo, todo));

/** A bulk action also conflicts with a write to any individual overdue copy, in either order. */
export const overlapsToggle = (change: TodoToggle, todo: Target) =>
  matchesToggle(change, todo) || (bulk(todo) && sameGroup(change.todo, todo));

export function todoBlock(
  changes: Iterable<TodoToggle>,
  todo: ToggleTodo,
  checked?: ReadonlySet<number>,
) {
  for (const change of changes) {
    if (
      overlapsToggle(change, todo) &&
      (change.state === "saving" || !checked?.has(change.number))
    ) {
      return change;
    }
  }
  return undefined;
}
