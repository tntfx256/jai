import { PanelLeft } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";

/** Shows or hides the chat list (⌘B). It sits left of the JAI menu, in the sidebar's toolbar and, once the sidebar is hidden, in the chat's. */
export function SidebarToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? "Hide Sidebar" : "Show Sidebar";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="ws-sidebar-toggle"
      data-sidebar-toggle
      aria-label={label}
      aria-pressed={open}
      aria-keyshortcuts="Meta+B"
      title={`${label} (⌘B)`}
      onClick={onToggle}
    >
      <PanelLeft aria-hidden="true" />
    </Button>
  );
}
