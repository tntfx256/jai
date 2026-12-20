import { definePlugin } from "@jai/plugin-api/runtime";
import { checked, text } from "@jai/plugin-api/slot-wire";
import {
  encodeToolResult,
  nativeImageResult,
  toolExecuteArgs,
  toolResult,
} from "@jai/plugin-api/tool-wire";
import { formatViewImage } from "../../../packages/plugins/images/src/image-result.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: ["native.image"],
  methods: {
    "tool.execute": {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      async run(value, context) {
        const { session, name, input } = toolExecuteArgs(value);
        if (name !== "view_image") throw new Error("Unsupported image tool");
        const file = text(input.path);
        return encodeToolResult(
          formatViewImage(
            file,
            file,
            nativeImageResult(await context.host.call("native.image", { session })),
          ),
        );
      },
    },
  },
});
