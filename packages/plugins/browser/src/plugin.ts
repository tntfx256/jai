import { createBrowserTools } from "./browser.ts";
import type { ToolPlugin } from "@jai/plugin-api/tools";

export const jaiBrowserPlugin: ToolPlugin = {
  family: "browser",
  where: "mac",
  id: "jai-browser",
  version: "1",
  label: "Browser pane",
  line: "Opens and uses pages in the Browser pane",
  create: ({ workspaceRoot }) => createBrowserTools({ workspaceRoot }),
};
