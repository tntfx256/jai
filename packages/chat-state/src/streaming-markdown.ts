/**
 * Cuts the text of a reply that is still arriving into blocks that never change once the next one has begun, so that only the last
 * block is parsed again for each piece of text, and the ones before it are drawn from the same strings and skipped.
 *
 * A cut is made only at a blank line, between two blocks of the document's top level, and only when the next block has started, which
 * is what tells whether it closes the one before: a blank line inside a fenced block, between the items of a list (which makes the list
 * loose, so the item above it is drawn another way) or between lines of indented code is not between two blocks. Where a cut is not
 * known to be safe, the two sides stay one block, and that is always right: a block is drawn from its own text as the whole reply would
 * be. The parts of Markdown that reach across blocks (a link's definition, a footnote, a block of HTML that runs over blank lines) make
 * the whole text one block, as `null` says. So does a fence inside a list item that the splitter cannot follow to its end (below): from
 * there on nothing is cut, and the blocks before it stay as they are.
 */

/**
 * A link reference definition, `[label]: target`, at the start of a line (its label may run over lines), or in a quote or a list item
 * (after any run of `>` and list markers): a link anywhere in the text may use it.
 */
const REFERENCE_DEFINITION =
  /(?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*\[(?:\\.|[^\]\\])+\]:/y;
/** A footnote: its reference, or its definition. */
const FOOTNOTE = /\[\^[^\]]+\]/;
/**
 * Where a block of HTML may begin (a tag, a comment, a declaration, CDATA, a processing instruction). Some kinds run over blank lines
 * until their closing text, which would put the lines after the blank line in a block of their own. The reply drops its HTML, and an
 * autolink at the start of a line (`<https://…>`) is caught here too, which costs nothing but the split.
 */
const HTML_BLOCK = /^ {0,3}<[A-Za-z/!?]/;

const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/;
/** A list item that starts with a fence on its own marker line: `- ```js`. The fence is as indented as the text after the marker. */
const MARKER_FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+)(`{3,}|~{3,})(.*)$/;
const FENCE_RUN = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
/** Markers (and quote marks) with nothing after them: at the end of the text, they may still be going to be more than markers. */
const BARE_MARKERS = /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]*)+$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** A line ends with \r\n, \n or \r alone (a reply cut between the two of a \r\n has the \r as a line end for now, as one parse reads it). */
const LINE_END = /\r\n|\r|\n/g;

/** The columns a line is indented by, a tab going to the next multiple of 4. */
function indentOf(line: string): number {
  let columns = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line.charCodeAt(i);
    if (char === 32) columns++;
    else if (char === 9) columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}
const isBlank = (line: string) => line.trim() === "";
const isListMarker = (line: string) => LIST_MARKER.test(line) && !THEMATIC_BREAK.test(line);

/**
 * The blocks of `content`, in order; the last is the one still growing. `null` when the text has something that reaches across blocks
 * (above), and it is drawn as one block then. Every block is a slice of `content` as it was written. What is inside a fenced block is
 * code, so a definition, a footnote or a tag in it does not count.
 *
 * A fence at the top level ends at a closing fence of its own kind. A fence inside a list item also ends where the item does, at a line
 * indented less than the item's text, and the splitter does not follow the items' indentation. So it follows such a fence only while
 * its lines are as indented as it is and it is closed by a fence of that indentation, which is how it is written; at any other line
 * it cannot tell where the fence ends, and from then on nothing is cut.
 */
export function splitStreamingMarkdown(content: string): string[] | null {
  if (content.trim() === "") return null;

  /** Whether a line that is not in a fence has what makes the whole text one parse. */
  const reachesAcross = (line: string, lineStart: number) => {
    if (HTML_BLOCK.test(line) || FOOTNOTE.test(line)) return true;
    if (!line.includes("[")) return false;
    REFERENCE_DEFINITION.lastIndex = lineStart;
    return REFERENCE_DEFINITION.test(content);
  };

  const blocks: string[] = [];
  // The block being read: where it starts, where its last line ends, and what it holds that decides whether a blank line ends it.
  let start = -1;
  let end = -1;
  let fence: { char: string; length: number; indent: number; inItem: boolean } | null = null;
  let hasList = false;
  // The block has indented code in it, which a list item after it (read as a paragraph by the parser) must not be cut from.
  let hasCode = false;
  let blankSince = false;
  // A fence in a list item went on in a way the splitter cannot follow: the rest of the text is one block.
  let lost = false;

  let position = 0;
  while (position <= content.length) {
    LINE_END.lastIndex = position;
    const ending = LINE_END.exec(content);
    const lineEnd = ending ? ending.index : content.length;
    const line = content.slice(position, lineEnd);
    const lineStart = position;
    position = ending ? lineEnd + ending[0].length : content.length + 1;

    if (lost) {
      end = lineEnd;
      if (reachesAcross(line, lineStart)) return null;
      continue;
    }
    if (fence) {
      // Blank lines at the end of a fence that is still open are its code.
      end = lineEnd;
      if (isBlank(line)) continue;
      const indent = indentOf(line);
      const run = FENCE_RUN.exec(line);
      const closes = run !== null && run[1][0] === fence.char && run[1].length >= fence.length;
      if (!fence.inItem) {
        if (closes && indent <= 3) fence = null;
      } else if (indent < fence.indent || (closes && indent !== fence.indent)) {
        // Not where the item's fence would have been written: it may have ended before this line, or not.
        fence = null;
        lost = true;
        if (reachesAcross(line, lineStart)) return null;
      } else if (closes) fence = null;
      continue;
    }
    if (isBlank(line)) {
      if (start !== -1) blankSince = true;
      // White space that the text ends with, after indented code, is code until a line comes that says otherwise.
      if (ending === null && line !== "" && start !== -1) end = lineEnd;
      continue;
    }
    if (reachesAcross(line, lineStart)) return null;
    if (blankSince) {
      const indent = indentOf(line);
      // Whatever goes on a list after a blank line (an item, or something indented under one) and any indented line (code, which a blank
      // line does not end) stays with the block above. So does a marker that is all there is of the last line so far.
      const continues =
        indent >= 4 ||
        (hasList && (indent >= 1 || isListMarker(line))) ||
        (hasCode && isListMarker(line)) ||
        (ending === null && BARE_MARKERS.test(line));
      if (!continues) {
        blocks.push(content.slice(start, end));
        start = -1;
        hasList = false;
        hasCode = false;
      }
      blankSince = false;
    }
    if (start === -1) start = lineStart;
    end = lineEnd;
    if (indentOf(line) >= 4) hasCode = true;

    const indent = indentOf(line);
    // A fence is indented by 3 at most, unless it is in a list item, where it may be indented as much as the item's text is.
    const open = indent <= 3 || hasList ? FENCE_OPEN.exec(line.trimStart()) : null;
    const marked = open ? null : MARKER_FENCE.exec(line);
    // The info string of a fence made of backticks has none in it; with one, the line is a code span.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      // Indented at all after a list began in this block, it may be in an item.
      fence = { char: open[1][0], length: open[1].length, indent, inItem: hasList && indent > 0 };
    } else if (marked && !(marked[2][0] === "`" && marked[3].includes("`"))) {
      fence = {
        char: marked[2][0],
        length: marked[2].length,
        indent: marked[1].length,
        inItem: true,
      };
      hasList = true;
    } else if (isListMarker(line)) hasList = true;
  }
  if (start !== -1) blocks.push(content.slice(start, end));
  return blocks;
}
