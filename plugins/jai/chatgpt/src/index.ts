import { definePlugin } from "../../../../packages/plugin-api/src/runtime.ts";
import { chatGPTRuntime } from "./chatgpt.ts";

export const activate = definePlugin(chatGPTRuntime());
