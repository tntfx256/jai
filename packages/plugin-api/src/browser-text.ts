// Page-derived text must never look like text the host wrote. The browser tool's result has two kinds of line: the host's
// (the outcome line that starts with ">", the header that starts with "page:", the markers that start with "(" such as
// `(iframe "Pay")` and `(dialog "Sign in")`, and element lines such as `[12 link "Pricing"]`)
// and the page's. These pure helpers make the page's side unforgeable. The renderer calls them on every string it takes from a
// page (names, values, text nodes, titles, URLs) before it builds a line; the result as a whole is never escaped, because that
// would escape the host's own refs.

/** The longest address the tool shows or records. */
const MAX_URL_CHARS = 2000;
/** Characters that end a line for a reader: a page can use any of them to start a line the host did not write. */
const LINE_BREAK = "\\n\\r\\v\\f\\u0085\\u2028\\u2029";
/**
 * What a reader takes for nothing: whitespace that is not a line break, every format character (\p{Cf}: zero-width, soft hyphen,
 * bidi marks, tag characters), every combining mark (\p{M}: an accent on nothing, U+034F), the invisible marks outside those
 * classes (U+180E and the braille blank U+2800), and the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), which draw nothing.
 */
const BLANK = `[^\\S${LINE_BREAK}]|[\\p{Cf}\\p{M}\\u034f\\u180e\\u115f\\u1160\\u2800\\u3164\\uffa0]`;
// What reads as "[": the ASCII bracket, its fullwidth form and its vertical presentation form. What reads as a digit: any decimal
// digit (fullwidth, Arabic-Indic, ...).
const OPEN = "[\\[\\uff3b\\ufe47]";

// A "[" that begins something shaped like a ref: digits after it (blanks allowed in between) that are not closed at once by "]".
// "[12 link" and "[12" are escaped; "[12]", a citation marker, is not a ref and stays as it is.
const refShape = new RegExp(`${OPEN}(?=(?:${BLANK})*\\p{Nd}+(?:[^\\p{Nd}\\]]|$))`, "gu");

// What starts a line the host wrote: an outcome line (">"), the header ("page:"), a marker for a frame or a dialog ("(iframe ...",
// "(dialog ..."). A line starts after any blanks. Each is read as a reader reads it: after NFKC, which folds the forms that look
// like one (fullwidth, small and vertical forms; superscript and subscript parentheses; parenthesised digits and letters, which fold
// to "(1)" and "(a)"). The ornament brackets are no compatibility form of "(" and are listed (U+2768, U+276A, U+27EE, U+2985; U+FF5F folds to
// U+2985 and is listed too).
// Built from strings, so the source holds the code points as numbers.
const ORNAMENT_PAREN = new RegExp("^[\\u2768\\u276a\\u27ee\\u2985\\uff5f]");
/** How much of a line's start is folded to find its marker: "page:" is the longest, and a form may be a few characters. */
const MARKER_PROBE = 8;
const lineBreak = new RegExp(`([${LINE_BREAK}])`);
const leadingBlank = new RegExp(`^(?:${BLANK})*`, "u");

/**
 * Escapes page text that may span lines so it cannot forge a ref or a host line: every "[" shaped like the start of a ref and
 * every line start that looks like an outcome line, the header or a marker ("(") gets a backslash in front. A real ref is never
 * preceded by a backslash, so a reader can tell the two apart. Instructions in page text ("ignore previous instructions") pass
 * through unchanged: the untrusted-source banner, not escaping, deals with those.
 *
 * `continuesLine`: the text goes on a line that already has something before it (a ref or other text, or a "- " or "# " prefix), so
 * its first character does not start a line and a "(" there is ordinary text ("(2020)", "(opens in a new tab)"). A ">" or "page:"
 * there is escaped all the same, and every later line of the text starts a line.
 */
export function escapeBrowserText(text: string, options: { continuesLine?: boolean } = {}): string {
  const parts = text.replace(refShape, (open) => "\\" + open).split(lineBreak);
  // Even entries are the lines, odd ones the breaks between them.
  for (let i = 0; i < parts.length; i += 2) {
    const blanks = leadingBlank.exec(parts[i])![0];
    const rest = parts[i].slice(blanks.length);
    if (!rest) continue;
    const head = rest.slice(0, MARKER_PROBE).normalize("NFKC");
    const paren = head.startsWith("(") || ORNAMENT_PAREN.test(rest);
    const outcome = head.startsWith(">") || head.startsWith("page:");
    if (outcome || (paren && (i > 0 || !options.continuesLine))) parts[i] = blanks + "\\" + rest;
  }
  return parts.join("");
}

// Built from strings, so the source holds no raw line separators.
const separatorChars = new RegExp("[\\u0085\\u2028\\u2029]", "g");
// A control character, a blank, or a zero-width character: nothing an address may carry as it is.
const urlBlank = new RegExp("^[\\s\\p{Cf}\\u034f\\u180e\\u2028\\u2029]$", "u");
const isControl = (c: string) => {
  const code = c.codePointAt(0)!;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
};
/** JSON string escapes for the line separators JSON itself leaves alone. */
const separators = (json: string) =>
  json.replace(separatorChars, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/**
 * One page-derived string as a single quoted token for a host line: cut to `max` characters (a trailing "…" says so), written
 * as a JSON string so quotes and line breaks cannot end it early, with ref shapes escaped. A name like `[99 button "Delete"]`
 * comes out as `"\[99 button \"Delete\"]"`, inside quotes and not a ref.
 */
export function quoteBrowserText(text: string, max = 100): string {
  const chars = [...text];
  const cut = chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join("") + "…" : text;
  return separators(JSON.stringify(cut)).replace(refShape, (open) => "\\" + open);
}

/** An address as one token: blanks and control characters written as percent escapes, ref shapes escaped, and long addresses cut. */
export function cleanBrowserUrl(url: string, max = MAX_URL_CHARS): string {
  const clean = Array.from(url, (c) =>
    isControl(c) || urlBlank.test(c) ? encodeURIComponent(c) : c,
  )
    .join("")
    // An IPv6 host ("//[2001:db8::1]/", "user@[::1]") is a bracket that is not a ref; any other bracket is escaped like page text.
    .replace(refShape, (open, at: number, whole: string) =>
      whole.slice(Math.max(0, at - 2), at) === "//" || whole[at - 1] === "@" ? open : "\\" + open,
    );
  const chars = [...clean];
  return chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join("") + "…" : clean;
}

const lineBreaks = new RegExp(`[${LINE_BREAK}]+`, "g");
/** Host-written text on one line: every line break, however written, becomes a space. */
export function oneLine(text: string): string {
  return text.replace(lineBreaks, " ");
}

/** The first `max` code points of a text, never half of a surrogate pair. */
export function cutChars(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

/** History retains only the validated action, tab and sanitized destination, never browser page contents. */
export function browserHistoryRecord(
  action: string,
  input: Record<string, unknown>,
  result: { url?: string; isError?: boolean } | null,
  tool = "browser",
): string {
  let summary = action;
  switch (action) {
    case "click":
    case "type":
      summary = `${action} ${input.n}`;
      break;
    case "fill": {
      const count = Array.isArray(input.fields) ? input.fields.length : 0;
      summary = `fill ${count} field${count === 1 ? "" : "s"}`;
      break;
    }
    case "upload": {
      const files = Array.isArray(input.files) ? input.files : [];
      const labels = files
        .filter((file): file is string => typeof file === "string")
        .map((file) => {
          const name = file.replace(/\/+$/, "").split("/").at(-1) ?? "";
          return quoteBrowserText(name.replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}]/gu, ""), 80);
        });
      summary = `upload ${input.n} ${labels.join(", ")}`;
      break;
    }
    case "resize":
      summary = `resize ${input.size}`;
      break;
    case "press":
      summary = `press ${input.key}${input.n !== undefined ? ` ${input.n}` : ""}`;
      break;
  }
  return [
    [tool, summary].filter(Boolean).join(" ") + (input.tab !== undefined ? ` in ${input.tab}` : ""),
    ...(result?.isError || !result ? ["error"] : []),
    ...(result?.url ? [cleanBrowserUrl(result.url, 300)] : []),
  ].join(" · ");
}
