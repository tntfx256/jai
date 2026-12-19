import { useShown } from "./KeptPanes";
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import {
  CalendarDays,
  FolderTree,
  GraphStar,
  Globe,
  ListTodo,
  PanelRight,
  SquareTerminal,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";

export type PaneTab = {
  id: string;
  label: string;
  Icon: LucideIcon;
  /** Its View menu shortcut, as the tooltip writes it and as assistive technology reads it. */
  shortcut?: { text: string; keys: string };
  /** A dot on the icon while something is happening in the pane, such as an agent working in the Browser ("an agent is working here"). It is named for screen readers. */ status?: string;
};

/** The Planner's page has these two before the others (docs/design/planner-panes.md). */
export const calendarTab: PaneTab = { id: "calendar", label: "Calendar", Icon: CalendarDays };
export const todosTab: PaneTab = { id: "todos", label: "Todos", Icon: ListTodo };

/** The inspector's tabs: the Agents are in every chat, also one that has none (docs/design/agents-tab.md); the Browser follows. */
export const agentsTab: PaneTab = { id: "agents", label: "Agents", Icon: GraphStar };
export const browserTab: PaneTab = {
  id: "browser",
  label: "Browser",
  Icon: Globe,
  shortcut: { text: "⇧⌘L", keys: "Meta+Shift+L" },
};
export const filesTab: PaneTab = {
  id: "files",
  label: "Files",
  Icon: FolderTree,
  shortcut: { text: "⇧⌘E", keys: "Meta+Shift+E" },
};
export const terminalTab: PaneTab = {
  id: "terminal",
  label: "Terminal",
  Icon: SquareTerminal,
  shortcut: { text: "⌃`", keys: "Control+`" },
};

/**
 * The titlebar's right end: the toggle for the inspector (⇧⌘B), then one icon per pane to its right.
 * Choosing a pane while the sidebar is closed opens it on that pane; choosing the pane on show closes the sidebar, as its toggle does (the
 * Browser's page lives on in the main process). The arrow keys only move between panes.
 */
export function PaneActions({
  tabs,
  active,
  open,
  onSelect,
  onToggle,
  previewTip,
}: {
  tabs: PaneTab[];
  active: string;
  open: boolean;
  onSelect: (id: string) => void;
  onToggle: () => void;
  /** Design preview only: draws one control's tooltip. */
  previewTip?: string;
}) {
  const label = open ? "Hide Inspector" : "Show Inspector";
  const tip = (text: string, key?: string) =>
    previewTip === (key ?? text) ? (
      <span className="ws-toolbar-tip" role="tooltip">
        {text}
      </span>
    ) : null;
  return (
    <div className="ws-titlebar-actions">
      <span className="ws-tip-anchor">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="ws-inspector-toggle"
          aria-label={label}
          aria-pressed={open}
          aria-keyshortcuts="Meta+Shift+B"
          title={`${label} (⇧⌘B)`}
          onClick={onToggle}
        >
          <PanelRight aria-hidden="true" />
        </Button>
        {tip(`${label} ⇧⌘B`, "toggle")}
      </span>
      <div role="tablist" aria-label="Panes" className="ws-pane-tabs">
        {tabs.map(({ id, label: name, Icon, status, shortcut }) => (
          <span key={id} className="ws-tip-anchor">
            <button
              type="button"
              role="tab"
              id={`pane-tab-${id}`}
              aria-controls={`pane-${id}`}
              aria-label={status ? `${name}, ${status}` : name}
              aria-keyshortcuts={shortcut?.keys}
              title={shortcut ? `${name} (${shortcut.text})` : name}
              aria-selected={open && id === active}
              tabIndex={id === active ? 0 : -1}
              className="ws-pane-tab"
              onClick={() => (open && id === active ? onToggle() : onSelect(id))}
              onKeyDown={(event) => {
                const index = tabs.findIndex((tab) => tab.id === id);
                const next =
                  event.key === "ArrowRight"
                    ? tabs[(index + 1) % tabs.length]
                    : event.key === "ArrowLeft"
                      ? tabs[(index - 1 + tabs.length) % tabs.length]
                      : null;
                if (!next) return;
                event.preventDefault();
                onSelect(next.id);
                requestAnimationFrame(() =>
                  document.getElementById(`pane-tab-${next.id}`)?.focus(),
                );
              }}
            >
              <Icon size={16} aria-hidden="true" />
              {status && <i className="ws-pane-dot" aria-hidden="true" />}
            </button>
            {tip(shortcut ? `${name} ${shortcut.text}` : name, id)}
          </span>
        ))}
      </div>
    </div>
  );
}

/** A pane of the right sidebar: an inset box inside the chat's container. It carries no title; the titlebar's pane icon names it. */
export function InspectorPane({
  id,
  label,
  children,
  flush,
}: {
  id: string;
  label: string;
  children: ReactNode;
  /** No padding: the pane draws to the panel's edges (the Browser). */ flush?: boolean;
}) {
  const shown = useShown();
  return (
    <section
      className="ws-inspector-body"
      data-flush={flush || undefined}
      role="tabpanel"
      id={shown ? `pane-${id}` : undefined}
      aria-labelledby={`pane-tab-${id}`}
      aria-label={label}
    >
      {children}
    </section>
  );
}
