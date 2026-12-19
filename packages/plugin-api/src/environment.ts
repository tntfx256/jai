/**
 * The facts about the Mac and the moment that go to a model with the person's messages (docs/minimal-prompt-plan.md), each switched on
 * its own. A reply keeps the values its request was given, not their text, so that a field switched off is left out of old ones too.
 */
export const ENVIRONMENT_FIELDS = [
  "os",
  "date",
  "zone",
  "shell",
  "folder",
  "time",
  "locale",
] as const;
export type EnvironmentField = (typeof ENVIRONMENT_FIELDS)[number];
export type EnvironmentValues = Partial<Record<EnvironmentField, string>>;

/** The fields the app sends until Settings > Prompt says otherwise. */
export const APP_ENVIRONMENT: readonly EnvironmentField[] = [
  "os",
  "date",
  "zone",
  "shell",
  "folder",
];

/** How long the person's own instructions may be. */
export const OWN_INSTRUCTIONS_CAP = 8000;

/** What Settings > Prompt shows: the fields that are on, what each would send now, and the person's own instructions. */
export interface PromptStatus {
  on: EnvironmentField[];
  values: EnvironmentValues;
  ownInstructions: string;
}

export const ENVIRONMENT_TITLES: Record<EnvironmentField, string> = {
  os: "Operating system",
  date: "Date",
  zone: "Time zone",
  shell: "Shell",
  folder: "Working folder",
  time: "Time of day",
  locale: "Language and region",
};

export const isEnvironmentFields = (value: unknown): value is EnvironmentField[] =>
  Array.isArray(value) &&
  new Set(value).size === value.length &&
  value.every((field) => ENVIRONMENT_FIELDS.includes(field as EnvironmentField));

/** The block a request carries: the fields that are on and have a value, in the fixed order. Empty when there is none. */
export function environmentNote(
  values: EnvironmentValues,
  fields: readonly EnvironmentField[],
): string {
  const lines = ENVIRONMENT_FIELDS.filter((field) => fields.includes(field) && values[field]).map(
    (field) => `${ENVIRONMENT_TITLES[field]}: ${values[field]}`,
  );
  return lines.length ? `Environment:\n${lines.join("\n")}` : "";
}
