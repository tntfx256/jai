import { createManagedBashTool } from "./bash-jobs.ts";
import type { ToolPlugin } from "@jai/plugin-api/tools";

export const macBashPlugin: ToolPlugin = {
  family: "bash",
  where: "mac",
  id: "mac-bash",
  version: "2",
  label: "This Mac",
  line: "Runs commands on this Mac",
  create: ({ workspaceRoot, wakeOnEnd, keepRunning, approveShellCommand }) => ({
    bash: createManagedBashTool({ workspaceRoot, wakeOnEnd, keepRunning, approveShellCommand }),
  }),
};
