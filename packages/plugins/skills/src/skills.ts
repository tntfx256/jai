// The skill system: which of the skills found for a chat's folder a turn has (docs/skill-system-plan.md). Finding them, reading them
// safely and paging stay in workspace-knowledge.ts.

/** Every skill found, in the order discovery gives them. */
import type { SkillSystem } from "@jai/plugin-api/skills";
export const workspaceSkills: SkillSystem = {
  id: "workspace",
  version: 1,
  select: (found) => found,
};

/**
 * workspace@1 plus skill_search over name, description and body, and a list cut to 40 skills or 8,000 characters. The body is
 * searched because it scored higher on SkillRet (docs/skill-system-plan.md, step 4). A chat also has skill_write (step 5).
 */
export const workspaceSkillsV2: SkillSystem = {
  id: "workspace",
  version: 2,
  select: (found) => found,
  listBudget: { skills: 40, chars: 8_000 },
  search: "all",
  write: true,
};

/** No skill is listed, read or offered. */
export const noSkills: SkillSystem = { id: "none", version: 1, select: () => [] };

export const skillsTag = (system: SkillSystem) => `${system.id}@${system.version}`;

/** The systems a saved choice or `--jai-skills` can name. */
export const skillSystems: Readonly<Record<string, SkillSystem>> = Object.freeze(
  Object.fromEntries(
    [noSkills, workspaceSkills, workspaceSkillsV2].map((system) => [skillsTag(system), system]),
  ),
);

/**
 * The system the app runs when neither `--jai-skills` nor Settings > Plugins chooses one; the engine's own default stays workspace@1, so
 * tests and evals send what they sent. The app uses Workspace 2.
 */
export const APP_SKILLS = "workspace@2";
