import type { ToolPlace } from "@jai/plugin-api/tools";

/**
 * Where each of the engine's own tools can run (docs/mobile-step-2-plan.md, S1). A tool of a plugin family takes its provider's
 * `where` (plugin-api/src/tools.ts), so only the slots the engine registers itself are here, plus `find_paths`, which the files
 * family's code registers by hand and the family list does not name. A slot with no row fails the test (tool-places.test.mjs), so a
 * tool added later has to choose.
 *
 * `mac`: the tool needs a folder on disk, or the Mac, or a decision still open: skills are files in workspace folders, so is the
 * memory the model reads (`memory_read` and `memory_search` read through the folder's knowledge, which the engine builds only for a
 * chat with a workspace folder, index.ts `canReadMemory`), a chat's working folder, and which device runs a schedule
 * (docs/adr/0002-mobile-app.md). Each moves to `both` when its phone-side storage or rule is decided. Imports nothing but a type, so a phone can read it without loading any tool.
 */
export const corePlaces: Readonly<Record<string, ToolPlace>> = Object.freeze({
  work_in: "mac",
  find_paths: "mac",
  skill_read: "mac",
  skill_search: "mac",
  skill_write: "mac",
  schedule_list: "mac",
  schedule_runs: "mac",
  schedule_create: "mac",
  schedule_change: "mac",
  schedule_delete: "mac",
  agent_start: "both",
  agent_message: "both",
  ask_user: "both",
  notify_user: "both",
  memory_write: "both",
  memory_read: "mac",
  memory_search: "mac",
  chat_search: "both",
  chat_read: "both",
  attachment_read: "both",
  calendar_read: "both",
  calendar_create: "both",
  calendar_change: "both",
  calendar_delete: "both",
  calendar_answer: "both",
  todo_read: "both",
  todo_create: "both",
  todo_change: "both",
  todo_delete: "both",
  email_search: "both",
  email_read: "both",
  email_draft: "both",
  email_mark: "both",
  email_move: "both",
  email_trash: "both",
});

/** The place of a provider: the Mac unless it says both. */
export const placeOfPlugin = (plugin: { where?: ToolPlace }): ToolPlace => plugin.where ?? "mac";
