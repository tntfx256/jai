import { definePlugin } from "../../../../packages/plugin-api/src/runtime.ts";
import { keyedRuntime } from "./keyed.ts";

export const activate = definePlugin(keyedRuntime("openrouter"));
