import { definePlugin } from "../../../../packages/plugin-api/src/runtime.ts";
import { claudeRuntime } from "./claude.ts";

export const activate = definePlugin(claudeRuntime());
