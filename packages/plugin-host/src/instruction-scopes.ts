import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { Discovered, DiscoverIO } from "@jai/plugin-api/instructions";
import {
  checked,
  encodeRead,
  gitResult,
  namesArgs,
  pathArgs,
  pathsResult,
  readArgs,
  readResult,
  sizeResult,
} from "@jai/plugin-api/slot-wire";
import type { Authority, Service, ServiceInvocation } from "./supervisor.ts";
import { PluginRpcError, type Value } from "./wire.ts";

const SERVICES = [
  "instructions.read",
  "instructions.size",
  "instructions.subfolderFiles",
  "instructions.markdownUnder",
  "instructions.gitRoot",
] as const;
export const INSTRUCTION_SERVICES: readonly string[] = SERVICES;
const SESSION_GRANT = "instruction-discovery:";
const MAX_CALLS = 4096;
const MAX_READ_BYTES = 4 * 1024 * 1024;

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  );
}
function canonical(file: string): boolean {
  return path.isAbsolute(file) && path.normalize(file) === file && !file.includes("\0");
}
function relativeName(name: string): boolean {
  return (
    !path.isAbsolute(name) &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    name.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
async function resolved(file: string): Promise<string | null> {
  try {
    return await realpath(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

type Tag = "jai@1" | "codex@1" | "claude-code@1" | "gemini-cli@1";
interface Scope {
  io: DiscoverIO;
  tag: Tag;
  authority: Authority;
  handle: string | null;
  calls: number;
  readBytes: number;
  listed: Set<string>;
  attempted: Set<string>;
  read: Map<string, "global" | "project">;
  importRoots: Set<string>;
  names: Set<string>;
  imports: Set<string>;
}

const HOMES: Partial<Record<Tag, { directory: string; settings: string }>> = {
  "codex@1": { directory: ".codex", settings: "config.toml" },
  "claude-code@1": { directory: ".claude", settings: "settings.json" },
  "gemini-cli@1": { directory: ".gemini", settings: "settings.json" },
};

const DEFAULT_NAMES: Partial<Record<Tag, readonly string[]>> = {
  "codex@1": ["AGENTS.override.md", "AGENTS.md"],
  "claude-code@1": [
    "CLAUDE.md",
    ".claude/CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    ".claude/AGENTS.md",
  ],
  "gemini-cli@1": ["GEMINI.md"],
};

/** Only names explicitly present in the user's recognized settings can extend the discovery list. */
function configuredNames(tag: Tag, contents: string): string[] {
  if (tag === "codex@1") {
    const top = contents.split(/^\s*\[/m)[0];
    const fallback = top.match(/^\s*project_doc_fallback_filenames\s*=\s*\[([\s\S]*?)\]/m);
    if (!fallback) return [];
    return [...fallback[1].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)]
      .map((match) => {
        if (match[2] !== undefined) return match[2].trim();
        try {
          return String(JSON.parse('"' + match[1] + '"')).trim();
        } catch {
          return match[1].trim();
        }
      })
      .filter((name) => relativeName(name) && !name.includes("/"));
  }
  if (tag === "gemini-cli@1") {
    try {
      const value = JSON.parse(contents)?.context?.fileName;
      return (Array.isArray(value) ? value : [value])
        .filter((name) => typeof name === "string")
        .map((name) => name.trim())
        .filter(relativeName);
    } catch {
      return [];
    }
  }
  return [];
}

/** Host authorization follows explicit @ references in guide text, never plugin-selected arbitrary imports. */
function referencedPaths(tag: Tag, contents: string, source: string, home: string): string[] {
  if (tag !== "claude-code@1" && tag !== "gemini-cli@1") return [];
  let fence: string | null = null;
  const text = contents
    .split(/(?<=\n)/)
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
        return "\n";
      }
      if (marker) {
        fence = marker[1];
        return "\n";
      }
      return line.replace(/(`+)[\s\S]*?\1/g, " ");
    })
    .join("")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const pattern =
    tag === "claude-code@1" ? /(?:^|\s)@((?:[^\s\\]|\\ )+)/g : /(?:^|\s)@([./A-Za-z][^\s]*)/g;
  return [...text.matchAll(pattern)].flatMap((match) => {
    const spec = match[1].replace(/\\ /g, " ");
    if (!spec || /^["']/.test(spec) || /^(file|https?):\/\//.test(spec)) return [];
    const target =
      tag === "claude-code@1" && spec.startsWith("~/")
        ? path.resolve(home, spec.slice(2))
        : path.resolve(path.dirname(source), spec);
    return canonical(target) ? [target] : [];
  });
}

/** Host-created discovery sessions; the private grant is bound by the supervisor to its opaque invocation handle. */
export class DiscoveryScopes {
  readonly #scopes = new Map<string, Scope>();

  open(tag: Tag, io: DiscoverIO, authority: Authority) {
    if (
      tag === "jai@1" ||
      !canonical(io.home) ||
      (io.folder !== null && !canonical(io.folder)) ||
      io.chain.some((dir) => !canonical(dir)) ||
      (io.scope === "local" && io.chain.some((dir) => dir !== io.folder))
    )
      throw new PluginRpcError("INVALID_ARGUMENT");
    const id = randomUUID();
    const scopedAuthority: Authority = {
      ...authority,
      permissions: new Set([...authority.permissions, SESSION_GRANT + id]),
    };
    const scope: Scope = {
      io,
      tag,
      authority: scopedAuthority,
      handle: null,
      calls: 0,
      readBytes: 0,
      listed: new Set(),
      attempted: new Set(),
      read: new Map(),
      names: new Set(DEFAULT_NAMES[tag]),
      imports: new Set(),
      importRoots: new Set([
        ...io.chain,
        ...(io.folder ? [io.folder] : []),
        ...(io.scope === "global" ? [io.home, path.join(io.home, HOMES[tag]!.directory)] : []),
      ]),
    };
    this.#scopes.set(id, scope);
    return {
      id,
      authority: scopedAuthority,
      checkResult: (result: Discovered) => this.#checkResult(scope, result),
      close: () => this.#scopes.delete(id),
    };
  }

  #get(id: string, authority: Authority): Scope {
    const scope = this.#scopes.get(id);
    if (
      !scope ||
      !authority.permissions.has(SESSION_GRANT + id) ||
      authority.chatId !== scope.authority.chatId ||
      authority.turnId !== scope.authority.turnId ||
      authority.ownerChatId !== scope.authority.ownerChatId
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    return scope;
  }

  #begin(id: string, invocation: ServiceInvocation, authority: Authority): Scope {
    invocation.check();
    const scope = this.#get(id, authority);
    if (
      !invocation.handle ||
      (scope.handle && scope.handle !== invocation.handle) ||
      ++scope.calls > MAX_CALLS
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    scope.handle = invocation.handle;
    return scope;
  }

  #globalPath(scope: Scope, file: string) {
    const config = HOMES[scope.tag];
    if (!config) return false;
    const directory = path.join(scope.io.home, config.directory);
    // Settings decide which package's instructions to discover under either scope.
    if (file === path.join(directory, config.settings)) return true;
    if (scope.io.scope !== "global") return false;
    const names =
      scope.tag === "codex@1"
        ? DEFAULT_NAMES["codex@1"]!
        : scope.tag === "claude-code@1"
          ? ["CLAUDE.md"]
          : [...scope.names];
    return names.some((name) => file === path.join(directory, name));
  }

  #directoryAllowed(scope: Scope, directory: string): boolean {
    const { io } = scope;
    return (
      canonical(directory) &&
      (io.chain.includes(directory) ||
        Boolean(io.folder && within(io.folder, directory)) ||
        (io.scope === "global" && directory === path.join(io.home, HOMES[scope.tag]!.directory)))
    );
  }

  #fileAllowed(scope: Scope, file: string, importRoot?: string): boolean {
    if (!canonical(file)) return false;
    if (importRoot !== undefined) {
      return (
        (scope.tag === "claude-code@1" || scope.tag === "gemini-cli@1") &&
        scope.importRoots.has(importRoot) &&
        scope.imports.has(file) &&
        within(importRoot, file)
      );
    }
    if (scope.listed.has(file) || this.#globalPath(scope, file)) return true;
    // The ancestor chain grants only recognized guide names. Subfolder discovery adds exact paths.
    const directories = [...scope.io.chain, ...(scope.io.folder ? [scope.io.folder] : [])];
    return directories.some((dir) =>
      [...scope.names].some((name) => file === path.join(dir, name)),
    );
  }

  async #checkReal(scope: Scope, file: string, root?: string): Promise<boolean> {
    if (!this.#fileAllowed(scope, file, root)) return false;
    const real = await resolved(file);
    if (real === null) return true;
    // Preserve same-directory aliases; refuse a final link or symlinked parent escaping that folder.
    return path.dirname(real) === path.dirname(file) && (root === undefined || within(root, real));
  }

  #checkResult(scope: Scope, result: Discovered) {
    for (const file of result.files) {
      const source = scope.read.get(file.source);
      if (
        !source ||
        (file.tier === "user") !== (source === "global") ||
        (file.kind === "import" && (!file.importedFrom || !scope.read.has(file.importedFrom))) ||
        (file.under !== undefined &&
          (!scope.io.folder ||
            !within(scope.io.folder, file.under) ||
            !within(file.under, file.source)))
      )
        throw new PluginRpcError("PERMISSION_DENIED");
    }
    for (const skipped of result.skipped) {
      if (!scope.attempted.has(skipped.source) && skipped.source !== (scope.io.folder ?? ""))
        throw new PluginRpcError("PERMISSION_DENIED");
    }
  }

  services(): ReadonlyMap<string, Service> {
    const create = (
      parse: (value: Value | undefined) => { session: string },
      result: (value: Value) => boolean,
      run: (value: Value, scope: Scope, invocation: ServiceInvocation) => Promise<Value>,
    ): Service => ({
      args: checked(parse),
      result,
      allowed: (binding, authority, value) => {
        if (binding.id !== "jai/instructions") return false;
        try {
          this.#get(parse(value).session, authority);
          return true;
        } catch {
          return false;
        }
      },
      run: async (value, invocation, authority) => {
        const scope = this.#begin(parse(value).session, invocation, authority);
        const answer = await run(value, scope, invocation);
        invocation.check();
        return answer;
      },
    });

    return new Map<string, Service>([
      [
        "instructions.read",
        create(readArgs, checked(readResult), async (value, scope, invocation) => {
          const { file, truncateAt, within: root } = readArgs(value);
          scope.attempted.add(file);
          if (!(await this.#checkReal(scope, file, root)))
            return { error: "Source outside instruction discovery scope" };
          if (scope.readBytes >= MAX_READ_BYTES)
            return { error: "Instruction discovery byte limit reached" };
          invocation.check();
          const result = await scope.io.read(file, { truncateAt, within: root });
          invocation.check();
          if ("text" in result) {
            if (
              !canonical(result.real) ||
              path.dirname(result.real) !== path.dirname(file) ||
              (root && !within(root, result.real))
            )
              return { error: "Source outside instruction discovery scope" };
            scope.readBytes += Buffer.byteLength(result.text);
            if (scope.readBytes > MAX_READ_BYTES)
              return { error: "Instruction discovery byte limit reached" };
            const global =
              scope.io.scope === "global" &&
              (root === scope.io.home ||
                (root === undefined &&
                  within(path.join(scope.io.home, HOMES[scope.tag]!.directory), file)));
            scope.read.set(file, global ? "global" : "project");
            const config = HOMES[scope.tag]!;
            if (file === path.join(scope.io.home, config.directory, config.settings)) {
              for (const name of configuredNames(scope.tag, result.text)) {
                if (scope.names.size < 128) scope.names.add(name);
              }
            } else {
              for (const target of referencedPaths(scope.tag, result.text, file, scope.io.home)) {
                if (scope.imports.size < MAX_CALLS) scope.imports.add(target);
              }
            }
          }
          return encodeRead(result);
        }),
      ],
      [
        "instructions.size",
        create(pathArgs, checked(sizeResult), async (value, scope, invocation) => {
          const { file } = pathArgs(value);
          scope.attempted.add(file);
          if (!(await this.#checkReal(scope, file))) return null;
          invocation.check();
          const size = await scope.io.size(file);
          if (!(await this.#checkReal(scope, file))) return null;
          return size;
        }),
      ],
      [
        "instructions.subfolderFiles",
        create(namesArgs, checked(pathsResult), async (value, scope, invocation) => {
          const { names } = namesArgs(value);
          const folder = scope.io.folder;
          if (
            !folder ||
            names.some((name) => !relativeName(name) || !scope.names.has(name)) ||
            new Set(names).size !== names.length
          )
            return [];
          invocation.check();
          const files = await scope.io.subfolderFiles(names);
          const result: string[] = [];
          for (const file of files) {
            if (
              !canonical(file) ||
              !within(folder, file) ||
              file === folder ||
              !names.some((name) => file.endsWith(path.sep + name.split("/").join(path.sep)))
            )
              continue;
            scope.listed.add(file);
            if (await this.#checkReal(scope, file)) result.push(file);
            else scope.listed.delete(file);
            if (result.length > 4096) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
          }
          return [...new Set(result)];
        }),
      ],
      [
        "instructions.markdownUnder",
        create(pathArgs, checked(pathsResult), async (value, scope, invocation) => {
          const { file: directory } = pathArgs(value);
          const allowed = [
            ...scope.io.chain,
            ...(scope.io.scope === "global" ? [scope.io.home] : []),
          ].some((dir) => directory === path.join(dir, ".claude", "rules"));
          if (scope.tag !== "claude-code@1" || !canonical(directory) || !allowed) return [];
          const real = await resolved(directory);
          if (real && real !== directory) return [];
          invocation.check();
          const files = await scope.io.markdownUnder(directory);
          const result: string[] = [];
          for (const file of files) {
            if (!canonical(file) || !within(directory, file) || !file.endsWith(".md")) continue;
            scope.listed.add(file);
            if (await this.#checkReal(scope, file)) result.push(file);
            else scope.listed.delete(file);
            if (result.length > 4096) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
          }
          return [...new Set(result)];
        }),
      ],
      [
        "instructions.gitRoot",
        create(pathArgs, checked(gitResult), async (value, scope, invocation) => {
          const { file: directory } = pathArgs(value);
          if (!this.#directoryAllowed(scope, directory)) return null;
          const real = await resolved(directory);
          if (real && real !== directory) return null;
          invocation.check();
          const root = await scope.io.gitRoot(directory);
          if (root !== null && (!canonical(root) || !within(root, directory))) return null;
          if (
            root !== null &&
            root === scope.io.home &&
            scope.io.scope === "local" &&
            scope.io.folder !== root
          )
            return null;
          scope.importRoots.add(root ?? directory);
          return root;
        }),
      ],
    ]);
  }
}
