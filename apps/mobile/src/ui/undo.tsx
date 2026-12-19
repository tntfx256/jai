import * as React from "react";
import { DeletedBar } from "@jai/phone-ui/chat-parts";
import { usePhone, useView } from "./state.ts";
import type { Chat } from "@jai/chat-state/store";

// A chat deleted with Undo still possible: the bar that says so, held by the app (not the chat's screen, which has gone back to the list)
// for the engine's window (`undoUntil`). It lives above the tabs.

type Entry = { id: string; until: number };
type Undo = { show(entry: Entry): void };
const UndoContext = React.createContext<Undo | null>(null);
export const useUndo = (): Undo => {
  const value = React.useContext(UndoContext);
  if (!value) throw new Error("The undo bar is not provided.");
  return value;
};

export function UndoHost({ children }: { children: React.ReactNode }) {
  const { bridge, chatStore } = usePhone();
  const { refresh } = useView();
  const [entry, setEntry] = React.useState<Entry>();
  React.useEffect(() => {
    if (!entry) return;
    const timer = setTimeout(() => setEntry(undefined), Math.max(0, entry.until - Date.now()));
    return () => clearTimeout(timer);
  }, [entry]);
  const value = React.useMemo<Undo>(() => ({ show: setEntry }), []);
  const undo = async () => {
    if (!entry) return;
    const { id } = entry;
    setEntry(undefined);
    try {
      const restored = await bridge.undoChatDelete(id);
      chatStore.clearPendingDelete(id);
      chatStore.addChat(restored as unknown as Chat);
      refresh();
    } catch (error) {
      // "This chat can no longer be restored": the window ended as the button was pressed.
      console.warn("Undo did not work", error);
    }
  };
  return (
    <UndoContext.Provider value={value}>
      {children}
      {entry && (
        <div className="pointer-events-none fixed inset-x-3 bottom-[calc(var(--safe-area-inset-bottom,env(safe-area-inset-bottom))+6rem)] z-40">
          <div className="pointer-events-auto">
            <DeletedBar onUndo={() => void undo()} />
          </div>
        </div>
      )}
    </UndoContext.Provider>
  );
}
