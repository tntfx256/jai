import { definePlugin } from "@jai/plugin-api/runtime";
import { checked, object, text } from "@jai/plugin-api/slot-wire";
import {
  contextFor,
  encodeToolResult,
  toolExecuteArgs,
  toolResult,
} from "@jai/plugin-api/tool-wire";
import { createFileTools } from "../../../packages/plugins/files/src/files.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: ["native.fileAuthorize"],
  methods: {
    "tool.execute": {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      async run(value, context) {
        const { session, name, input, execution } = toolExecuteArgs(value);
        if (name !== "read_file" && name !== "edit_file" && name !== "search_files")
          throw new Error("Unsupported file tool");
        const authorize = async (expected: string) => {
          const grant = object(await context.host.call("native.fileAuthorize", { session }), [
            "path",
          ]);
          if (text(grant.path) !== expected) throw new Error("File authority changed");
        };
        const target = text(input.path);
        await authorize(target);
        const implementations = createFileTools({
          workspaceRoot: execution.workspaceRoot,
          beforeCreate: authorize,
          beforeReplace: authorize,
          authorizePath: authorize,
        });
        return encodeToolResult(
          await implementations[name].execute(input, contextFor(execution, context.signal)),
        );
      },
    },
  },
});
