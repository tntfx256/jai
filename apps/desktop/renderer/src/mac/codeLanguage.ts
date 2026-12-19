import { StreamLanguage, type LanguageSupport } from "@codemirror/language";
import { css } from "@codemirror/lang-css";
import { go } from "@codemirror/lang-go";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { toml } from "@codemirror/legacy-modes/mode/toml";

/**
 * A short, fixed list of languages, bundled: the renderer is one esbuild output with no code splitting, so "loaded on demand" would not
 * hold (docs/file-explorer-plan.md, decision 3). A file in any other language is shown as plain text.
 */
export type Language = { support: () => LanguageSupport | StreamLanguage<unknown> };

const stream = (mode: Parameters<typeof StreamLanguage.define>[0]) => () =>
  StreamLanguage.define(mode);

const byExtension: Record<string, Language> = {
  js: { support: () => javascript() },
  mjs: { support: () => javascript() },
  cjs: { support: () => javascript() },
  jsx: { support: () => javascript({ jsx: true }) },
  ts: { support: () => javascript({ typescript: true }) },
  mts: { support: () => javascript({ typescript: true }) },
  cts: { support: () => javascript({ typescript: true }) },
  tsx: { support: () => javascript({ typescript: true, jsx: true }) },
  json: { support: () => json() },
  jsonl: { support: () => json() },
  md: { support: () => markdown() },
  markdown: { support: () => markdown() },
  html: { support: () => html() },
  htm: { support: () => html() },
  css: { support: () => css() },
  scss: { support: () => css() },
  py: { support: () => python() },
  rs: { support: () => rust() },
  go: { support: () => go() },
  yaml: { support: () => yaml() },
  yml: { support: () => yaml() },
  sql: { support: () => sql() },
  xml: { support: () => xml() },
  svg: { support: () => xml() },
  plist: { support: () => xml() },
  sh: { support: stream(shell) },
  zsh: { support: stream(shell) },
  bash: { support: stream(shell) },
  swift: { support: stream(swift) },
  rb: { support: stream(ruby) },
  toml: { support: stream(toml) },
};

/** The language of a file, from its extension; null for plain text. */
export function languageFor(name: string): Language | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return byExtension[name.slice(dot + 1).toLowerCase()] ?? null;
}

export { formatSize } from "./formatSize";

export const maxLineChars = 10_000;
/** Over this the text is shown without colours (the same viewer, plain). */
export const maxHighlightChars = 400 * 1024;

/**
 * Lines past `maxLineChars` are cut at display, with a marker, so that a minified one-line file is not one huge row. CodeMirror does not cut
 * lines itself. Returns the text and how many lines were cut.
 */
export function clipLongLines(text: string): { text: string; cut: number } {
  if (text.length < maxLineChars) return { text, cut: 0 };
  let cut = 0;
  const lines = text.split("\n").map((line) => {
    if (line.length <= maxLineChars) return line;
    cut++;
    return line.slice(0, maxLineChars) + " … line cut";
  });
  return { text: cut ? lines.join("\n") : text, cut };
}
