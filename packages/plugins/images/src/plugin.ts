import { createViewImageTool } from "./images.ts";
import type { ToolPlugin } from "@jai/plugin-api/tools";

export const macImagesPlugin: ToolPlugin = {
  family: "images",
  where: "mac",
  id: "mac-images",
  version: "1",
  label: "This Mac",
  line: "Looks at pictures",
  create: ({ workspaceRoot }) => ({ view_image: createViewImageTool({ workspaceRoot }) }),
};
