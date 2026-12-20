import type { ChatEngineOptions } from "@jai/engine";
import { ModelCompactor } from "@jai/context-plugin/context";
import { contextSystems } from "@jai/context-plugin/slots";
import { memoryByTag, memorySystems } from "@jai/memory-plugin/memory";
import { APP_LOGGER, loggers } from "@jai/logger-plugin/logging";
import { APP_SKILLS, skillSystems } from "@jai/skills-plugin/skills";
import { APP_INSTRUCTIONS, instructionSets } from "@jai/instructions-plugin/instructions";
import { APP_ROUTER, routers } from "@jai/router-plugin/routers";

/** The bundled plugins and selections shared by the official hosts. */
export function engineDefaults(transport: ChatEngineOptions["transport"]) {
  return {
    routers,
    routerChoice: APP_ROUTER,
    contextSlots: contextSystems,
    compactor: new ModelCompactor(transport),
    memorySlots: memoryByTag,
    memory: memorySystems["learned-v4"],
    skillSlots: skillSystems,
    skills: skillSystems[APP_SKILLS],
    loggerSlots: loggers,
    logger: APP_LOGGER,
    instructionSlots: instructionSets,
    instructions: APP_INSTRUCTIONS,
  };
}
