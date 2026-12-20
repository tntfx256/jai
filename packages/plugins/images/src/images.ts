import { inspectToolImage } from "@jai/plugin-api/native-image";
import { resolve } from "@jai/plugin-api/workspace";
import type { ToolImplementation } from "@jai/plugin-api/tools";
import { formatViewImage } from "./image-result.ts";

/** view_image: the model looks at a picture on disk. It has the authority bash has: any file the Mac user can read. */
export const createViewImageTool = ({
  workspaceRoot,
}: {
  workspaceRoot: string;
}): ToolImplementation => ({
  id: "mac-images",
  version: "1",
  async execute({ path: target }, execution) {
    const file = await resolve(workspaceRoot, target, execution);
    return formatViewImage(file, target, await inspectToolImage(file, execution.signal));
  },
});
