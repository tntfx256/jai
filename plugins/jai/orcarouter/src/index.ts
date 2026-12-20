import { definePlugin } from "../../../../packages/plugin-api/src/runtime.ts";
import { keyedRuntime } from "../../openrouter/src/keyed.ts";

export const activate = definePlugin(keyedRuntime("orcarouter"));
