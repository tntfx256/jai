import * as React from "react";
import { fuzzy } from "@jai/engine/fuzzy";
import { baseName } from "@jai/plugin-api/refs";
import { chatStore } from "./chatStore";
import type { FoundPath } from "./filesApi";
import { addPathToContext, addRef, newRefId } from "./refStore";
import { Marked, RefPicker, type PickerGroup } from "./Refs";
import { afterPick, refTrigger } from "./refTrigger";
import { eventRef, type CardData } from "./PlannerCards";
import type { PlannerDrag } from "./Planner";
import { addDay } from "./plannerDates";

const noSubscription = () => () => {};

type CardApi = { card(tool: string, args: Record<string, unknown>): Promise<CardData> };

/** What the composer asks of whatever is helping with what is typed. */
export type ComposerAssist = {
  /** True when the key was the list's: the field does nothing more with it. */
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Where the caret is in `value`, or -1 when the field lost the focus. */
  onCaret: (value: string, caret: number) => void;
  listId?: string;
};

export function when(time: string | undefined, now = new Date()): string {
  if (!time) return "";
  const then = new Date(time);
  const day = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (Number.isNaN(days)) return "";
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 14) return "last week";
  return then.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The coming week's events and the open todos, from the Planner's store, as refs. */
async function plannerItems(): Promise<PlannerDrag[]> {
  const planner = (window as unknown as { jai?: { planner?: CardApi } }).jai?.planner;
  if (!planner) return [];
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const [events, todos] = await Promise.all([
    planner.card("calendar_read", { from: today, to: addDay(today, 6) }),
    planner.card("todo_read", {}),
  ]);
  return [
    ...events.events.map(eventRef),
    ...todos.todos
      .filter((t) => !t.done)
      .map((t) => ({
        kind: "todo" as const,
        key: t.key,
        day: t.due,
        title: t.title,
        meta: [t.due, `${t.list} · ${t.account}`].filter(Boolean).join(" · "),
      })),
  ];
}

const named = (text: string, query: string) => {
  const match = query ? fuzzy(query, text) : null;
  return match ? <Marked text={text} positions={match.positions} /> : undefined;
};

/**
 * The "@" and "/" lists (docs/design/refs.md): the text field keeps the focus and the caret says what is looked for. Picking takes the
 * typed "@…" out of the draft and adds a chip; an "@" pick leaves the thing's name where it was typed, so the sentence still reads.
 */
export function useRefPicker({
  chatId,
  draft,
  onDraftChange,
}: {
  chatId: string;
  draft: string;
  onDraftChange: (text: string) => void;
}): { list: React.ReactNode; assist: ComposerAssist } {
  const listId = React.useId();
  const [caret, setCaret] = React.useState(-1);
  const [dismissed, setDismissed] = React.useState<number | null>(null);
  const [active, setActive] = React.useState("");
  const field = React.useRef<HTMLTextAreaElement | null>(null);
  const trigger = caret < 0 ? null : refTrigger(draft, Math.min(caret, draft.length));
  const query = trigger?.query ?? "";
  const open = Boolean(trigger) && dismissed !== trigger?.start;
  const mention = open && trigger?.char === "@";
  const slash = open && trigger?.char === "/";

  React.useEffect(() => {
    setCaret(-1);
    setDismissed(null);
  }, [chatId]);
  React.useEffect(() => {
    if (!trigger) setDismissed(null);
  }, [Boolean(trigger)]);

  // The chat list is followed only while "@" is open, so the session view is not drawn again for every chat's change.
  const summaries = React.useSyncExternalStore(
    mention ? chatStore.subscribeList : noSubscription,
    chatStore.getSummaries,
  );
  const [files, setFiles] = React.useState<{ chatId: string; query: string; found: FoundPath[] }>({
    chatId: "",
    query: "",
    found: [],
  });
  React.useEffect(() => {
    if (!mention || !query) return;
    let stale = false;
    const timer = setTimeout(() => {
      const answer = window.jai?.searchFiles?.(chatId, query);
      void Promise.resolve(answer)
        .then((result) => {
          if (!stale)
            setFiles({ chatId, query, found: result?.ok ? result.found.slice(0, 6) : [] });
        })
        .catch(() => {
          if (!stale) setFiles({ chatId, query, found: [] });
        });
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [chatId, mention, query]);

  const [skills, setSkills] = React.useState<{ name: string; description: string }[]>([]);
  React.useEffect(() => {
    if (!slash) return;
    let stale = false;
    void Promise.resolve(window.jai?.listSkills?.(chatId))
      .then((found) => {
        if (!stale) setSkills(found ?? []);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [chatId, slash]);

  // In the Planner's chat, the events of the coming week and the open todos come first.
  const inPlanner = Boolean(summaries.find((chat) => chat.id === chatId)?.planner);
  const [items, setItems] = React.useState<PlannerDrag[]>([]);
  React.useEffect(() => {
    if (!mention || !inPlanner) return;
    let stale = false;
    void plannerItems()
      .then((found) => !stale && setItems(found))
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [mention, inPlanner]);

  const groups: PickerGroup[] = [];
  const titles = new Map<string, string>();
  const picked = new Map<string, PlannerDrag>();
  if (mention) {
    const inView = items.filter((item) => !query || fuzzy(query, item.title)).slice(0, 8);
    for (const item of inView) picked.set(`${item.kind}:${item.key}`, item);
    if (inView.length)
      groups.push({
        heading: "Events and todos",
        rows: inView.map((item) => ({
          id: `${item.kind}:${item.key}`,
          kind: item.kind,
          name: item.title,
          label: named(item.title, query),
          meta: item.meta,
        })),
      });
    const others = summaries.filter(
      (chat) => chat.id !== chatId && chat.role !== "agent" && !chat.planner,
    );
    const chats = query
      ? others
          .map((chat) => ({ chat, match: fuzzy(query, chat.title) }))
          .filter((entry) => entry.match)
          .sort((a, b) => b.match!.score - a.match!.score)
          .slice(0, 6)
          .map((entry) => entry.chat)
      : [...others]
          .sort((a, b) => String(b.lastUsedAt).localeCompare(String(a.lastUsedAt)))
          .slice(0, 8);
    for (const chat of chats) titles.set(chat.id, chat.title);
    if (chats.length)
      groups.push({
        heading: query ? "Chats" : "Recent chats",
        rows: chats.map((chat) => ({
          id: `chat:${chat.id}`,
          kind: "chat",
          name: chat.title,
          label: named(chat.title, query),
          meta: when(chat.lastUsedAt ? String(chat.lastUsedAt) : undefined),
        })),
      });
    // The last answer stays while the next is on its way, so the list does not jump at each letter.
    // Only this folder's, and only those that still match what is typed: Return must not pick something stale.
    const found =
      query && files.chatId === chatId ? files.found.filter((item) => fuzzy(query, item.path)) : [];
    if (found.length)
      groups.push({
        heading: "Files and folders",
        rows: found.map((item) => ({
          id: `${item.kind}:${item.path}`,
          kind: item.kind,
          name: baseName(item.path),
          label: named(baseName(item.path), query),
          meta: item.path.split("/").slice(0, -1).join("/"),
        })),
      });
  }
  if (slash) {
    const found = skills.filter((skill) => !query || fuzzy(query, skill.name));
    if (found.length)
      groups.push({
        heading: "Skills",
        rows: found.map((skill) => ({
          id: `skill:${skill.name}`,
          kind: "skill",
          name: `/${skill.name}`,
          meta: skill.description,
        })),
      });
  }

  const rows = groups.flatMap((group) => group.rows.map((row) => row.id));
  const current = rows.includes(active) ? active : (rows[0] ?? "");
  const searching = mention && Boolean(query) && (files.query !== query || files.chatId !== chatId);
  const nothing = mention && !rows.length && Boolean(query) && !searching;

  const pick = (rowId: string) => {
    if (!trigger) return;
    const at = rowId.indexOf(":");
    const kind = rowId.slice(0, at);
    const value = rowId.slice(at + 1);
    const name =
      trigger.char === "@" && kind !== "skill"
        ? groups.flatMap((group) => group.rows).find((row) => row.id === rowId)?.name
        : undefined;
    const { text, caret: next } = afterPick(draft, trigger, name);
    onDraftChange(text);
    setCaret(next);
    requestAnimationFrame(() => field.current?.setSelectionRange(next, next));
    const item = picked.get(rowId);
    if (item) addRef(chatId, { id: newRefId(), ...item });
    else if (kind === "chat")
      addRef(chatId, {
        id: newRefId(),
        kind: "chat",
        chatId: value,
        title: titles.get(value) ?? "Chat",
      });
    else if (kind === "skill") addRef(chatId, { id: newRefId(), kind: "skill", name: value });
    else if (kind === "file" || kind === "folder") void addPathToContext(chatId, value, kind);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    field.current = event.currentTarget;
    if (!open || event.nativeEvent.isComposing) return false;
    const listed = rows.length > 0 || nothing;
    if (event.key === "Escape" && listed) {
      event.preventDefault();
      event.stopPropagation();
      setDismissed(trigger!.start);
      return true;
    }
    // While "@" is open or still looking, Return never sends.
    if (event.key === "Enter" && !event.shiftKey && (listed || searching)) {
      event.preventDefault();
      if (rows.length) pick(current);
      return true;
    }
    if (!rows.length) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive(rows[(rows.indexOf(current) + step + rows.length) % rows.length]);
      return true;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      pick(current);
      return true;
    }
    return false;
  };

  const shown = open && (rows.length > 0 || nothing);
  return {
    list: shown ? (
      <RefPicker
        id={listId}
        label={slash ? "Skills" : "Add context"}
        groups={groups}
        active={current}
        empty={nothing ? `No chats or files match “${query}”.` : undefined}
        onPick={pick}
        onActive={setActive}
      />
    ) : null,
    assist: {
      onKeyDown,
      onCaret: (_value, at) => setCaret(at),
      ...(shown ? { listId } : {}),
    },
  };
}
