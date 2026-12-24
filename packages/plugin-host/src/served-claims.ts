import type { JaiPluginManifest } from "@jai/plugin-api/marketplace";
import { memoryChoice } from "@jai/plugin-api/memory-wire";
import { instructionTag, routerTag, skillTag } from "@jai/plugin-api/slot-wire";
import { familyFor } from "./managed-tools.ts";

const accepts = (parse: (value: string) => unknown, value: string): boolean => {
  try {
    parse(value);
    return true;
  } catch {
    return false;
  }
};

/** The interfaces each slot can be called through. Context takes any tag its plugin describes. */
const SLOTS = {
  context: () => true,
  memory: memoryChoice,
  router: (tag: string) => accepts(routerTag, tag),
  skills: (tag: string) => accepts(skillTag, tag),
  instructions: (tag: string) => accepts(instructionTag, tag),
  logs: (tag: string) => tag === "file@1",
};

/** The installed Planner adapter exposes a fixed read and approved-write contract. Its manifest must declare both. */
export function reviewedOrganizer(manifest: JaiPluginManifest): boolean {
  if (!manifest.kinds.includes("organizer")) return false;
  const read = manifest.operations.find((operation) => operation.id === "planner.read");
  const change = manifest.operations.find((operation) => operation.id === "planner.change");
  return manifest.operations.length === 2 && read?.effect === "read" && change?.effect === "change";
}

/** `jai/` names are for plugins with JAI's own signature. The name alone opens the tool and Instructions parts, so it must be true. */
export const reservedName = (id: string) => id.startsWith("jai/");

/**
 * Why JAI would install this plugin and never use part of it, or null when it can serve all of it.
 * Checked before an install or update is approved, not when an installed profile starts.
 */
export function unservedReason(manifest: JaiPluginManifest): string | null {
  if (manifest.kinds.length > 1)
    return `it declares ${manifest.kinds.length} parts (${manifest.kinds.join(", ")}), and one plugin is one part`;
  if (manifest.kinds.includes("tool") && !familyFor(manifest))
    return "it adds a tool, and only JAI's own tool plugins work today";
  if (manifest.kinds.includes("organizer") && !reviewedOrganizer(manifest))
    return "a Planner plugin must declare exactly the planner.read and planner.change operations";
  for (const kind of ["listener", "channel", "ui"] as const)
    if (manifest.kinds.includes(kind))
      return `it declares a "${kind}" part, which JAI does not support yet`;
  for (const [kind, serves] of Object.entries(SLOTS)) {
    if (!manifest.kinds.includes(kind as keyof typeof SLOTS)) continue;
    const tags = manifest.choices
      .filter((choice) => choice.kind === kind)
      .map((choice) => choice.tag);
    if (!tags.length) return `it does not say which ${kind} interface it implements`;
    const unknown = tags.find((tag) => !serves(tag));
    if (unknown) return `JAI has no ${kind} interface named "${unknown}"`;
    // Only JAI's own Instructions plugin is allowed to read the other tools' instruction files.
    const reserved = tags.find((tag) => tag !== "jai@1");
    if (kind === "instructions" && reserved && manifest.id !== "jai/instructions")
      return `the instructions interface "${reserved}" works only in JAI's own plugin`;
  }
  return null;
}
