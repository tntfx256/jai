import type { ChatEngineOptions } from "@jai/engine";
import { ModelCompactor } from "@jai/context-plugin/context";
import { contextSystems } from "@jai/context-plugin/slots";
import { memoryByTag, memorySystems } from "@jai/memory-plugin/memory";
import { APP_LOGGER, loggers } from "@jai/logger-plugin/logging";
import { APP_SKILLS, skillSystems } from "@jai/skills-plugin/skills";
import { APP_INSTRUCTIONS, instructionSets } from "@jai/instructions-plugin/instructions";
import { APP_ROUTER, routers } from "@jai/router-plugin/routers";

/** The bundled plugins and selections shared by the official hosts. */
export function engineDefaults(
  transport: ChatEngineOptions["transport"],
  options: Partial<ChatEngineOptions> = {},
) {
  return {
    routers,
    routerChoice: options.routers === undefined ? APP_ROUTER : undefined,
    contextSlots: contextSystems,
    compactor: new ModelCompactor(transport),
    memorySlots: memoryByTag,
    memory: options.memorySlots === undefined ? memorySystems["learned-v4"] : undefined,
    skillSlots: skillSystems,
    skills: options.skillSlots === undefined ? skillSystems[APP_SKILLS] : undefined,
    loggerSlots: loggers,
    logger: options.loggerSlots === undefined ? APP_LOGGER : undefined,
    instructionSlots: instructionSets,
    instructions: options.instructionSlots === undefined ? APP_INSTRUCTIONS : undefined,
  };
}
