/**
 * The Instructions slot: which instruction files a plain chat is sent, and where they go in its request, before its role, guides and
 * conversation (docs/harness-loaders-plan.md; it was the persona slot of docs/system-prompt-plan.md). A choice is named `<id>@<version>`
 * like a memory system, recorded on each reply as `instructions`, and part of the prompt-cache epoch. Tags started again at 1 when the
 * slot was renamed: an old reply's `persona: jai@1` (a removed fixed text) and a new reply's `instructions: jai@1` (the shared guide) are
 * different fields.
 *
 * A choice is a loader. One without `discover` (none, jai) sends the guides the workspace snapshot found, as JAI always has. One with it
 * (Claude Code, Codex, Gemini CLI) finds its own files in the folders Scope allows, as that tool would, and places them as that tool does.
 * An agent gets the snapshot's guides under every choice, placed as `none@1` places them (the plan's Approach).
 */
import { claudeCode } from "./loaders/claude-code.ts";
import { codex } from "./loaders/codex.ts";
import { geminiCli } from "./loaders/gemini-cli.ts";
import { guidePlacement } from "@jai/plugin-api/placement";
import type { Placed } from "@jai/plugin-api/placement";
import type { Instructions, PlaceInput } from "@jai/plugin-api/instructions";
import { NONE_INSTRUCTIONS } from "@jai/plugin-api/instructions";
export {
  DEFAULT_INSTRUCTIONS,
  RENAMED_INSTRUCTIONS,
  placeFor,
  placeForAsync,
  operatingHash,
} from "@jai/plugin-api/instructions";

export type {
  Discovered,
  DiscoverIO,
  InstructionFile,
  Instructions,
  PlaceInput,
  ReadResult,
  Skipped,
} from "@jai/plugin-api/instructions";

/** JAI's own: the shared guide itself, first and unlabelled, then the other guides labelled. Without one (or blank), as `none@1`. */
const jaiPlace = ({ role, guides, sharedGuide }: PlaceInput): Placed[] =>
  role === "chat" && sharedGuide?.text.trim()
    ? [
        { where: "first", text: sharedGuide.text, sources: [sharedGuide.source] },
        ...guidePlacement(guides.filter((guide) => guide.source !== sharedGuide.source)),
      ]
    : guidePlacement(guides);

/**
 * JAI's own, as a user message: exactly the texts `jai@1` sends (the shared guide, then the labelled guides), joined in
 * one trusted message in the user's role after the stable context, where Codex sends its files. Only the role and the place change, so
 * the eval can tell whether placement is what keeps a rule (the act eval of 7 December 2026: the guide's `heavy` rule kept 9 of 9 times
 * when the guide came as a user message, 3 of 6 among the system instructions).
 */
const jaiUserPlace = (input: PlaceInput): Placed[] => {
  const placed = jaiPlace(input);
  // Without a shared guide (or a blank one) jai@1 is none@1, and so is this.
  if (input.role !== "chat" || !input.sharedGuide?.text.trim()) return placed;
  return [
    {
      where: "user",
      text: placed.map((item) => item.text).join("\n\n"),
      sources: placed.flatMap((item) => item.sources),
      choice: true,
    },
  ];
};

const choice = (p: Instructions) => Object.freeze(p);

const jai1 = choice({ id: "jai", version: 1, place: jaiPlace });
const claudeCode1 = choice(claudeCode);
const codex1 = choice(codex);
const geminiCli1 = choice(geminiCli);

export const instructionSets: Readonly<Record<string, Instructions>> = Object.freeze({
  /** The request before the slot: no operating text, the shared guide labelled with the other guides. The engine's default. */
  "none@1": NONE_INSTRUCTIONS,
  /** JAI's own (tagged `agents-md@1` before the rename). */
  "jai@1": jai1,
  /** `jai@1`'s texts as one trusted user message (eval only; not in the menu). */
  "jai@3": choice({ id: "jai", version: 3, place: jaiUserPlace }),
  "claude-code@1": claudeCode1,
  "codex@1": codex1,
  "gemini-cli@1": geminiCli1,
});

/**
 * The choice the app runs when neither `--jai-instructions` nor Settings > Plugins makes one, as the app runs `learned` memory over the
 * engine's `none`. The app uses Markdown instruction files by default.
 */
export const APP_INSTRUCTIONS = "jai@1";

/** The choice of a tag, or an error that names the known ones. */
export function instructionsByTag(tag: string): Instructions {
  const found = Object.hasOwn(instructionSets, tag) ? instructionSets[tag] : undefined;
  if (!found)
    throw new Error(
      `Unknown instructions ${tag}. Known instructions: ${Object.keys(instructionSets).join(", ")}.`,
    );
  return found;
}
