import type { FileActionAnswer, FileActionRequest } from "../../../src/file-action-types";
import type { GitMap } from "./fileGit";

/** What the Files pane asks of the main process (`apps/desktop/src/files-ipc.ts`). Paths are relative to the chat's folder. */
export type FileCode = "no-folder" | "missing" | "refused" | "unreadable" | "gone";
export type FileEntryInfo = { name: string; kind: "file" | "folder"; link?: boolean };
export type ListAnswer =
  | { ok: true; entries: FileEntryInfo[]; more: boolean }
  | { ok: false; code: FileCode };
export type ReadAnswer =
  | {
      ok: true;
      name: string;
      kind: "text" | "markdown" | "image" | "pdf" | "other";
      size: number;
      mime?: string;
      text?: string;
      bytes?: Uint8Array;
      open: boolean;
      /** Which version of the file this is: the same while it is unchanged (`fileStamp` answers it without a read). */
      stamp: string;
      reason?: "too-large" | "binary" | "unsupported";
    }
  | { ok: false; code: FileCode };
export type StampAnswer = { ok: true; stamp: string } | { ok: false; code: FileCode };
export type GitAnswer =
  | { ok: true; status: GitMap }
  | { ok: false; code: "no-repo" | "no-git" | "too-slow" | "too-big" | "failed" | "cancelled" };

export type FoundPath = { path: string; kind: "file" | "folder" };

export type FilesAPI = {
  /** Files and folders of the chat's folder whose name matches, best first. */
  searchFiles(
    chatId: string,
    query: string,
  ): Promise<{ ok: true; found: FoundPath[] } | { ok: false; code: FileCode }>;
  fileAction(request: FileActionRequest): Promise<FileActionAnswer>;
  listFiles(chatId: string, relative: string): Promise<ListAnswer>;
  readFile(chatId: string, relative: string): Promise<ReadAnswer>;
  /** A file by its absolute path: one a link pointed at, outside the chat's folder. */
  readFilePath(absolute: string, chatId?: string, interactive?: boolean): Promise<ReadAnswer>;
  /** Which version of a file is there now, with a read's checks and no read: a preview asks it to know whether to read again. */
  fileStamp(chatId: string, relative: string): Promise<StampAnswer>;
  fileStampPath(absolute: string, chatId?: string): Promise<StampAnswer>;
  /** The address of an HTML file shown as a page, apart from the app; null when it cannot be. */
  htmlPage(chatId: string, path: string): Promise<string | null>;
  gitStatus(chatId: string, options?: { fresh?: boolean }): Promise<GitAnswer>;
  cancelGitStatus(chatId: string): Promise<void>;
  /** A font, CMap or decoder file of pdf.js (kind: its option's name), from the app's own folder; null when there is none. */
  pdfAsset(kind: string, name: string): Promise<Uint8Array | null>;
};
