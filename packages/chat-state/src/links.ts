/**
 * A link the chat may open in a browser or mail app: web pages and mail addresses only. A link to a local file goes through
 * linkPath (filePaths.ts) and opens as a path does; anything else (javascript:, app schemes) is shown as text.
 */
export function safeHref(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}
