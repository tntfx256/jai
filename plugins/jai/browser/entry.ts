import { definePlugin } from "@jai/plugin-api/runtime";
import type { BrowserCapability } from "@jai/plugin-api/browser";
import { checked, wireObject, type WireObject } from "@jai/plugin-api/slot-wire";
import {
  browserPaths,
  browserResult,
  contextFor,
  encodeToolResult,
  imagePart,
  toolExecuteArgs,
  toolResult,
} from "@jai/plugin-api/tool-wire";
import { createBrowserToolsWithCapabilities } from "../../../packages/plugins/browser/src/browser-runtime.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: ["native.browser", "native.browserPaths", "native.browserPicture"],
  methods: {
    "tool.execute": {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      async run(value, context) {
        const { session, name, input, execution } = toolExecuteArgs(value);
        if (name !== "browser" && name !== "browser_screenshot")
          throw new Error("Unsupported browser tool");
        const call = async (action: string, args: WireObject) =>
          browserResult(await context.host.call("native.browser", { session, action, args }));
        const browser: BrowserCapability = {
          open: (request) => call("open", wireObject({ ...request })),
          read: (request) => call("read", wireObject({ ...request })),
          click: (request) => call("click", wireObject({ ...request })),
          type: (request) => call("type", wireObject({ ...request })),
          fill: (request) => call("fill", wireObject({ ...request })),
          press: (request) => call("press", wireObject({ ...request })),
          upload: (request) => call("upload", wireObject({ ...request })),
          back: (request = {}) => call("back", wireObject({ ...request })),
          resize: (request) => call("resize", wireObject({ ...request })),
          screenshot: (request) => call("screenshot", wireObject({ ...request })),
          tabs: () => call("tabs", {}),
        };
        const tools = createBrowserToolsWithCapabilities({
          prepareUpload: async () =>
            browserPaths(await context.host.call("native.browserPaths", { session })),
          picture: async (token) =>
            imagePart(await context.host.call("native.browserPicture", { session, token })),
        });
        return encodeToolResult(
          await tools[name].execute(input, { ...contextFor(execution, context.signal), browser }),
        );
      },
    },
  },
});
