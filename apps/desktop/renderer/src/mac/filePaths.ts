/** What the chat can do with a path or a link beyond opening it: the calls the main process answers. */
export type PathTarget = { path: string; kind: "file" | "directory" };
export type LinkBrowser = { id: string; name: string };
/** An app that can open a file; the first of a list is the one macOS opens it with by default. */
export type FileApp = { name: string; path: string; default?: true };
/** What a file link points at: its real path, and that path from the shown chat's folder when it is inside it. */
export type Located = { path: string; relative: string | null; folder: boolean };
export type FileLinkAPI = {
  locatePath(
    viewChatId: string | null,
    chatId: string | null,
    path: string,
  ): Promise<Located | null>;
  pathApps(chatId: string | null, path: string): Promise<FileApp[]>;
  openPathWith(chatId: string | null, path: string, app: string): Promise<boolean>;
  linkBrowsers(): Promise<LinkBrowser[]>;
  openLinkWith(href: string, browser: string): Promise<boolean>;
  pathStatus(chatId: string | null, paths: string[]): Promise<Record<string, PathTarget | null>>;
  openPath(chatId: string | null, path: string): Promise<"opened" | "revealed" | false>;
  revealPath(chatId: string | null, path: string): Promise<boolean>;
};

/**
 * Code in a message that reads as a path: absolute, from the home folder, from the working folder, a folder and a name, or a file name with an extension.
 * It stays plain text unless the file or folder exists, so `/api/users` or `src/**` are never links.
 * A trailing :line or :line:column is left out of the path and kept in the text.
 */
export function pathCandidate(text: string): string | null {
  const raw = text.trim();
  if (
    raw.length < 2 ||
    raw.length > 1024 ||
    /[\r\n\0*?<>|{}$`"]/.test(raw) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  )
    return null;
  const path = raw.replace(/#L\d+(?:-L?\d+)?$/, "").replace(/:\d+(?::\d+)?$/, "");
  const rooted = /^(?:~\/|\/|\.{1,2}\/)\S/.test(path);
  // Spaces are allowed in a rooted path (Application Support), not in a bare one, which is more likely a word and a slash.
  const bare =
    !/\s/.test(path) &&
    (/^[^/\s][^\s]*\/(?:[^/\s]|$)/.test(path) ||
      /^[\w.-]*\w\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(path) ||
      /^\.[A-Za-z][\w.-]*$/.test(path));
  return rooted || bare ? path : null;
}

/** A file: address for the link's href, so the status bar and copy-link show something real. */
export const fileUrl = (path: string) =>
  `file://${encodeURI(path).replace(/[?#]/g, (character) => encodeURIComponent(character))}`;

/** Decodes the %XX escapes that make up characters and leaves any other % as it is: a name may hold one (100%ok.pdf). */
const decodePath = (text: string) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/**
 * The file a Markdown link points at, when its target is a local path: a file: address (no host, or localhost), an absolute path or a
 * path from the home folder. The parser percent-encodes a target written in angle brackets, so both forms are decoded, and a query or
 * fragment (#page=3, #L10) is left out as it is for a file: address. Sent messages can opt in to workspace-relative file links such as
 * `docs/plan.md`; protocol-relative web addresses (`//host/a`) are never file links. The result stays plain text unless the file exists.
 */
export function linkPath(href: string | null | undefined, relative = false): string | null {
  if (!href) return null;
  let raw: string;
  if (/^file:/i.test(href)) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      return null;
    }
    if (url.host && url.hostname !== "localhost") return null;
    raw = url.pathname;
  } else if (/^(?:\/(?!\/)|~\/)/.test(href)) raw = href.replace(/[?#].*$/, "");
  else if (relative && !/^[a-z][a-z0-9+.-]*:|^[\\/#?]/i.test(href)) {
    const path = decodePath(href.replace(/[?#].*$/, "")).trim();
    // Don't reinterpret an encoded scheme or rooted path as a workspace link.
    return /^[a-z][a-z0-9+.-]*:|^[~\\/]/i.test(path) ? null : pathCandidate(path);
  } else return null;
  raw = decodePath(raw);
  if (!/^(?:\/|~\/)/.test(raw)) return null;
  return pathCandidate(raw);
}
