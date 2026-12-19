import { Button } from "@jai/ui/components/ui/button";

/** What just happened, with a way back: shown after an action that is undone rather than confirmed. Put it inside a live region that stays mounted, so it is announced. */
export function UndoToast({ message, onUndo }: { message: string; onUndo: () => void }) {
  return (
    <div className="undo-toast">
      <span className="min-w-0 flex-1 truncate">{message}</span>
      <Button size="sm" variant="ghost" onClick={onUndo} aria-keyshortcuts="Meta+Z">
        Undo
      </Button>
      <kbd className="undo-key">⌘Z</kbd>
    </div>
  );
}
