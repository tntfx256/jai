import { definePlugin } from "@jai/plugin-api/runtime";
import {
  checked,
  skillArgs,
  skillDescribeArgs,
  skillDescription,
  skillResult,
  wireObject,
} from "@jai/plugin-api/slot-wire";
import { skillSystems } from "../../../packages/plugins/skills/src/skills.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: [],
  methods: {
    "skills.describe": {
      args: checked(skillDescribeArgs),
      result: checked(skillDescription),
      run(value) {
        const system = skillSystems[skillDescribeArgs(value)];
        return wireObject({
          listBudget: system.listBudget && {
            skills: system.listBudget.skills,
            chars: system.listBudget.chars,
          },
          search: system.search,
          write: system.write,
        });
      },
    },
    "skills.select": {
      args: checked(skillArgs),
      result: checked(skillResult),
      async run(value) {
        const { tag, found } = skillArgs(value);
        const result = await skillSystems[tag].select(found);
        return result.map((entry) => entry.source);
      },
    },
  },
});
