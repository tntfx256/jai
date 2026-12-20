/**
 * The Instructions slot's contract: how an Instructions plugin discovers workspace instruction files
 * through host-guarded DiscoverIO RPCs and places them into a request.
 */
import type { Guide, Placed } from "./placement.ts";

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
 * Host-guarded filesystem RPCs given to an Instructions plugin's `discover(io)`.
 * Every read enforces regular-file and symlink/scope boundaries in the trusted host.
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
  place(input: PlaceInput): Placed[] | Promise<Placed[]>;
}
