// What a chat screen reads besides the store: the tool calls of the open chat, the models, how a tool is named, and following the
// end of a transcript. (docs/mobile-step-3-plan.md, P4b)
import * as React from "react";
import type { ToolActivityEntry } from "@jai/plugin-api/contracts";
import { matchesModelSelection, modelGroups, modelKey, modelLabel } from "@jai/plugin-api/models";
import { toolInfo } from "@jai/working-sign/tool-info";
import type { ModelRow } from "@jai/phone-ui/chat-parts";
import type { PhoneChange } from "../host/bridge.ts";
import type { PhoneState } from "./state.ts";
import { PHONE_TOOLS } from "./tool-words.ts";

/** The tool calls of one chat by the message that made them, kept current while the chat runs. A stale answer is dropped. */
export function useToolsByMessage(
  state: PhoneState,
  chatId: string,
): Map<string, ToolActivityEntry[]> {
  const { bridge, client } = state;
  const [entries, setEntries] = React.useState<{ chatId: string; list: ToolActivityEntry[] }>();
  React.useEffect(() => {
    let live = true;
    let request = 0;
    const refresh = async () => {
      const mine = ++request;
      const list = await bridge.toolActivity(chatId).catch(() => [] as ToolActivityEntry[]);
      if (live && mine === request) setEntries({ chatId, list });
    };
    const off = client.onChange((change: PhoneChange) => {
      if (change.kind !== "chat") return;
      const { chatId: id, type } = change.event;
      if (id === chatId && (type === "tool-activity" || type === "decision")) void refresh();
    });
    void refresh();
    return () => {
      live = false;
      off();
    };
  }, [bridge, client, chatId]);
  return React.useMemo(() => {
    const byMessage = new Map<string, ToolActivityEntry[]>();
    if (entries?.chatId === chatId)
      for (const entry of entries.list) {
        const list = byMessage.get(entry.messageId) ?? [];
        list.push(entry);
        byMessage.set(entry.messageId, list);
      }
    return byMessage;
  }, [entries, chatId]);
}

/** A tool call's text on a row: its name in words, and when it did not finish, how it ended. */
export function toolText(entry: Pick<ToolActivityEntry, "name" | "status">): string {
  const info = toolInfo(entry.name);
  const label =
    PHONE_TOOLS[entry.name] ??
    (info.category !== null
      ? info.label
      : entry.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()));
  if (entry.status === "running") return `${label}…`;
  if (entry.status === "error") return `${label}: failed`;
  if (entry.status === "interrupted") return `${label}: stopped`;
  return label;
}

type Route = Parameters<typeof modelLabel>[0] & { id: string };

export type ModelChoice = {
  /** The chip's text. */
  chip: string;
  rows: ModelRow[];
};

/** The chip and the sheet's rows for what `routes()` lists and what the chat has chosen (`automatic`, or a model's key). */
export function modelChoice(routes: readonly Route[], preferred: string): ModelChoice {
  const chosen = preferred || "automatic";
  const groups = modelGroups(routes);
  const rows: ModelRow[] = [
    {
      key: "automatic",
      name: "Automatic",
      detail: "Picks a model for each message",
      on: chosen === "automatic",
    },
    ...groups.flatMap((group) =>
      group.models.map((route) => ({
        key: modelKey(route),
        name: modelLabel(route),
        detail: group.label,
        on: chosen !== "automatic" && matchesModelSelection(route as never, chosen),
      })),
    ),
  ];
  // A route of a provider the picker has no group for is still a model the phone can use: listed under its provider's id.
  const grouped = new Set(groups.flatMap((group) => group.models.map((route) => modelKey(route))));
  for (const route of routes)
    if (!grouped.has(modelKey(route))) {
      grouped.add(modelKey(route));
      rows.push({
        key: modelKey(route),
        name: modelLabel(route),
        detail: route.provider,
        on: chosen !== "automatic" && matchesModelSelection(route as never, chosen),
      });
    }
  const match = rows.find((row) => row.on);
  return { chip: match ? match.name : "Model unavailable", rows };
}

/** The routes the phone can use: read once, and again when an account changes or a reply ends. */
export function useRoutes(state: PhoneState): readonly Route[] | undefined {
  const { bridge, client } = state;
  const [routes, setRoutes] = React.useState<readonly Route[]>();
  React.useEffect(() => {
    let live = true;
    const read = () =>
      void bridge.routes().then(
        (list) => live && setRoutes(list as readonly Route[]),
        () => {},
      );
    const off = client.onChange((change: PhoneChange) => {
      if (change.kind === "accounts") read();
      else if (change.kind === "chat" && ["completed", "error"].includes(change.event.type)) read();
    });
    read();
    return () => {
      live = false;
      off();
    };
  }, [bridge, client]);
  return routes;
}

/**
 * Keeps a scrolling element at its end while its content grows (a reply streaming), unless the person has scrolled up; scrolling back to
 * the end follows again. Returns the ref for the element and a `key` that changes when the content does.
 */
export function useStickToEnd(change: unknown) {
  const ref = React.useRef<HTMLDivElement>(null);
  const stuck = React.useRef(true);
  const onScroll = React.useCallback(() => {
    const el = ref.current;
    if (el) stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }, []);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  }, [change]);
  // The keyboard opening shrinks the element: the end stays in view unless the person had scrolled up.
  React.useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, onScroll };
}
