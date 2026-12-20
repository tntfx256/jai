/** The skills slot's contract. */

/** Which fields are ranked: `all`, or `meta` (name and description only). */
export type SkillSearchFields = "all" | "meta";

/** One skill as discovery lists it. `error` says why it can't be read. */
export interface FoundSkill {
  name: string;
  description: string;
  source: string;
  revision?: string;
  error?: string;
}

export interface SkillSystem {
  readonly id: string;
  readonly version: number;
  /**
   * The skills the turn has, in order; the first of a name is its default. The model's list, skill_read and the composer's list hold
   * these and no others. Entries are matched back by `source` so structured-cloned results from out-of-process plugins work cleanly.
   */
  select(found: readonly FoundSkill[]): readonly FoundSkill[] | Promise<readonly FoundSkill[]>;
  /**
   * How much of the selection the model's list shows, in its order: past either limit the list stops and says how many it left out.
   * Every selected skill can still be read and searched. Absent, the list has them all.
   */
  readonly listBudget?: { readonly skills: number; readonly chars: number };
  /** With this, the turn has skill_search over every selected skill, ranking these fields (skill-search.ts). */
  readonly search?: SkillSearchFields;
  /** With this, a chat (never an agent) has skill_write: it proposes a skill, and the user's Save on a card writes it (skill-write.ts). */
  readonly write?: boolean;
}

export const skillsTag = (system: Pick<SkillSystem, "id" | "version">) =>
  `${system.id}@${system.version}`;

/** Core built-in no-op SkillSystem used when no Skills plugin is installed (ADR 0001 D23). */
export const NONE_SKILLS: SkillSystem = Object.freeze({
  id: "none",
  version: 1,
  select: () => [],
});
