/** How a rendered Markdown file in the Files pane reaches other files: only inside the chat's folder, by a path relative to it. */

const decode = (text: string) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** Image addresses written into the text itself are shown as they are: nothing is fetched. */
export const inlineImage = (url: string) =>
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i.test(url);

/**
 * The file a link or image of a Markdown file points at, as a path relative to the folder, or null when it is not a file inside it.
 * A relative address is read from the folder of the Markdown file; an absolute one or a file: address must lie inside `root`; `~/…`,
 * a web address, any other scheme, `//host/…` and a path that climbs out of the folder are not files of the pane.
 */
export function resolveInRoot(href: string, fileDir: string, root: string): string | null {
  if (!href || href.length > 2048 || /[\0\r\n]/.test(href)) return null;
  let target = href.replace(/[?#].*$/s, "");
  if (!target) return null;
  if (/^file:/i.test(target)) {
    const match = /^file:(?:\/\/(?:localhost)?)?(\/.*)$/i.exec(target);
    if (!match) return null;
    target = match[1];
  } else if (
    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
    target.startsWith("//") ||
    target.startsWith("~")
  ) {
    return null;
  }
  target = decode(target);
  if (/[\0]/.test(target)) return null;
  const base = root.replace(/\/+$/, "");
  let relative: string;
  if (target.startsWith("/")) {
    if (target !== base && !target.startsWith(base + "/")) return null;
    relative = target.slice(base.length);
  } else {
    relative = (fileDir ? fileDir + "/" : "") + target;
  }
  const parts: string[] = [];
  for (const part of relative.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return null;
    } else parts.push(part);
  }
  return parts.length ? parts.join("/") : null;
}

/** The folder part of a relative path: "docs/a.md" → "docs". */
export const dirOf = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/** Only a file that looks like an image is read for a Markdown image: a reference to a PDF or a big text file is not fetched as one. */
export const looksLikeImage = (path: string) =>
  /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(path);
