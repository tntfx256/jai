import * as React from "react";
import { ChevronDown, FolderPlus, Plus, Puzzle, Settings } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import bird from "../bird.svg";
import { GHOST_MARK_TIP } from "./AppearanceRows";

export type CreationKind = "chat" | "folder";

/** Whether Ghost mode is on: JaiApp sets `data-ghost-mode` on the page's root, which fades the bird (styles/04-settings-chat.css). */
function useGhostMode() {
  return React.useSyncExternalStore(
    (notify) => {
      const observer = new MutationObserver(notify);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-ghost-mode"],
      });
      return () => observer.disconnect();
    },
    () => document.documentElement.hasAttribute("data-ghost-mode"),
    () => false,
  );
}

export function JaiMenu({
  onCreate,
  onPlugins,
  onSettings,
}: {
  onCreate: (kind: CreationKind, trigger?: HTMLElement) => void;
  onPlugins?: (trigger: HTMLElement | null) => void;
  onSettings: (trigger: HTMLElement | null) => void;
}) {
  const trigger = React.useRef<HTMLButtonElement>(null);
  const handoff = React.useRef(false);
  const ghost = useGhostMode();

  function create(kind: CreationKind) {
    handoff.current = true;
    onCreate(kind, trigger.current ?? undefined);
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) handoff.current = false;
      }}
    >
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="sm"
            className="ws-brand-menu"
            aria-label={ghost ? "JAI menu, Ghost Mode on" : "JAI menu"}
            title={ghost ? GHOST_MARK_TIP : undefined}
          />
        }
      >
        <span className="ws-bird" aria-hidden="true" dangerouslySetInnerHTML={{ __html: bird }} />
        JAI
        <ChevronDown className="size-3 text-muted-foreground" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-auto min-w-48" finalFocus={() => !handoff.current}>
        <DropdownMenuItem onClick={() => create("chat")} aria-keyshortcuts="Meta+N">
          <Plus aria-hidden="true" /> New Chat <DropdownMenuShortcut>⌘N</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => create("folder")} aria-keyshortcuts="Meta+Shift+N">
          <FolderPlus aria-hidden="true" /> New Folder{" "}
          <DropdownMenuShortcut>⇧⌘N</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {onPlugins && (
          <DropdownMenuItem
            onClick={() => {
              handoff.current = true;
              onPlugins(trigger.current);
            }}
          >
            <Puzzle aria-hidden="true" /> Plugins…
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          onClick={() => {
            handoff.current = true;
            onSettings(trigger.current);
          }}
          aria-keyshortcuts="Meta+Comma"
        >
          <Settings aria-hidden="true" /> Settings… <DropdownMenuShortcut>⌘,</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
