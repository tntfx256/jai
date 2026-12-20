import type { ToolExecution, ToolImplementation, ToolResult } from "./registry.ts";
import type { MemoryWriteRequest } from "@jai/plugin-api/memory";

/** One multiple-choice question for the user: two to four options, one of them recommended (1 is the first). */
export interface AskUserRequest {
  question: string;
  options: string[];
  recommended: number;
}
/** The engine's questions capability for one chat turn. askUser() returns the receipt the model reads. */
export interface QuestionsCapability {
  askUser(request: AskUserRequest): unknown;
}

/** A short word to the user while the work goes on: shown as a notification, answered by nobody. */
export interface AnnouncementRequest {
  title: string;
  message: string;
}
/** The engine's announcements capability for one chat turn. notify() returns the receipt the model reads. */
export interface AnnouncementsCapability {
  notify(request: AnnouncementRequest): { content: string; isError?: boolean };
}
export const announcementTools = {
  notify_user: {
    id: "jai-announcements",
    version: "1",
    execute: async (
      { title, message }: AnnouncementRequest,
      { announcements }: ToolExecution & { announcements: AnnouncementsCapability },
    ): Promise<ToolResult> => announcements.notify({ title, message }),
  } as ToolImplementation,
};

export interface FolderCapability {
  move(folder: string): Promise<ToolResult>;
}
export const folderTools = {
  work_in: {
    id: "jai-folder",
    version: "1",
    execute: async (
      { folder }: { folder: string },
      execution: ToolExecution & { folder: FolderCapability },
    ): Promise<ToolResult> => execution.folder.move(folder),
  } as ToolImplementation,
};

export const questionTools = {
  ask_user: {
    id: "jai-questions",
    version: "1",
    execute: async (
      { question, options, recommended }: AskUserRequest,
      { questions }: ToolExecution & { questions: QuestionsCapability },
    ): Promise<ToolResult> => ({
      content: JSON.stringify(questions.askUser({ question, options, recommended })),
    }),
  } as ToolImplementation,
};

/** The engine's learning capability for one chat turn: memory_write against the learned store. */
export interface LearningCapability {
  write(
    request: MemoryWriteRequest,
  ):
    | { content: string; isError?: boolean; record?: string }
    | Promise<{ content: string; isError?: boolean; record?: string }>;
}
export const learningTools = {
  memory_write: {
    id: "jai-learning",
    version: "1",
    execute: async (input, { learning }) => learning!.write(input as MemoryWriteRequest),
  } as ToolImplementation,
};
