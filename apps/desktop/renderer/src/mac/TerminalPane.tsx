import type { ReactElement, ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { SquareTerminal } from "lucide-react";
import { TabStrip, type BrowserTab, type NewTabProps } from "./BrowserPane";

/** The Terminal's tabs are the Browser's strip: a title, a close button, a "+" after the last. Only the icon and the names differ. */
export type TerminalTab = BrowserTab;

/** The cap on shells in a chat, and why the "+" says no. */
export const SHELLS_FULL = "8 shells is the most. Close one to open another.";

/**
 * The pane: the tab strip is the card's header, and the shell is a body card under it (the container pattern: one 4 px padding, the radius of
 * the pane less that padding). The body is the shell's screen: the app puts xterm's element in it; the design boards draw lines.
 */
export function TerminalPane({
  tabs,
  active,
  preview,
  newTab,
  onSelect,
  onClose,
  renaming,
  onRename,
  onStartRename,
  wrapTab,
  children,
}: {
  tabs: TerminalTab[];
  active: string;
  preview?: { hover?: string; focus?: string };
  newTab?: NewTabProps;
  onSelect?: (id: string) => void;
  onClose?: (id: string) => void;
  renaming?: string;
  onRename?: (id: string, name: string | null | undefined) => void;
  onStartRename?: (id: string) => void;
  wrapTab?: (tab: TerminalTab, node: ReactElement) => ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="fp-pane tm-pane">
      <TabStrip
        tabs={tabs}
        active={active}
        preview={preview}
        newTab={newTab}
        onSelect={onSelect}
        onClose={onClose}
        Icon={SquareTerminal}
        label="Terminal tabs"
        newLabel="New Terminal"
        renaming={renaming}
        onRename={onRename}
        onStartRename={onStartRename}
        wrapTab={wrapTab}
      />
      <div className="tm-body">{children}</div>
    </div>
  );
}

/** A shell that has ended: its code (or the signal), and Restart in the same folder. Drawn at the foot of the screen, inside the body card. */
export function ShellEnded({ what, onRestart }: { what: string; onRestart?: () => void }) {
  return (
    <div className="tm-ended" role="status">
      <span>{what}</span>
      <Button type="button" size="xs" variant="secondary" onClick={onRestart}>
        Restart
      </Button>
    </div>
  );
}

/** A shell that could not start: why, and Try Again. It replaces the screen. */
export function ShellFailed({ why, onRetry }: { why: string; onRetry?: () => void }) {
  return (
    <div className="tm-failed" role="alert">
      <TriangleAlert size={20} aria-hidden="true" />
      <strong>The shell did not start</strong>
      <p>{why}</p>
      <Button type="button" size="sm" variant="secondary" onClick={onRetry}>
        Try Again
      </Button>
    </div>
  );
}
