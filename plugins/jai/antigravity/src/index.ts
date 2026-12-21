import { definePlugin } from "../../../../packages/plugin-api/src/runtime.ts";
import { antigravityRuntime } from "./antigravity.ts";

export const activate = definePlugin(antigravityRuntime());
