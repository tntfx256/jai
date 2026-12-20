import { ChatEngine } from "../../src/index.ts";
import { ContextManager } from "@jai/context-plugin/context";
import { engineDefaults } from "../../../core/src/engine-defaults.ts";
import { memorySystems } from "@jai/memory-plugin/memory";
import { workspaceSkills } from "@jai/skills-plugin/skills";
import { DEFAULT_LOGGER } from "@jai/logger-plugin/logging";
import { DEFAULT_INSTRUCTIONS } from "@jai/instructions-plugin/instructions";
import { APP_ROUTER } from "@jai/router-plugin/routers";
import { UNROUTED } from "./legacy-router.mjs";

// Preserve the former engine defaults for tests of features unrelated to plugin installation.
// The old implicit route picker is deliberately used only in these fixtures.
const legacyRouters = { [APP_ROUTER]: UNROUTED, "keywords@1": UNROUTED };

export function fixtureEngineOptions(options) {
  const routers = options.routers ?? legacyRouters;
  return {
    ...engineDefaults(options.transport),
    ...(!options.contextSlots ? { contextManager: new ContextManager() } : {}),
    routers,
    routerChoice: Object.hasOwn(routers, APP_ROUTER) ? APP_ROUTER : Object.keys(routers)[0],
    memory: memorySystems.learned,
    skills: workspaceSkills,
    logger: DEFAULT_LOGGER,
    instructions: DEFAULT_INSTRUCTIONS,
    ...options,
  };
}

export class FixtureChatEngine extends ChatEngine {
  constructor(options) {
    super(fixtureEngineOptions(options));
  }
}
