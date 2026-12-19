import { createFileTools } from "./files.ts";
import type { ToolPlugin } from "@jai/plugin-api/tools";

export const macFilesPlugin: ToolPlugin = {
  family: "files",
  where: "mac",
  id: "mac-files",
  version: "1",
  label: "This Mac",
  line: "Reads, edits and searches files",
  create: ({ workspaceRoot }) => createFileTools({ workspaceRoot }),
};
