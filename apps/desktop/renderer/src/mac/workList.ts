export type WorkKind = "job" | "agent";

/** Keep successful and stopped work in history, plus failed jobs. Failed or blocked agents stay visible. */
export function splitWork<T extends { state: string; archived?: boolean }>(
  kind: WorkKind,
  items: readonly T[],
) {
  const current: T[] = [];
  const completed: T[] = [];
  for (const item of items) {
    if (item.archived) continue;
    const over =
      item.state === "done" ||
      item.state === "stopped" ||
      (kind === "job" && item.state === "failed");
    (over ? completed : current).push(item);
  }
  return { current, completed };
}

export type ArchiveTarget = {
  kind: WorkKind;
  id: string;
  next?: string;
  completed: boolean;
};

/** Restore archive focus within the same group, not across the disclosure. */
export function archiveTarget<T extends { id: string; state: string; archived?: boolean }>(
  kind: WorkKind,
  items: readonly T[],
  id: string,
): ArchiveTarget {
  const { current, completed } = splitWork(kind, items);
  const inHistory = completed.some((item) => item.id === id);
  const group = inHistory ? completed : current;
  const at = group.findIndex((item) => item.id === id);
  return {
    kind,
    id,
    next: at < 0 ? undefined : (group[at + 1] ?? group[at - 1])?.id,
    completed: inHistory,
  };
}
