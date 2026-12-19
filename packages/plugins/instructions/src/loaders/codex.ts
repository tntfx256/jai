/**
 * `codex@1`: the AGENTS.md files Codex reads, sent as Codex sends them. Adapted from OpenAI Codex (https://github.com/openai/codex) at
 * commit 4a7cc49, licensed under the Apache License 2.0; its NOTICE is in THIRD_PARTY_NOTICES.md. Ported from:
 * - codex-rs/codex-home/src/instructions/mod.rs: the global file, `~/.codex/AGENTS.override.md` or else `AGENTS.md`, the first that is
 *   not blank, trimmed;
 * - codex-rs/core/src/agents_md.rs: one file per folder (`AGENTS.override.md`, `AGENTS.md`, then `project_doc_fallback_filenames`), a
 *   project budget of `project_doc_max_bytes` (32 KiB) that truncates the file crossing it, blank files skipped, the global text and the
 *   project files joined with `--- project-doc ---`;
 * - codex-rs/core/src/context/user_instructions.rs: one user message, `# AGENTS.md instructions for <folder>` around `<INSTRUCTIONS>`.
 *
 * Modified for JAI: the folders are Scope's (home down to the chat's folder under Global, the chat's folder under Local) in place of
 * Codex's git root down to the working folder; the chat folder's subfolders are read up front within the subfolder budget, which Codex
 * never does, and each starts with `for files under <dir>` (the form of Codex's own multi-environment label) so the model knows where it
 * applies; `~/.codex` stands for `$CODEX_HOME`; files are read every turn; a file that isn't UTF-8 is skipped instead of decoded lossily.
 */
import path from "node:path";
import type { Discovered, DiscoverIO, InstructionFile, Instructions } from "../instructions.ts";
import { homeText, withinBudget } from "./files.ts";

const DEFAULT_NAME = "AGENTS.md",
  LOCAL_NAME = "AGENTS.override.md",
  SEPARATOR = "\n\n--- project-doc ---\n\n",
  /** Codex's DEFAULT_PROJECT_DOC_MAX_BYTES. */
  MAX_BYTES = 32 * 1024;

/** The two top-level settings of `~/.codex/config.toml` that decide which files are read, and whether a folder is marked untrusted. */
export function codexConfig(toml: string | null, folders: readonly string[]) {
  const settings = { fallbacks: [] as string[], maxBytes: MAX_BYTES, untrusted: false };
  if (!toml) return settings;
  const top = toml.split(/^\s*\[/m)[0];
  // A TOML string: a basic one with its escapes, or a literal one as it is.
  const string = (basic?: string, literal?: string) => {
    if (literal !== undefined) return literal;
    try {
      return JSON.parse(`"${basic}"`) as string;
    } catch {
      return basic ?? "";
    }
  };
  const fallback = top.match(/^\s*project_doc_fallback_filenames\s*=\s*\[([\s\S]*?)\]/m);
  if (fallback)
    settings.fallbacks = [...fallback[1].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) =>
      string(m[1], m[2]).trim(),
    );
  const max = top.match(/^\s*project_doc_max_bytes\s*=\s*(\d[\d_]*)/m);
  if (max) settings.maxBytes = Number(max[1].replaceAll("_", ""));
  // A `[projects."<path>"]` table with `trust_level = "untrusted"` for the chat's folder or its git work tree: Codex reads no project files.
  for (const table of toml.matchAll(/^\s*\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*$/gm)) {
    const key = string(table[1], table[2]);
    const body = toml.slice(table.index! + table[0].length).split(/^\s*\[/m)[0];
    if (folders.includes(key) && /^\s*trust_level\s*=\s*["']untrusted["']/m.test(body))
      settings.untrusted = true;
  }
  return settings;
}

/** Codex's candidate_filenames: the override, AGENTS.md, then the fallbacks that are plain file names, each once. */
function candidateNames(fallbacks: readonly string[]) {
  const names = [LOCAL_NAME, DEFAULT_NAME];
  for (const name of fallbacks)
    if (name && name !== "." && name !== ".." && !/[/\0]/.test(name) && !names.includes(name))
      names.push(name);
  return names;
}

async function discover(io: DiscoverIO): Promise<Discovered> {
  const files: InstructionFile[] = [],
    skipped: Discovered["skipped"] = [];
  if (io.scope === "global")
    for (const name of [LOCAL_NAME, DEFAULT_NAME]) {
      const source = path.join(io.home, ".codex", name);
      const read = await io.read(source);
      if ("missing" in read) continue;
      if ("error" in read) {
        skipped.push({ source, reason: read.error });
        continue;
      }
      if (read.text.trim()) {
        files.push({ source, text: read.text.trim(), tier: "user", kind: "guide" });
        break;
      }
    }
  const root = io.folder ? await io.gitRoot(io.folder) : null;
  const settings = codexConfig(
    await homeText(io, ".codex", "config.toml"),
    io.folder ? [io.folder, ...(root ? [root] : [])] : [],
  );
  if (settings.untrusted || settings.maxBytes === 0) {
    if (io.folder)
      skipped.push({
        source: io.folder,
        reason: settings.untrusted
          ? "Codex reads no project files in a folder marked untrusted"
          : "project_doc_max_bytes is 0",
      });
    return { files, skipped };
  }
  const names = candidateNames(settings.fallbacks);
  // One file per folder, the first name that is a regular file.
  const firstIn = async (dir: string) => {
    for (const name of names) if ((await io.size(path.join(dir, name))) !== null) return name;
    return null;
  };
  const project: { source: string; under?: string }[] = [];
  for (const dir of io.chain) {
    const name = await firstIn(dir);
    if (name) project.push({ source: path.join(dir, name) });
  }
  const byFolder = new Set<string>();
  const below: string[] = [];
  for (const file of await io.subfolderFiles(names)) {
    if (byFolder.has(path.dirname(file))) continue;
    byFolder.add(path.dirname(file));
    below.push(file);
  }
  for (const source of await withinBudget(io, below, skipped))
    project.push({ source, under: path.dirname(source) });
  let remaining = settings.maxBytes;
  for (const { source, under } of project) {
    if (remaining === 0) {
      skipped.push({
        source,
        reason: `the ${settings.maxBytes}-byte project instruction budget was exhausted`,
      });
      continue;
    }
    const read = await io.read(source, { truncateAt: remaining });
    if ("missing" in read) continue;
    if ("error" in read) {
      skipped.push({ source, reason: read.error });
      continue;
    }
    if (read.truncated)
      skipped.push({
        source,
        reason: `loaded only ${remaining} of ${read.truncated.size} bytes under the ${settings.maxBytes}-byte project instruction budget`,
      });
    if (!read.text.trim()) continue;
    files.push({
      source,
      text: read.text,
      tier: "project",
      kind: "guide",
      ...(under ? { under } : {}),
    });
    remaining = read.truncated ? 0 : Math.max(0, remaining - Buffer.byteLength(read.text));
  }
  return { files, skipped };
}

export const codex: Instructions = {
  id: "codex",
  version: 1,
  discover,
  // LoadedAgentsMd::legacy_text and UserInstructions::body.
  place: ({ files, folder }) => {
    const global = files.filter((file) => file.tier === "user");
    const project = files.filter((file) => file.tier === "project");
    if (!global.length && !project.length) return [];
    let text = global.map((file) => file.text).join("\n\n");
    let previousWasProject = false;
    for (const entry of project) {
      if (text) text += previousWasProject ? "\n\n" : SEPARATOR;
      text += (entry.under ? `for files under ${entry.under}\n\n` : "") + entry.text;
      previousWasProject = true;
    }
    const directory = project.length && folder ? ` for ${folder}` : "";
    return [
      {
        where: "user",
        text: `# AGENTS.md instructions${directory}\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`,
        sources: files.map((file) => file.source),
        choice: true,
      },
    ];
  },
};
