import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * What a link or a file path in chat can be opened with. The text comes from a model, so nothing here runs a program:
 * web links go to the system browser (or one named from a fixed list), files to their default app, and anything that
 * could start a program is shown in Finder instead of opened.
 */
export type Browser = { id: string; name: string };
export type PathStatus = { path: string; kind: "file" | "directory" };
export type Opened = "opened" | "revealed" | false;

type Deps = {
  /** Runs a program and gives what it printed; without it no apps are offered. */
  output?: (file: string, args: string[]) => Promise<string>;
  home: string;
  openExternal: (url: string) => Promise<void>;
  /** Electron's shell.openPath: resolves to an empty string on success, otherwise the reason. */
  openPath: (target: string) => Promise<string>;
  showItemInFolder: (target: string) => void;
  run: (file: string, args: string[]) => Promise<void>;
  /** The working folder of a chat, for relative paths. */
  resolveFolder: (chatId: string) => string | null;
  /** Tells whether an application exists. Replaced in tests. */
  hasApp?: (appPath: string) => boolean;
};

const maxPaths = 100;
const maxLength = 1024;

const browsers = (home: string) => [
  {
    id: "safari",
    name: "Safari",
    apps: [
      "/Applications/Safari.app",
      "/System/Volumes/Preinstalled/Applications/Safari.app",
      "/System/Cryptexes/App/System/Applications/Safari.app",
    ],
  },
  {
    id: "chrome",
    name: "Chrome",
    apps: ["/Applications/Google Chrome.app", path.join(home, "Applications", "Google Chrome.app")],
  },
];

/** Things that start a program or install something when opened. They are revealed, never opened. */
const programExtensions = new Set([
  ".app",
  ".command",
  ".tool",
  ".terminal",
  ".sh",
  ".zsh",
  ".bash",
  ".csh",
  ".ksh",
  ".fish",
  ".pkg",
  ".mpkg",
  ".dmg",
  ".scpt",
  ".scptd",
  ".workflow",
  ".action",
  ".jar",
  ".bat",
  ".cmd",
  ".exe",
  ".msi",
  ".vbs",
  ".url",
  ".webloc",
  ".inetloc",
  ".fileloc",
  ".prefpane",
  ".saver",
  ".plugin",
  ".kext",
  ".xpc",
  ".service",
  ".appex",
  ".shortcut",
  ".mobileconfig",
]);

/**
 * Files that are safe to hand to their default app: documents, pictures, sound, video and source text. It is a short list on
 * purpose, since the file may have been written by the model: anything else (scripts, disk images, connection files,
 * macro documents, no extension) is shown in Finder, where the user decides.
 */
const openableExtensions = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".rtf",
  ".log",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".ini",
  ".conf",
  ".cfg",
  ".env",
  ".diff",
  ".patch",
  ".sql",
  ".lock",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".map",
  ".svg",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".m",
  ".cs",
  ".php",
  ".lua",
  ".r",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".tif",
  ".tiff",
  ".bmp",
  ".ico",
  ".pdf",
  ".epub",
  ".mp3",
  ".m4a",
  ".wav",
  ".aac",
  ".flac",
  ".aiff",
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".pages",
  ".numbers",
  ".key",
]);

/** True when opening would not be safe: it starts a program, or it is a file type outside the list of ones that are. */
export const startsProgram = (target: string, mode: number, isDirectory: boolean) => {
  const extension = path.extname(target).toLowerCase();
  if (programExtensions.has(extension)) return true;
  return !isDirectory && ((mode & 0o111) !== 0 || !openableExtensions.has(extension));
};

/** `default`: macOS's default app for the file, which is only said when that app is offered. */
export type FileApp = { name: string; path: string; default?: true };
export type Located = { path: string; relative: string | null; folder: boolean };

/** macOS's own answer to "what can open this": the default app first, then the others. Run with the file's path as its argument. */
const appsScript = `
ObjC.import("AppKit");
function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const space = $.NSWorkspace.sharedWorkspace;
  const first = space.URLForApplicationToOpenURL(url);
  const urls = space.URLsForApplicationsToOpenURL(url);
  const out = first.isNil() ? [] : [first.path.js];
  for (let i = 0; i < urls.count; i++) {
    const at = urls.objectAtIndex(i).path.js;
    if (!out.includes(at)) out.push(at);
  }
  return JSON.stringify(out);
}`;
const maxApps = 20;

/**
 * Apps left out of Open With: macOS lists them for nearly any text or web file, but they are not what a person opens one with
 *. By the name of the app.
 */
const notOffered = new Set([
  "TextEdit",
  "Microsoft Word",
  "Microsoft Excel",
  "LibreOffice",
  "Notes",
  "Playwright",
  "Google Chrome for Testing",
  "Claude",
]);

export function createOpenTargets({
  home,
  output,
  openPath,
  showItemInFolder,
  run,
  resolveFolder,
  hasApp = existsSync,
}: Deps) {
  const installed = () =>
    browsers(home).flatMap((browser) => {
      const app = browser.apps.find((candidate) => hasApp(candidate));
      return app ? [{ id: browser.id, name: browser.name, app }] : [];
    });

  /** An absolute path from what the text said: ~ is the home folder and a relative path is inside the chat's working folder. */
  function resolve(chatId: string | null, text: unknown): string | null {
    if (typeof text !== "string" || !text || text.length > maxLength || text.includes("\0"))
      return null;
    if (text === "~" || text.startsWith("~/"))
      return path.resolve(home, text.slice(2).replace(/^\/+/, ""));
    if (path.isAbsolute(text)) return path.resolve(text);
    const folder = chatId ? resolveFolder(chatId) : null;
    return folder ? path.resolve(folder, text) : null;
  }

  async function inspect(chatId: string | null, text: unknown) {
    const resolved = resolve(chatId, text);
    if (!resolved) return null;
    try {
      const real = await realpath(resolved);
      const info = await stat(real);
      return { real, resolved, info };
    } catch {
      return null;
    }
  }

  /** The apps that can open an existing file or folder; none for what would start a program. */
  async function appsFor(chatId: string | null, text: unknown) {
    const found = await inspect(chatId, text);
    if (!found || !output || startsProgram(found.real, found.info.mode, found.info.isDirectory()))
      return null;
    let paths: unknown;
    try {
      paths = JSON.parse(
        await output("/usr/bin/osascript", ["-l", "JavaScript", "-e", appsScript, found.real]),
      );
    } catch {
      return null;
    }
    const apps: FileApp[] = [];
    const list: unknown[] = Array.isArray(paths) ? paths : [];
    for (const [index, app] of list.entries()) {
      if (typeof app !== "string" || !app.endsWith(".app") || apps.length >= maxApps) continue;
      const name = path.basename(app, ".app");
      if (notOffered.has(name) || apps.some((other) => other.name === name)) continue;
      apps.push(index === 0 ? { name, path: app, default: true } : { name, path: app });
    }
    return { real: found.real, apps };
  }

  return {
    /** The apps for the Open With menu, the default one first. */
    apps: async (chatId: string | null, text: unknown): Promise<FileApp[]> =>
      (await appsFor(chatId, text))?.apps ?? [],

    /** Opens a file or folder in one of the apps macOS names for it; any other app is refused. */
    async openWith(chatId: string | null, text: unknown, app: unknown): Promise<boolean> {
      const found = await appsFor(chatId, text);
      if (!found?.apps.some((candidate) => candidate.path === app)) return false;
      await run("open", ["-a", app as string, found.real]);
      return true;
    },

    /**
     * What a link in a chat points at, for the Files pane of the chat on show: its real path, and that path from the shown chat's folder when it
     * is inside it. A relative link is read from the folder of the chat that wrote it (`chatId`), which an agent's is not the shown one.
     */
    async locate(
      viewChatId: string | null,
      chatId: string | null,
      text: unknown,
    ): Promise<Located | null> {
      const found = await inspect(chatId, text);
      if (!found) return null;
      const folder = viewChatId ? resolveFolder(viewChatId) : null;
      const root = folder ? await realpath(folder).catch(() => null) : null;
      const from = root ? path.relative(root, found.real) : null;
      const inside =
        from !== null &&
        from !== ".." &&
        !from.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(from);
      return { path: found.real, relative: inside ? from : null, folder: found.info.isDirectory() };
    },

    /** The browsers found on this Mac, besides the default one. */
    browsers: async (): Promise<Browser[]> => installed().map(({ id, name }) => ({ id, name })),

    /** Opens a web page in one named browser. Only http and https go to a browser. */
    async openLinkWith(href: unknown, browserId: unknown): Promise<boolean> {
      let url: URL;
      try {
        url = new URL(String(href));
      } catch {
        return false;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      const browser = installed().find((candidate) => candidate.id === browserId);
      if (!browser) return false;
      await run("open", ["-a", browser.app, url.href]);
      return true;
    },

    /** Which of the paths exist, and whether each is a file or a folder. Nothing is read. */
    async status(
      chatId: string | null,
      paths: unknown,
    ): Promise<Record<string, PathStatus | null>> {
      const out: Record<string, PathStatus | null> = {};
      if (!Array.isArray(paths)) return out;
      await Promise.all(
        paths.slice(0, maxPaths).map(async (text) => {
          const found = await inspect(chatId, text);
          if (typeof text === "string")
            out[text] = found
              ? { path: found.resolved, kind: found.info.isDirectory() ? "directory" : "file" }
              : null;
        }),
      );
      return out;
    },

    /** The click: the file in its default app, a folder in Finder. A program is shown in Finder instead of started. */
    async open(chatId: string | null, text: unknown): Promise<Opened> {
      const found = await inspect(chatId, text);
      if (!found) return false;
      if (startsProgram(found.real, found.info.mode, found.info.isDirectory())) {
        showItemInFolder(found.real);
        return "revealed";
      }
      return (await openPath(found.real)) === "" ? "opened" : false;
    },

    async reveal(chatId: string | null, text: unknown): Promise<boolean> {
      const found = await inspect(chatId, text);
      if (!found) return false;
      showItemInFolder(found.real);
      return true;
    },
  };
}
