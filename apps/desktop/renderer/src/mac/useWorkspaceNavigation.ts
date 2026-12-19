import { useEffect, useRef, useState } from "react";
import { returnTo } from "./visible";
import { OVERLAY, isOpen, anyOf } from "./overlays";
import type { CreationKind } from "./JaiMenu";
import type { MacFrameHandle } from "./MacFrame";

export function useWorkspaceNavigation({
  blocked = false,
  shortcuts = true,
  initialCreation = null,
  initialSpotlight = false,
  onSettings,
}: {
  blocked?: boolean;
  shortcuts?: boolean;
  initialCreation?: CreationKind | null;
  initialSpotlight?: boolean;
  onSettings?: (trigger: HTMLElement | null) => void;
} = {}) {
  const frameRef = useRef<MacFrameHandle>(null);
  const creationFocus = useState(returnTo)[0];
  const spotlightFocus = useState(returnTo)[0];
  const [creation, setCreation] = useState(initialCreation);
  const [spotlight, setSpotlight] = useState(initialSpotlight);

  function changeCreation(kind: CreationKind | null, trigger?: HTMLElement | null) {
    if (kind) creationFocus.current = trigger === undefined ? focusedElement() : trigger;
    setCreation(kind);
  }

  useEffect(() => {
    if (!shortcuts) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!event.metaKey || event.altKey || event.ctrlKey || event.isComposing) return;
      const key = event.key.toLowerCase();
      const dialogOpen = blocked || isOpen(OVERLAY.chatActionDialog, OVERLAY.sidebarDialog);
      if (key === "," && !event.shiftKey && onSettings) {
        if (event.repeat || dialogOpen || creation || spotlight) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        onSettings(focusedElement());
        return;
      }
      if (key === "b" && event.shiftKey) {
        // ⇧⌘B shows or hides the right sidebar, where this chat has one.
        if (event.repeat || dialogOpen || creation || spotlight) return;
        if (!frameRef.current?.toggleInspector()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (key !== "n" && (event.shiftKey || (key !== "b" && key !== "k"))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || dialogOpen || creation) return;

      if (key === "k") {
        if (!spotlight) {
          const focused = focusedElement();
          if (!focused?.closest(anyOf(OVERLAY.dialogContent, OVERLAY.alertContent)))
            spotlightFocus.current = focused;
        }
        setSpotlight(!spotlight);
      } else if (key === "b") {
        if (!spotlight) frameRef.current?.toggleSidebar();
      } else {
        if (spotlight) setSpotlight(false);
        changeCreation(
          event.shiftKey ? "folder" : "chat",
          spotlight ? spotlightFocus.current : undefined,
        );
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [blocked, creation, onSettings, shortcuts, spotlight]);

  return {
    frameRef,
    creation,
    changeCreation,
    creationFocus,
    spotlight,
    closeSpotlight: () => setSpotlight(false),
    spotlightFocus,
    createFromSpotlight: (kind: CreationKind) => changeCreation(kind, spotlightFocus.current),
  };
}

function focusedElement() {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}
