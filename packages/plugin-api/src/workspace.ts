import { mkdir, realpath, stat } from "node:fs/promises";
import path, { isAbsolute, join } from "node:path";
import type { ToolCallContext } from "./tools.ts";

export async function prepareBashWorkspace(
  workspaceRoot: string,
  chatId: unknown,
  signal?: AbortSignal,
  workspaceFolder?: string,
): Promise<string> {
  if (typeof chatId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(chatId))
    throw new Error("Invalid chatId");
  if (signal?.aborted) throw new Error("Cancelled");
  if (workspaceFolder) {
    try {
      if (
        !isAbsolute(workspaceFolder) ||
        (await realpath(workspaceFolder)) !== workspaceFolder ||
        !(await stat(workspaceFolder)).isDirectory()
      )
        throw new Error("Invalid directory");
    } catch {
      throw new Error("The attached folder changed. Choose it again before running Bash.");
    }
    signal?.throwIfAborted();
    return workspaceFolder;
  }
  const dir = join(workspaceRoot, chatId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (signal?.aborted) throw new Error("Cancelled");
  return dir;
}

/** A path as the file tools read it: absolute, or from the chat's folder (the attached one, else its scratch folder). */
export async function resolve(
  workspaceRoot: string,
  target: string,
  { chatId, signal, workspaceFolder }: Partial<ToolCallContext>,
): Promise<string> {
  const base = await prepareBashWorkspace(workspaceRoot, chatId, signal, workspaceFolder);
  return path.resolve(base, target);
}
