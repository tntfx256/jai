/**
 * `claude-code@1`: the instruction files Claude Code reads, sent as Claude Code sends them. Claude Code is closed source, so this follows
 * its documentation (https://code.claude.com/docs/en/memory, read on 6 December 2026) and, for the message, what this app's own Claude
 * Code sessions show:
 * - files: `~/.claude/CLAUDE.md` and `~/.claude/rules/**.md` (the user's); then in each folder, broadest first, `CLAUDE.md`,
 *   `.claude/CLAUDE.md`, `.claude/rules/**.md`, `CLAUDE.local.md`, then `AGENTS.md` and `.claude/AGENTS.md` by the user's **Project
 *   instructions** setting (`pluginConfigs["cc-plugin-agents-md@builtin"].options.instructionFiles` in `~/.claude/settings.json`):
 *   `claude-md-or-agents-md`, the default, reads them only when no `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` is in the chat's
 *   folder or one above it (the user's own `~/.claude` files don't count); `claude-md-and-agents-md` reads them after each folder's
 *   `CLAUDE.md` files; `claude-md` never; `managed-only` reads none of these files;
 * - `@path` imports, four hops deep, outside code spans and fenced blocks, relative to the importing file, `\ ` for a space; a file
 *   already loaded is not loaded again; block-level HTML comments are removed;
 * - one user message after the system prompt. Observed in this app's sessions: inside `<system-reminder>`, the line "Codebase and user
 *   instructions are shown below…" (seen in Claude Code's SDK sessions, not checked in the plain CLI), then each file as `Contents of
 *   <path> (<label>):`, an import as its own block after the file that imports it, with that file's label. Two labels are observed:
 *   "user's private global instructions for all projects" and "project instructions, checked into the codebase". The label for
 *   `CLAUDE.local.md`, "user's private project instructions, not checked in", is not observed.
 *
 * Departures, for Scope and for JAI: the folders are Scope's (home down to the chat's folder under Global, the chat's folder under Local);
 * the chat folder's subfolders are read up front within the subfolder budget instead of when a file there is touched, and so are rules
 * with `paths:`, each led by a line naming its paths; rules in subfolders' `.claude/rules` are not read; an import must resolve inside home
 * (Claude Code asks once before an import outside the working folder): a folder's file imports only inside its project (its git work
 * tree, or the folder), the user's own files anywhere in home; a link is followed only within its folder; the order of rules among a folder's files is JAI's, as the docs
 * don't give one; files are read every turn.
 */
import path from "node:path";
import type {
  Discovered,
  DiscoverIO,
  InstructionFile,
  Instructions,
  Skipped,
} from "../instructions.ts";
import { frontmatter, homeJson, withinBudget } from "./files.ts";

type Mode = "claude-md-or-agents-md" | "claude-md-and-agents-md" | "claude-md" | "managed-only";
const MODES: readonly Mode[] = [
  "claude-md-or-agents-md",
  "claude-md-and-agents-md",
  "claude-md",
  "managed-only",
];

/** The Project instructions setting, under the plugin's current ID or its name before v2.1.285; the default without either. */
export function claudeMode(settings: unknown): Mode {
  const configs = (settings as { pluginConfigs?: Record<string, unknown> } | null)?.pluginConfigs;
  for (const id of ["cc-plugin-agents-md@builtin", "agents-md@builtin"]) {
    const value = (configs?.[id] as { options?: { instructionFiles?: unknown } } | undefined)
      ?.options?.instructionFiles;
    if (MODES.includes(value as Mode)) return value as Mode;
  }
  return "claude-md-or-agents-md";
}

const MAX_HOPS = 4;
const CLAUDE_NAMES = ["CLAUDE.md", ".claude/CLAUDE.md"] as const;
const LOCAL_NAME = "CLAUDE.local.md";
const AGENTS_NAMES = ["AGENTS.md", ".claude/AGENTS.md"] as const;

const LABELS: Record<InstructionFile["tier"], string> = {
  user: "user's private global instructions for all projects",
  project: "project instructions, checked into the codebase",
  local: "user's private project instructions, not checked in",
};
const PREAMBLE = "Codebase and user instructions are shown below.";

/** The text with fenced blocks and code spans blanked out, the same length, so a match's index is an index into the text. */
function withoutCode(text: string) {
  let out = "";
  let fence: string | null = null;
  for (const line of text.split(/(?<=\n)/)) {
    const opens = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      out += line.replace(/[^\n]/g, " ");
      if (opens && opens[1][0] === fence[0] && opens[1].length >= fence.length) fence = null;
    } else if (opens) {
      fence = opens[1];
      out += line.replace(/[^\n]/g, " ");
    } else out += line.replace(/(`+)[\s\S]*?\1/g, (span) => " ".repeat(span.length));
  }
  return out;
}

/** Block-level HTML comments removed, outside fenced blocks: a comment that starts a line and ends a line. */
export function stripComments(text: string) {
  const masked = withoutCode(text);
  let out = "",
    at = 0;
  for (const match of masked.matchAll(/(^|\n)[ \t]*<!--[\s\S]*?-->[ \t]*(?=\n|$)/g)) {
    const start = match.index! + match[1].length;
    out += text.slice(at, start);
    at = match.index! + match[0].length;
    if (text[at] === "\n") at++;
  }
  return out + text.slice(at);
}

/** The `@path` imports in a text, outside code: after the start or a space, up to the next unescaped space; quoted paths aren't imports. */
export function importPaths(text: string): string[] {
  const masked = withoutCode(text);
  const found: string[] = [];
  for (const match of masked.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)) {
    const start = match.index! + match[0].indexOf("@") + 1;
    const raw = text.slice(start, start + match[1].length);
    if (/^["']/.test(raw)) continue;
    found.push(raw.replace(/\\ /g, " "));
  }
  return found;
}

async function discover(io: DiscoverIO): Promise<Discovered> {
  const files: InstructionFile[] = [],
    skipped: Skipped[] = [];
  const mode = claudeMode(await homeJson(io, ".claude", "settings.json"));
  if (mode === "managed-only") {
    skipped.push({
      source: path.join(io.home, ".claude", "settings.json"),
      reason: "Project instructions is managed-only: only managed files, which JAI doesn't read",
    });
    return { files, skipped };
  }
  const loaded = new Set<string>();
  const userDir = path.join(io.home, ".claude");
  /** A folder's project: its git work tree, or the folder itself; the folder that holds a `.claude` folder for a file inside it. */
  const projectOf = async (dir: string) => {
    const owner = path.basename(dir) === ".claude" ? path.dirname(dir) : dir;
    return (await io.gitRoot(owner)) ?? owner;
  };
  const resolve = (spec: string, from: string) =>
    spec.startsWith("~/")
      ? path.join(io.home, spec.slice(2))
      : path.resolve(path.dirname(from), spec);
  /** A file and, after it, what it imports; false when it isn't there. */
  async function add(
    source: string,
    tier: InstructionFile["tier"],
    extra: Partial<InstructionFile> = {},
    hops = 0,
    ruleBase?: string,
    root?: string,
  ): Promise<boolean> {
    // What a file may import: the user's files anything in home, a folder's files only inside their project (the git work tree, or the
    // folder), where Claude Code would ask first. A missing import is ignored, as Claude Code ignores an @ that names no file.
    const within = root ?? (tier === "user" ? io.home : await projectOf(path.dirname(source)));
    const read = await io.read(source, extra.importedFrom ? { within } : {});
    if ("missing" in read) return false;
    if ("error" in read) {
      skipped.push({ source, reason: read.error });
      return false;
    }
    if (loaded.has(read.real)) return true;
    loaded.add(read.real);
    const text = stripComments(read.text);
    let body = text;
    if (ruleBase) {
      // A rule with paths: loads only for matching files in Claude Code; here it is read up front, and says where it applies.
      const { paths } = frontmatter(text);
      if (paths.length) {
        body = `Applies to files matching ${paths.join(", ")} under ${ruleBase}.\n\n${text}`;
        extra = { ...extra, paths };
      }
    }
    files.push({ source, text: body, tier, kind: "guide", ...extra });
    if (hops >= MAX_HOPS) return true;
    for (const spec of importPaths(text)) {
      const target = resolve(spec, source);
      await add(
        target,
        tier,
        { kind: "import", importedFrom: source },
        hops + 1,
        undefined,
        within,
      );
    }
    return true;
  }
  // A project rule's paths are relative to the folder holding its `.claude`; a user rule's to the working folder.
  const rulesIn = async (dir: string, tier: InstructionFile["tier"]) => {
    for (const rule of await io.markdownUnder(path.join(dir, ".claude", "rules")))
      await add(rule, tier, { kind: "rule" }, 0, tier === "user" ? (io.folder ?? io.home) : dir);
  };
  if (io.scope === "global") {
    await add(path.join(userDir, "CLAUDE.md"), "user");
    await rulesIn(io.home, "user");
  }
  // Home's `.claude/CLAUDE.md` and `.claude/rules` are the user's own files, read above; they don't count as a folder's CLAUDE.md.
  const claudeNames = (dir: string) =>
    dir === io.home ? ["CLAUDE.md"] : (CLAUDE_NAMES as readonly string[]);
  let hasClaudeMd = false;
  for (const dir of io.chain)
    for (const name of [...claudeNames(dir), LOCAL_NAME])
      if ((await io.size(path.join(dir, name))) !== null) hasClaudeMd = true;
  const readsAgents =
    mode === "claude-md-and-agents-md" || (mode === "claude-md-or-agents-md" && !hasClaudeMd);
  for (const dir of io.chain) {
    for (const name of claudeNames(dir)) await add(path.join(dir, name), "project");
    if (dir !== io.home) await rulesIn(dir, "project");
    await add(path.join(dir, LOCAL_NAME), "local");
    if (readsAgents) for (const name of AGENTS_NAMES) await add(path.join(dir, name), "project");
  }
  // The chat folder's subfolders, each with its own files; in the default mode a subfolder's AGENTS.md only where it has no CLAUDE.md.
  const subNames = [
    ...CLAUDE_NAMES,
    LOCAL_NAME,
    ...(mode === "claude-md" || (mode === "claude-md-or-agents-md" && hasClaudeMd)
      ? []
      : AGENTS_NAMES),
  ];
  const listed = await io.subfolderFiles(subNames);
  // The longest name first, so a subfolder's `.claude/CLAUDE.md` belongs to the subfolder, not to its `.claude`.
  const longestFirst = [...subNames].sort((a, b) => b.length - a.length);
  const folderOf = (file: string) => {
    const name = longestFirst.find((n) => file.endsWith(path.sep + n.split("/").join(path.sep)))!;
    return { name, dir: file.slice(0, file.length - name.length - 1) };
  };
  const withClaude = new Set(
    listed
      .map(folderOf)
      .filter(({ name }) => !(AGENTS_NAMES as readonly string[]).includes(name))
      .map(({ dir }) => dir),
  );
  const below = listed.filter((file) => {
    const { name, dir } = folderOf(file);
    return (
      mode !== "claude-md-or-agents-md" ||
      !(AGENTS_NAMES as readonly string[]).includes(name) ||
      !withClaude.has(dir)
    );
  });
  for (const file of await withinBudget(io, below, skipped)) {
    const { name, dir } = folderOf(file);
    await add(file, name === LOCAL_NAME ? "local" : "project", { under: dir });
  }
  return { files, skipped };
}

export const claudeCode: Instructions = {
  id: "claude-code",
  version: 1,
  discover,
  place: ({ files }) =>
    files.length
      ? [
          {
            where: "user",
            text: `<system-reminder>\n${PREAMBLE}\n\n${files
              .map(
                (file) =>
                  `Contents of ${file.source} (${LABELS[file.tier]}):\n\n${file.text.trimEnd()}`,
              )
              .join("\n\n")}\n</system-reminder>`,
            sources: files.map((file) => file.source),
            choice: true,
          },
        ]
      : [],
};
