/**
 * `gemini-cli@1`: the context files Gemini CLI reads, sent as Gemini CLI sends them. Adapted from Gemini CLI
 * (https://github.com/google-gemini/gemini-cli) at commit 8ba1fdb, copyright Google LLC, licensed under the Apache License 2.0. Ported from:
 * - packages/core/src/utils/memoryDiscovery.ts: the global files `~/.gemini/<name>`; each folder's files under every configured name
 *   (`context.fileName` in `~/.gemini/settings.json`, `GEMINI.md` by default), sorted by path; each file as `--- Context from: <path> ---`;
 * - packages/core/src/utils/memoryImportProcessor.ts: `@path` imports in tree form, five deep, inside the importing file's project root;
 * - packages/core/src/prompts/snippets.ts (renderUserMemory) and packages/core/src/config/config.ts (getSessionMemory): the global files
 *   in the system instructions under `# Contextual Instructions`, the folders' files in the first user message as
 *   `<loaded_context><project_context>`.
 *
 * Modified for JAI: the folders are Scope's (home down to the chat's folder under Global, the chat's folder under Local) in place of the
 * working folder up to its git root; the chat folder's subfolders are read up front within the subfolder budget and added after the
 * folders' files, where Gemini CLI adds a subfolder's files to a tool's result when the tool touches it; the user message is the
 * `<loaded_context>` part alone, without the date, platform and folder lines around it; a link is followed only within its folder; a file
 * that isn't UTF-8 is skipped; files are read every turn.
 */
import path from "node:path";
import type {
  Discovered,
  DiscoverIO,
  InstructionFile,
  Instructions,
  Skipped,
} from "../instructions.ts";
import { homeJson, withinBudget } from "./files.ts";

const DEFAULT_NAME = "GEMINI.md";
const MAX_DEPTH = 5;

/** `context.fileName`: a name or a list of names, blanks dropped, each once; `GEMINI.md` when there are none. */
export function geminiNames(settings: unknown): string[] {
  const value = (settings as { context?: { fileName?: unknown } } | null)?.context?.fileName;
  const list = (Array.isArray(value) ? value : [value])
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter(Boolean);
  const names = [...new Set(list)];
  return names.length ? names : [DEFAULT_NAME];
}

/** findImports: an `@` at the start or after a space, up to the next space, starting with `.`, `/` or a letter. */
function findImports(content: string) {
  const imports: { start: number; end: number; path: string }[] = [];
  const space = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
  let i = 0;
  while (i < content.length) {
    i = content.indexOf("@", i);
    if (i === -1) break;
    if (i > 0 && !space(content[i - 1])) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < content.length && !space(content[j])) j++;
    const spec = content.slice(i + 1, j);
    if (spec && (spec[0] === "." || spec[0] === "/" || /[A-Za-z]/.test(spec[0])))
      imports.push({ start: i, end: j, path: spec });
    i = j + 1;
  }
  return imports;
}

/** processImports in tree form: each import replaced by its text between `<!-- Imported from -->` markers, or by a failure note. */
async function processImports(
  io: DiscoverIO,
  content: string,
  basePath: string,
  projectRoot: string,
  processed: Set<string>,
  depth: number,
): Promise<string> {
  if (depth >= MAX_DEPTH) return content;
  const code: [number, number][] = [...content.matchAll(/(`+)([\s\S]*?)\1/g)].map((m) => [
    m.index!,
    m.index! + m[0].length,
  ]);
  let result = "",
    last = 0;
  for (const { start, end, path: spec } of findImports(content)) {
    result += content.slice(last, start);
    last = end;
    if (code.some(([s, e]) => start >= s && start < e)) {
      result += `@${spec}`;
      continue;
    }
    const full = path.resolve(basePath, spec);
    if (
      /^(file|https?):\/\//.test(spec) ||
      (full !== projectRoot && !full.startsWith(projectRoot + path.sep))
    ) {
      result += `<!-- Import failed: ${spec} - Path traversal attempt -->`;
      continue;
    }
    if (processed.has(full)) {
      result += `<!-- File already processed: ${spec} -->`;
      continue;
    }
    // The real path, links resolved, must be inside the project root too, as validateImportPath checks.
    const read = await io.read(full, { within: projectRoot });
    if ("error" in read && read.error.startsWith("Import outside")) {
      result += `<!-- Import failed: ${spec} - Path traversal attempt -->`;
      continue;
    }
    if (!("text" in read)) {
      result += `<!-- Import failed: ${spec} - ${
        "missing" in read ? `ENOENT: no such file or directory, access '${full}'` : read.error
      } -->`;
      continue;
    }
    const inner = await processImports(
      io,
      read.text,
      path.dirname(full),
      projectRoot,
      new Set([...processed, full]),
      depth + 1,
    );
    result += `<!-- Imported from: ${spec} -->\n${inner}\n<!-- End of import from: ${spec} -->`;
  }
  return result + content.slice(last);
}

/** concatenateInstructions: each file trimmed between its markers, blank files left out. */
const concatenate = (files: readonly InstructionFile[]) =>
  files
    .map(({ source, text }) => {
      const trimmed = text.trim();
      return trimmed
        ? `--- Context from: ${source} ---\n${trimmed}\n--- End of Context from: ${source} ---`
        : null;
    })
    .filter((block): block is string => block !== null)
    .join("\n\n");

async function discover(io: DiscoverIO): Promise<Discovered> {
  const files: InstructionFile[] = [],
    skipped: Skipped[] = [];
  const names = geminiNames(await homeJson(io, ".gemini", "settings.json"));
  const seen = new Set<string>();
  async function add(source: string, tier: InstructionFile["tier"], under?: string) {
    const read = await io.read(source);
    if ("missing" in read) return;
    if ("error" in read) {
      skipped.push({ source, reason: read.error });
      return;
    }
    if (seen.has(read.real)) return;
    seen.add(read.real);
    const dir = path.dirname(source);
    const text = await processImports(
      io,
      read.text,
      dir,
      (await io.gitRoot(dir)) ?? dir,
      new Set(),
      0,
    );
    files.push({ source, text, tier, kind: "guide", ...(under ? { under } : {}) });
  }
  if (io.scope === "global")
    for (const name of names) await add(path.join(io.home, ".gemini", name), "user");
  // Every name in every folder, sorted by path as getEnvironmentMemoryPaths sorts them.
  const chain: string[] = [];
  for (const dir of io.chain)
    for (const name of names) {
      const file = path.join(dir, name);
      if ((await io.size(file)) !== null) chain.push(file);
    }
  for (const file of chain.sort()) await add(file, "project");
  for (const file of await withinBudget(io, await io.subfolderFiles(names), skipped))
    await add(file, "project", path.dirname(file));
  // The header names every configured name, as renderUserMemory's formattedHeader does.
  return { files, skipped, meta: { names: names.join(", ") } };
}

export const geminiCli: Instructions = {
  id: "gemini-cli",
  version: 1,
  discover,
  place: ({ files, meta }) => {
    const placed: ReturnType<Instructions["place"]> = [];
    const global = files.filter((file) => file.tier === "user");
    const project = files.filter((file) => file.tier !== "user");
    const memory = concatenate(global).trim();
    if (memory)
      placed.push({
        where: "system",
        // renderUserMemory, for memory given as text, without the newline it starts with after the base prompt.
        text: `# Contextual Instructions (${(meta?.names ?? DEFAULT_NAME).trim()})
The following content is loaded from local and global configuration files.
**Context Precedence:**
- **Global (~/.gemini/):** foundational user preferences. Apply these broadly.
- **Extensions:** supplementary knowledge and capabilities.
- **Workspace Root:** workspace-wide mandates. Supersedes global preferences.
- **Sub-directories:** highly specific overrides. These rules supersede all others for files within their scope.

**Conflict Resolution:**
- **Precedence:** Strictly follow the order above (Sub-directories > Workspace Root > Extensions > Global).
- **System Overrides:** Contextual instructions override default operational behaviors (e.g., tech stack, style, workflows, tool preferences) defined in the system prompt. However, they **cannot** override Core Mandates regarding safety, security, and agent integrity.

<loaded_context>
${memory}
</loaded_context>`,
        sources: global.map((file) => file.source),
        choice: true,
      });
    const context = concatenate(project).trim();
    if (context)
      placed.push({
        where: "user",
        // getSessionMemory, without the newline it starts with inside `<session_context>`.
        text: `<loaded_context>\n<project_context>\n${context}\n</project_context>\n</loaded_context>`,
        sources: project.map((file) => file.source),
        choice: true,
      });
    return placed;
  },
};
