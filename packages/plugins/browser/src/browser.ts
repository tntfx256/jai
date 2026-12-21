import fs from "node:fs/promises";
import { constants } from "node:fs";
import { toolImage } from "@jai/plugin-api/media";
import { resolve } from "@jai/plugin-api/workspace";
import type { ToolCallContext } from "@jai/plugin-api/tools";
import { createBrowserToolsWithCapabilities } from "./browser-runtime.ts";
export { BROWSER_BANNER, SCREENSHOT_BANNER } from "./browser-runtime.ts";

/** What a file attached to the chat is named with in an upload. */
const ATTACHMENT = "attachment:";

/**
 * The files an upload names, as absolute paths, or why one of them cannot be given. A path is the file tools' (resolve); what it names is
 * a file that JAI can read. Nothing limits which: the roles that can upload can read any file with bash.
 */
async function uploadFiles(
  workspaceRoot: string,
  targets: string[],
  execution: ToolCallContext,
): Promise<{ files: string[] } | { refused: string }> {
  const files: string[] = [];
  for (const target of targets) {
    if (target.startsWith(ATTACHMENT)) {
      const found = (await execution.browser!.attachmentFile?.(
        target.slice(ATTACHMENT.length).trim(),
      )) ?? {
        refused: "files attached to the chat cannot be uploaded here",
      };
      if ("refused" in found) return found;
      files.push(found.file);
      continue;
    }
    const file = await resolve(workspaceRoot, target, execution);
    try {
      if (!(await fs.stat(file)).isFile())
        return { refused: `${file} is not a file; only files can be uploaded` };
      await fs.access(file, constants.R_OK);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "EPERM" || code === "EACCES")
        return { refused: `macOS blocked JAI from reading ${file}` };
      return {
        refused: `there is no file ${file}${target.startsWith("~") ? "; ~ is not expanded, give the absolute path" : ""}`,
      };
    }
    files.push(file);
  }
  return { files };
}

export const createBrowserTools = ({ workspaceRoot }: { workspaceRoot: string }) =>
  createBrowserToolsWithCapabilities({
    prepareUpload: (targets, execution) => uploadFiles(workspaceRoot, targets, execution),
    picture: async (data, name, signal) =>
      (await toolImage(Buffer.from(data, "base64"), name, signal)).image,
  });
