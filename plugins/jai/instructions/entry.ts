import { definePlugin } from "@jai/plugin-api/runtime";
import type { DiscoverIO } from "@jai/plugin-api/instructions";
import {
  checked,
  discovered,
  discoveryArgs,
  encodeDiscovered,
  encodePlaced,
  gitResult,
  pathsResult,
  placeArgs,
  placed,
  readResult,
  sizeResult,
  wireObject,
} from "@jai/plugin-api/slot-wire";
import { instructionSets } from "../../../packages/plugins/instructions/src/instructions.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: [
    "instructions.read",
    "instructions.size",
    "instructions.subfolderFiles",
    "instructions.markdownUnder",
    "instructions.gitRoot",
  ],
  methods: {
    "instructions.discover": {
      args: checked(discoveryArgs),
      result: checked(discovered),
      async run(value, context) {
        const { tag, session, home, scope, folder, chain } = discoveryArgs(value);
        const loader = instructionSets[tag];
        if (!loader.discover) throw new Error("Instruction choice does not discover files");
        const io: DiscoverIO = {
          home,
          scope,
          folder,
          chain,
          read: async (file, options) =>
            readResult(
              await context.host.call(
                "instructions.read",
                wireObject({
                  session,
                  file,
                  truncateAt: options?.truncateAt,
                  within: options?.within,
                }),
              ),
            ),
          size: async (file) =>
            sizeResult(await context.host.call("instructions.size", { session, file })),
          subfolderFiles: async (names) =>
            pathsResult(
              await context.host.call("instructions.subfolderFiles", {
                session,
                names: [...names],
              }),
            ),
          markdownUnder: async (file) =>
            pathsResult(await context.host.call("instructions.markdownUnder", { session, file })),
          gitRoot: async (file) =>
            gitResult(await context.host.call("instructions.gitRoot", { session, file })),
        };
        return encodeDiscovered(await loader.discover(io));
      },
    },
    "instructions.place": {
      args: checked(placeArgs),
      result: checked(placed),
      async run(value) {
        const { tag, input } = placeArgs(value);
        return (await instructionSets[tag].place(input)).map(encodePlaced);
      },
    },
  },
});
