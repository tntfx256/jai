/** What the Terminal pane asks of the main process (`apps/desktop/src/terminal-ipc.ts`). The page names a chat and an id, never a program or a folder. */
export type TermOpenAnswer =
  | { ok: true; id: string; folder: string; fellBack: boolean; shell: string }
  | { ok: false; code: "too-many" | "failed"; message: string };
export type TermRestartAnswer =
  | { ok: true; folder: string; fellBack: boolean }
  | { ok: false; code: "gone" | "too-many" | "failed"; message: string };
export type TermData = { id: string; data: string };
export type TermExit = { id: string; code: number | null; signal: string | null };

export type TermAPI = {
  termOpen(chatId: string, size: { cols: number; rows: number }): Promise<TermOpenAnswer>;
  termWrite(id: string, data: string): Promise<void>;
  termResize(id: string, cols: number, rows: number): Promise<void>;
  termAck(id: string, chars: number): Promise<void>;
  termRestart(id: string): Promise<TermRestartAnswer>;
  termClose(id: string): Promise<void>;
  onTermData(listener: (event: TermData) => void): () => void;
  onTermExit(listener: (event: TermExit) => void): () => void;
};
