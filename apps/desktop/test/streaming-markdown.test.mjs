import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "./fixtures/renderer-load.mjs";

// A reply that is still arriving is cut into blocks and only the last is parsed again (streamingMarkdown.ts). That is allowed only if it
// looks as the reply does when it is done, so every text below is drawn both ways at every prefix that ends on a line break (which is
// where a reply is cut when it streams by lines; the splitter reads whole lines, and a prefix that ends inside one is that line's text
// so far) and the two must give the same markup.
const { ChatMarkdown, GitHubRepoContext } = await load("ChatTranscript.tsx");
const { splitStreamingMarkdown } = await load("streamingMarkdown.ts");

const draw = (content, split) =>
  renderToStaticMarkup(
    React.createElement(
      GitHubRepoContext.Provider,
      { value: "acme/app" },
      React.createElement(ChatMarkdown, { content, streaming: true, split }),
    ),
  );

/** Every prefix of `text` that ends on a line break, and the whole of it. */
function prefixes(text) {
  const list = [];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1))
    list.push(text.slice(0, i + 1));
  list.push(text);
  return list;
}

function assertSameAtEveryPrefix(name, text) {
  let split = 0;
  for (const prefix of prefixes(text)) {
    if (splitStreamingMarkdown(prefix)?.length > 1) split++;
    const blocks = draw(prefix, true);
    const whole = draw(prefix, false);
    // Compared as strings with a message: a failure names the prefix instead of printing two pages of markup.
    assert.equal(
      blocks === whole,
      true,
      `${name}: the split reply differs from one parse at the prefix\n${JSON.stringify(prefix)}\nsplit: ${blocks}\nwhole: ${whole}`,
    );
  }
  return split;
}

const corpus = {
  paragraphs: [
    "# A heading",
    "",
    "A paragraph with *emphasis*, **strong**, `code`, ~~strike~~ and a [link](https://example.com/a).  ",
    "Its second line follows a hard break.",
    "",
    "",
    "Setext heading",
    "---",
    "",
    "***",
    "",
    "A bare https://example.com/path and www.example.org in text.",
    "",
    "Last paragraph.",
  ].join("\n"),

  fences: [
    "Intro:",
    "",
    "```js",
    "const a = 1;",
    "",
    "",
    "# not a heading",
    "- not a list",
    "```",
    "",
    "Between.",
    "",
    "~~~python",
    "print('x')",
    "",
    "```",
    "still code",
    "~~~",
    "",
    "````",
    "```",
    "",
    "inner",
    "```",
    "````",
    "",
    "  ```",
    "  indented fence",
    "",
    "  more",
    "  ```",
    "",
    "After.",
    "",
    "```",
    "an unclosed fence at the end",
    "",
    "that runs on",
  ].join("\n"),

  lists: [
    "A tight list:",
    "- one",
    "- two",
    "  - nested",
    "",
    "",
    "A loose list:",
    "",
    "- first",
    "",
    "- second",
    "",
    "  with a second paragraph",
    "",
    "- third",
    "",
    "Text after the list.",
    "",
    "1. ordered",
    "",
    "2. also loose",
    "",
    "   ```sh",
    "   run it",
    "",
    "   run it again",
    "   ```",
    "",
    "3. last",
    "",
    "4) another style",
    "",
    "* a different marker",
    "",
    "- [ ] a task",
    "- [x] a done task",
    "",
    "7. starts at seven",
    "",
    "Closing paragraph.",
  ].join("\n"),

  nestedLists: [
    "- a",
    "  - b",
    "",
    "    - c",
    "",
    "  - d",
    "- e",
    "",
    "+ a plus list",
    "",
    "    code after a list",
    "",
    "1. one",
    "   1. nested one",
    "",
    "      deep paragraph",
    "",
    "   2. nested two",
    "2. two",
    "",
    "Wrapped text that goes on",
    "over several lines",
    "without a blank.",
    "",
    "- final",
  ].join("\n"),

  tables: [
    "| Name | Count |",
    "| :--- | ---: |",
    "| a | 1 |",
    "| b | 2 |",
    "",
    "Between the tables.",
    "",
    "Left | Right",
    "--- | ---",
    "`x` | [y](https://example.com)",
    "",
    "Done.",
  ].join("\n"),

  blockquotes: [
    "> A quote",
    ">",
    "> with two paragraphs",
    "",
    "> A second quote",
    "",
    "> > nested",
    "> back",
    "",
    "> - a list in a quote",
    ">",
    "> ```",
    "> code in a quote",
    "> ```",
    "",
    "After the quotes.",
  ].join("\n"),

  indentedCode: [
    "A paragraph.",
    "",
    "    indented code",
    "",
    "    with a blank line inside",
    "",
    "A paragraph again.",
    "",
    "\ttab-indented code",
    "",
    "The end.",
  ].join("\n"),

  referenceLinks: [
    "A link to [the docs][docs] and one to [home].",
    "",
    "Another paragraph.",
    "",
    "[docs]: https://example.com/docs",
    "[home]: https://example.com",
    "",
    "The end.",
  ].join("\n"),

  // A definition inside a quote or a list item still defines the link for the whole text.
  referencesInContainers: [
    "[foo] and [bar] and [baz].",
    "",
    "> [foo]: https://example.com",
    "",
    "- item",
    "",
    "      [bar]: https://example.com/b",
    "",
    "1. one",
    "",
    "   [baz]: https://example.com/z",
    "",
    "end",
  ].join("\n"),

  footnotes: [
    "A claim.[^1]",
    "",
    "Another paragraph.",
    "",
    "[^1]: The footnote.",
    "",
    "The end.",
  ].join("\n"),

  html: [
    "Before.",
    "",
    "<!--",
    "",
    "a comment with a blank line in it",
    "-->",
    "",
    "<div>",
    "",
    "text in a div",
    "",
    "</div>",
    "",
    "After.",
  ].join("\n"),

  // A fence holds code that looks like what falls back: none of it is a definition, a footnote or a tag.
  codeThatLooksLikeMarkdown: [
    "Match the class:",
    "",
    "```js",
    "const re = /[^abc]+/;",
    "const el = <div>",
    "",
    "  text",
    "</div>;",
    "[ref]: not a definition",
    "```",
    "",
    "That is all.",
  ].join("\n"),

  windowsLineEndings: [
    "First.",
    "",
    "```",
    "a",
    "",
    "b",
    "```",
    "",
    "- x",
    "",
    "- y",
    "",
    "Last.",
  ].join("\r\n"),

  aReply: [
    "Here is what I found while reading the code.",
    "",
    "## Findings",
    "",
    "1. The cache is keyed by path, so two chats that open the same file share it.",
    "2. `invalidate()` runs on every write:",
    "",
    "   ```ts",
    "   function invalidate(path: string) {",
    "     cache.delete(path);",
    "",
    "     emit(path);",
    "   }",
    "   ```",
    "",
    "3. Nothing clears the cache when a chat is deleted.",
    "",
    "| File | Lines |",
    "| --- | --- |",
    "| `cache.ts` | 120 |",
    "",
    "> Note: this is read-only; nothing was changed.",
    "",
    "Do you want me to fix the third one?",
  ].join("\n"),
};

for (const [name, text] of Object.entries(corpus))
  test(`a streaming reply drawn in blocks is the markup of one parse, at every line: ${name}`, () => {
    const cuts = assertSameAtEveryPrefix(name, text);
    // The fallbacks draw the whole text as one block; every other text is cut somewhere, or the test would say nothing.
    const falls = ["referenceLinks", "referencesInContainers", "footnotes", "html"].includes(name);
    if (falls) assert.equal(splitStreamingMarkdown(text), null, `${name} is drawn as one parse`);
    else assert.equal(cuts > 0, true, `${name} was never cut into blocks`);
  });

// A reply streams in pieces of any size, so a text is also cut in the middle of a line, where a partial marker, fence or tag has not
// been read yet. The markup is the one parse's at every one of those too (not only at line breaks, which is what the plan asks).
for (const name of ["aReply", "lists", "nestedLists", "fences", "blockquotes", "tables"])
  test(`a streaming reply drawn in blocks is the markup of one parse, at every character: ${name}`, () => {
    const text = corpus[name];
    for (let end = 1; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      assert.equal(
        draw(prefix, true) === draw(prefix, false),
        true,
        `${name}: the split reply differs from one parse at the prefix\n${JSON.stringify(prefix)}`,
      );
    }
  });

// Documents found while the splitter was reviewed (the list is the reviewer's, with the ones that failed first): each is drawn both ways
// at every character, the way a reply arrives.
const found = {
  setextAfterPara: "Para one.\n\nHeading\n===\n\nTwo\n---\n\nend",
  quoteListBlank: "> - a\n>\n>   continued\n> - b\n\n> - c\n\n  lazy?\n\nEnd",
  quoteListBlankNoMarker: "> - a\n\n  continued after blank\n\nEnd",
  tableRowAfterBlank: "| a | b |\n|---|---|\n| 1 | 2 |\n\n| 3 | 4 |\n\nEnd",
  tildeOpenBacktickClose: "Intro\n\n~~~\ncode\n\n```\n\nmore code\n~~~\n\nEnd",
  htmlComment: "Text\n\n<!-- a\n\nb -->\n\nEnd",
  refAfterUse: "Use [x][y].\n\nMore.\n\n[y]: https://e.com\n",
  escapedLabelRef: "Use [a\\]b].\n\nMore text.\n\n[a\\]b]: https://e.com\n\nEnd",
  listFenceUnclosed:
    "- item\n  ```\n  code\n\nPara\n\n```\ninside real fence\n\nstill inside\n```\n\nEnd",
  listItemIndent1: "- a\n\n b\n\nc",
  orderedParen: "1) a\n\n2) b\n\nPara",
  nestedQuoteFence: "> ```\n> a\n\n> b\n> ```\n\nEnd",
  listThenIndentedCode: "Para\n\n    code\n\n- a\n\n      code in item\n\nEnd",
  hardTabs: "-\ta\n\n\tb\n\nEnd",
  emptyListItem: "-\n\n  a\n\nEnd",
  thematicVsSetext: "Para\n\n---\n\n***\n\n___\n\nEnd",
  headingThenList: "# H\n- a\n\n- b\n\nEnd",
  listAfterBlankThenTableIndent: "- a\n\n | x |\n |---|\n\nEnd",
  fenceInListMarkerLine: "- ```\n  a\n\n  b\n  ```\n\nEnd",
  defInsideListAfterBlank: "- a\n\n  [r]: https://e.com\n\nsee [r]",
  lazyQuote: "> a\nlazy\n\nb",
  backslashFenceInfo: "``` js`x\nnot fence\n\nb",
  numberedNotStart: "Para\n2. x\n\nNext",
  linkDefInBlockquoteNested: "> > [q]: https://e.com\n\n[q]",
  footnoteDefOnly: "Text\n\n[^1]: note\n",
  crlfFence: "a\r\n\r\n```\r\nx\r\n\r\ny\r\n```\r\n\r\nb",
  spacesBlankLine: "a\n   \nb\n \t \n- c\n  \n- d",
  indentedThreeFenceClose: "```\na\n\n   ```\n\nb",
  fenceCloseLonger: "```\na\n\n``````\n\nb",
  fenceCloseShorter: "````\na\n\n```\n\nb\n````\n\nc",
  htmlInList: "- <!--\n\n  x\n\n-->\n\nend",
  autolinkInline: "See <https://e.com>.\n\nEnd",
  // Found in review: a fence in a list item that a line at the left margin ends, and then a fence of its own at the top.
  itemFenceClosedAtCol0: "1. Install:\n   ```bash\n   npm i\n```\n\nThen run it.\n\nDone.",
  bulletFenceClosedAtCol0: "- Run:\n  ```sh\n  make\n```\n\nNext paragraph.\n\n## Heading\n\nLast.",
  itemFenceClosedIndented4: "1. Install:\n   ```bash\n   npm i\n    ```\n\nThen run it.\n\nDone.",
  // A label with an escaped bracket, and a definition in containers (the text is then one parse).
  escapedBracketLabel: "Use [a\\]b] and [c].\n\nMore.\n\n[a\\]b]: https://example.com\n\nEnd [c]",
  // What a parser reads as a paragraph after indented code, though a list begins there.
  orderedAfterIndentedCode: "    code\n\n2. second\n3. third\n\nEnd",
  tabCodeThenOrdered: "\tTab\n\n3) paren\n\nEnd",
  bareMarkerAfterCode: "Para\n\n    code\n\n-",
  quotedBareMarkerAfterCode: "    four spaces\n\n> -",
  trailingSpacesAfterCode: "\tTab\n  \n    ",
  fenceInItemAtDepth: "- item\n    ```\n    a\n\n    b\n\nEnd",
  nestedMarkerFence: "- - ```\n    a\n\n    b\n    ```\n\nEnd",
  lonelyCarriageReturn: "a\r\rb\r\r```\rx\r\ry\r```\rEnd",
};
for (const [name, text] of Object.entries(found))
  test(`a streaming reply drawn in blocks is the markup of one parse, at every character: ${name}`, () => {
    for (let end = 1; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      assert.equal(
        draw(prefix, true) === draw(prefix, false),
        true,
        `${name}: the split reply differs from one parse at the prefix\n${JSON.stringify(prefix)}`,
      );
    }
  });

// Documents put together from lines of every kind (a seeded generator, so the same ones every time), at every line and, for a third, at
// every character.
test("a streaming reply drawn in blocks is the markup of one parse, for documents of random lines", () => {
  let seed = 12345;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const pick = (list) => list[Math.floor(random() * list.length)];
  const lines = [
    "Para text",
    "Another line of text",
    "# Heading",
    "- item",
    "- two",
    "* star",
    "+ plus",
    "1. first",
    "2. second",
    "3) paren",
    "   ```bash",
    "   ```",
    "```",
    "```js",
    "~~~",
    "  ```",
    "    ```",
    "      ```",
    " ```",
    "- ```",
    "- ```py",
    "1. ```py",
    "-   ```",
    "  - nested",
    "    - deeper",
    "   - three",
    "   code line",
    "  indented two",
    "    four spaces",
    "      six",
    "\tTab",
    "> quote",
    "> - qlist",
    "> ```",
    "> ",
    "|a|b|",
    "|-|-|",
    "| 1 | 2 |",
    "---",
    "***",
    "===",
    "",
    "",
    "",
    "  ",
    "text *em*",
    "- [ ] task",
    "   continued para",
    "  more in item",
    "1.",
    "-",
    "- - x",
    "10. ten",
  ];
  let documents = 0;
  for (let n = 0; n < 400; n++) {
    const text = Array.from({ length: 4 + Math.floor(random() * 12) }, () => pick(lines)).join(
      random() < 0.15 ? "\r\n" : "\n",
    );
    const ends = new Set(prefixes(text).map((prefix) => prefix.length));
    if (random() < 0.33) for (let end = 1; end <= text.length; end++) ends.add(end);
    documents++;
    for (const end of ends) {
      const prefix = text.slice(0, end);
      if (draw(prefix, true) !== draw(prefix, false))
        assert.fail(
          `document ${n} differs from one parse at the prefix\n${JSON.stringify(prefix)}`,
        );
    }
  }
  assert.equal(documents, 400);
});

test("a text with a definition, a footnote or a tag is one parse, and code that looks like one is not", () => {
  assert.equal(splitStreamingMarkdown("A [link][a].\n\n[a]: https://example.com\n"), null);
  assert.equal(splitStreamingMarkdown("A [link][a].\n\n  [a]: https://example.com\n"), null);
  assert.equal(
    splitStreamingMarkdown("Text.\n\n[multi\nline label]: https://example.com\n\nnext"),
    null,
  );
  assert.equal(splitStreamingMarkdown("Claim.[^note]\n\nNext."), null);
  assert.equal(splitStreamingMarkdown("Use [a\\]b].\n\n[a\\]b]: https://example.com\n"), null);
  assert.equal(splitStreamingMarkdown("[foo]\n\n> [foo]: /url\n\nEnd"), null);
  assert.equal(splitStreamingMarkdown("[foo]\n\n- [foo]: /url\n\nEnd"), null);
  assert.equal(splitStreamingMarkdown("One.\n\n<!--\n\n-->\n\nTwo."), null);
  assert.equal(splitStreamingMarkdown("One.\n\n<https://example.com>\n"), null);
  assert.equal(splitStreamingMarkdown(""), null);
  assert.equal(splitStreamingMarkdown("  \n\n"), null);
  assert.deepEqual(splitStreamingMarkdown("One.\n\n```\n<div>\n[^x]\n[a]: b\n\n```\n\nTwo."), [
    "One.",
    "```\n<div>\n[^x]\n[a]: b\n\n```",
    "Two.",
  ]);
});

test("a block ends at a blank line only when the next block is known not to belong to it", () => {
  const blocks = (text) => splitStreamingMarkdown(text);
  // The next block has not begun: nothing is cut.
  assert.deepEqual(blocks("One.\n\n"), ["One."]);
  assert.deepEqual(blocks("One.\n\nTwo"), ["One.", "Two"]);
  assert.deepEqual(blocks("One.\n\n\n\nTwo.\n\n"), ["One.", "Two."]);
  // A fence keeps its blank lines; a list its items and what is indented under them; indented code its blank lines.
  assert.deepEqual(blocks("```\na\n\nb\n```\n\nC"), ["```\na\n\nb\n```", "C"]);
  assert.deepEqual(blocks("- a\n\n- b\n\n  c\n\nD"), ["- a\n\n- b\n\n  c", "D"]);
  assert.deepEqual(blocks("Intro\n- a\n\n- b"), ["Intro\n- a\n\n- b"]);
  assert.deepEqual(blocks("    a\n\n    b\n\nC"), ["    a\n\n    b", "C"]);
  // A list marker does not continue what is not a list, and a rule is not a marker.
  assert.deepEqual(blocks("A\n\n- b"), ["A", "- b"]);
  assert.deepEqual(blocks("- a\n\n- - -\n\nb"), ["- a", "- - -", "b"]);
  // A quote ends at a blank line.
  assert.deepEqual(blocks("> a\n\n> b"), ["> a", "> b"]);
  // Every block is a slice of the text as written.
  assert.deepEqual(blocks("a  \r\nb\r\n\r\nc"), ["a  \r\nb", "c"]);
});

test("the blocks before the last do not change as the reply grows", () => {
  for (const text of Object.values(corpus)) {
    let before = [];
    for (const prefix of prefixes(text)) {
      const blocks = splitStreamingMarkdown(prefix);
      if (blocks === null) {
        before = [];
        continue;
      }
      // What was settled stays: all but the last block of an earlier prefix are the first blocks of this one.
      const settled = before.slice(0, -1);
      assert.deepEqual(
        blocks.slice(0, settled.length),
        settled,
        `a block changed once it was no longer the last, at ${JSON.stringify(prefix)}`,
      );
      before = blocks;
    }
  }
});

test("only the last block of a streaming reply is drawn again for each piece of text", () => {
  // A block is drawn from its own text, and the memo skips a block whose text is the same string as the one drawn before.
  const lines = prefixes(corpus.aReply);
  const finalBlocks = splitStreamingMarkdown(corpus.aReply).length;
  let drawn = 0;
  let previous = [];
  for (const prefix of lines) {
    const blocks = splitStreamingMarkdown(prefix);
    drawn += blocks.filter((block, i) => block !== previous[i]).length;
    previous = blocks;
  }
  // Each new line changes the last block, and one more block begins now and then; drawing every block each time would be
  // lines x blocks / 2 on average.
  assert.equal(
    drawn <= lines.length + finalBlocks,
    true,
    `${drawn} blocks drawn for ${lines.length} lines of ${finalBlocks} blocks`,
  );
});
