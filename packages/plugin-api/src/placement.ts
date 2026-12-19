/** How workspace guides are placed when no instructions choice places them: every context choice needs it. */

/** A guide as the workspace snapshot found it. `under` is set for a subfolder's guide, which governs only the files under it. */
export interface Guide {
  source: string;
  text: string;
  under?: string;
}

/** Where a piece of text goes: first of all, among the system instructions where guides go, or in the trusted user message. */
export interface Placed {
  where: "first" | "system" | "user";
  text: string;
  sources: string[];
  /** Text in the loader's own format, as opposed to JAI's labelled guides. */
  choice?: boolean;
}

/** Each guide labelled with its path, which says where it came from and what it governs. */
export function guidePlacement(guides: readonly Guide[]): Placed[] {
  if (!guides.length) return [];
  return [
    ...guides.map(({ source, text, under }) => ({
      where: "system" as const,
      text: under
        ? `Workspace instructions for files under ${under}, from ${source}:\n${text}`
        : `Workspace instructions from ${source}:\n${text}`,
      sources: [source],
    })),
  ];
}
