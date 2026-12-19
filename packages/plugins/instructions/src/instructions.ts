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
import { createHash } from "node:crypto";
import { claudeCode } from "./loaders/claude-code.ts";
import { codex } from "./loaders/codex.ts";
import { geminiCli } from "./loaders/gemini-cli.ts";
import { guidePlacement } from "@jai/plugin-api/placement";
import type { Guide, Placed } from "@jai/plugin-api/placement";

/** One file a loader found. `tier` is whose file it is, `kind` how it was reached; `under` a subfolder's; `paths` a rule's globs. */
export interface InstructionFile {
  source: string;
  text: string;
  tier: "user" | "project" | "local";
  kind: "guide" | "import" | "rule";
  under?: string;
  importedFrom?: string;
  paths?: string[];
}

/** A file found and not sent, and why: over a budget, unreadable, an import outside home. Recorded on the reply. */
export interface Skipped {
  source: string;
  reason: string;
}

export interface Discovered {
  files: InstructionFile[];
  skipped: Skipped[];
  /** What a loader found besides files that its placement needs, such as the names Gemini CLI's header lists. */
  meta?: Record<string, string>;
}

export type ReadResult =
  | { text: string; real: string; truncated?: { size: number } }
  | { missing: true }
  | { error: string };

/**
 * What a loader may read, given by the workspace snapshot (workspace-knowledge.ts). `chain` is the folders whose own files are read,
 * broadest first: under Global from home down to the chat's folder, under Local the chat's folder alone, and none without a folder. Home's
 * tool folders (`~/.codex`, `~/.claude`, `~/.gemini`) are read only under Global. Every read is a regular file, never through a link to
 * another folder, as the snapshot reads guides.
 */
export interface DiscoverIO {
  home: string;
  scope: "global" | "local";
  folder: string | null;
  chain: readonly string[];
  /** `within` for an import, which must resolve inside that folder. */
  read(file: string, options?: { truncateAt?: number; within?: string }): Promise<ReadResult>;
  /** A file's size, or null when it isn't a regular file. */
  size(file: string): Promise<number | null>;
  /**
   * The files with one of these names in the chat folder's subfolders, below it and not in it: by folder, shallowest first, then by the
   * order of `names`. Names may hold a folder (`.claude/CLAUDE.md`). Dot-folders, node_modules and nested repositories are skipped, and
   * home's own subfolders are never listed.
   */
  subfolderFiles(names: readonly string[]): Promise<string[]>;
  /** The `.md` files under a folder, at any depth, sorted by path; none when it doesn't exist. */
  markdownUnder(dir: string): Promise<string[]>;
  /** The top of the git work tree a folder is in, or null. */
  gitRoot(dir: string): Promise<string | null>;
}

export interface PlaceInput {
  role: "chat" | "agent";
  folder: string | null;
  /** A loader's files, from `discover`; empty for a choice without it. */
  files: InstructionFile[];
  meta?: Record<string, string>;
  /** The snapshot's guides, the shared guide first when it was read. */
  guides: Guide[];
  sharedGuide: { source: string; text: string } | null;
}

export interface Instructions {
  id: string;
  version: number;
  discover?(io: DiscoverIO): Promise<Discovered>;
  place(input: PlaceInput): Placed[];
}

/** JAI's own: the shared guide itself, first and unlabelled, then the other guides labelled. Without one (or blank), as `none@1`. */
const jaiPlace: Instructions["place"] = ({ role, guides, sharedGuide }) =>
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
const jaiUserPlace: Instructions["place"] = (input) => {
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
  "none@1": choice({ id: "none", version: 1, place: ({ guides }) => guidePlacement(guides) }),
  /** JAI's own (tagged `agents-md@1` before the rename). */
  "jai@1": jai1,
  /** `jai@1`'s texts as one trusted user message (eval only; not in the menu). */
  "jai@3": choice({ id: "jai", version: 3, place: jaiUserPlace }),
  "claude-code@1": claudeCode1,
  "codex@1": codex1,
  "gemini-cli@1": geminiCli1,
});

/** Tags saved or passed before the rename, read as their new tags for one release. */
export const RENAMED_INSTRUCTIONS: Readonly<Record<string, string>> = Object.freeze({
  "agents-md@1": "jai@1",
});

/** The engine's choice when none is given: no operating text, so a test or eval starts from the request as it was before the slot. */
export const DEFAULT_INSTRUCTIONS = "none@1";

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

/**
 * What a turn sends. An agent gets the snapshot's guides as `none@1` places them, under every choice. A plain chat gets its choice's
 * placement: of the loader's files, or of the snapshot's guides for a choice without a loader.
 */
export function placeFor(instructions: Instructions, input: PlaceInput): Placed[] {
  return input.role === "agent" ? guidePlacement(input.guides) : instructions.place(input);
}

/** A short hash of an operating text, recorded on the reply so two runs can tell whether they sent the same words. */
export const operatingHash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);
