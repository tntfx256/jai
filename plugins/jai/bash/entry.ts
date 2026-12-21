import { definePlugin } from "@jai/plugin-api/runtime";
import { checked } from "@jai/plugin-api/slot-wire";
import { encodeToolResult, toolExecuteArgs, toolResult } from "@jai/plugin-api/tool-wire";

// Detached process groups and job ownership live in the trusted native shell runner. The plugin
// may request only the exact Bash tool call that the host admitted for this invocation.
export const activate = definePlugin({
  version: 1,
  hostMethods: ["native.shell"],
  methods: {
    "tool.execute": {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      async run(value, context) {
        const { session, name } = toolExecuteArgs(value);
        if (name !== "bash") throw new Error("Unsupported shell tool");
        return encodeToolResult(toolResult(await context.host.call("native.shell", { session })));
      },
    },
  },
});
