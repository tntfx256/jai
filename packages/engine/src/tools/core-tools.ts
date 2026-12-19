import { agentTools } from "./agents.ts";
import { announcementTools, folderTools, learningTools, questionTools } from "./chat.ts";
import { plannerTools } from "./planner.ts";
import { scheduleTools } from "./schedules.ts";
import type { ToolImplementation, ToolRegistry } from "./registry.ts";

/**
 * The engine's own tools, registered in the order the Mac has always registered them (the order of the definitions sent to the
 * model, and each tool's first is its default). The Mac registers all of them; the phone registers the ones `include` accepts
 * (tool-places.ts), in this same order. Nothing here imports a tool of a plugin family.
 */
export function registerCoreTools(
  registry: ToolRegistry,
  include: (slot: string) => boolean = () => true,
): void {
  const add = (slot: string, implementation: ToolImplementation) => {
    if (include(slot)) registry.register(slot, implementation);
  };
  for (const [slot, tool] of Object.entries({
    ...agentTools,
    ...questionTools,
    ...announcementTools,
    ...folderTools,
    ...learningTools,
    ...scheduleTools,
    ...plannerTools,
  }))
    add(slot, tool);
  // ask_user's second text (contract version 2), the default the assembly selects.
  add("ask_user", { ...questionTools.ask_user, version: "2", contractVersion: "2" });
  add("skill_read", {
    id: "jai-workspace-skill",
    version: "1",
    execute: (input, { knowledge }) => knowledge!.readSkill(input),
  });
  // Version 2 is the default for skill_read (the registry's own rule, the first registered, is unchanged, so the default is
  // set in the selection below). A profile returns to version 1 with skill_read: 'jai-workspace-skill@1'.
  add("skill_read", {
    id: "jai-workspace-skill",
    version: "2",
    contractVersion: "2",
    execute: (input, { knowledge }) => knowledge!.readSkillPage(input),
  });
  add("skill_search", {
    id: "jai-workspace-skill-search",
    version: "1",
    execute: (input, { skillSearch }) => skillSearch!.searchSkills(input),
  });
  add("skill_write", {
    id: "jai-workspace-skill-write",
    version: "1",
    execute: async (input, { skillWrite }) => {
      try {
        return { content: JSON.stringify(await skillWrite!.propose(input)) };
      } catch (error) {
        return { content: String((error as Error)?.message ?? error), isError: true };
      }
    },
  });
  add("memory_read", {
    id: "jai-workspace-memory",
    version: "1",
    execute: (input, { memory }) => memory!.readMemory(input),
  });
  add("memory_search", {
    id: "jai-workspace-memory-search",
    version: "1",
    execute: (input, { memory }) => memory!.searchMemory(input),
  });
  add("chat_search", {
    id: "jai-chat-history-search",
    version: "1",
    execute: (input, { history }) => history!.searchHistory(input),
  });
  add("chat_read", {
    id: "jai-chat-ref-read",
    version: "1",
    execute: (input, { chatRefs }) => chatRefs!.readChat(input),
  });
  add("attachment_read", {
    id: "jai-chat-attachments",
    version: "1",
    execute: (input, { attachments }) => attachments!.readAttachment(input),
  });
}
