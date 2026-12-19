// A Markdown file's front matter in the Files preview (docs/design/file-explorer.md, "Front matter as properties"): only a key-led `---`
// block on the first line is read, from YAML's parse tree with every value as written; one that doesn't parse is shown as written; the
// rest is the text.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { splitFrontMatter, FilesMarkdown } = await load("frontMatter", "FilesMarkdown");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const doc = dom.document;

const map = (...entries) => ({ entries });
/** How long a call takes, in milliseconds; the best of three, so one pause of a busy machine doesn't count. */
const time = (fn) =>
  Math.min(
    ...[0, 1, 2].map(() => {
      const started = performance.now();
      fn();
      return performance.now() - started;
    }),
  );
const props = (...entries) => ({ kind: "properties", data: map(...entries) });

const skill = [
  "---",
  "name: article-publishing",
  'description: "Prepare an article: one source, three versions."',
  "metadata:",
  '  version: "1.0"',
  "tags: [agents, harness]",
  "draft: true",
  "series:",
  "---",
  "# Article publishing",
  "",
  "Turn one article into the versions each platform needs.",
].join("\n");

test("a key-led block on the first line is read as properties, in order, and the text after it is the body", () => {
  const { front, body } = splitFrontMatter(skill);
  assert.deepEqual(
    front,
    props(
      ["name", "article-publishing"],
      ["description", "Prepare an article: one source, three versions."],
      ["metadata", map(["version", "1.0"])],
      ["tags", ["agents", "harness"]],
      ["draft", "true"],
      ["series", null],
    ),
  );
  assert.equal(
    body,
    "# Article publishing\n\nTurn one article into the versions each platform needs.",
  );
});

test("a multi-line value keeps its lines, without the line break YAML adds at its end", () => {
  assert.deepEqual(
    splitFrontMatter("---\ndescription: |\n  line one\n  line two\nk: {}\n---\n").front,
    props(["description", "line one\nline two"], ["k", map()]),
  );
});

test("every value is drawn as written: numbers, booleans, dates and tags stay text, and keys keep the file's order", () => {
  const { front } = splitFrontMatter(
    [
      "---",
      "b: 1.10",
      "2: 02134",
      "1: True",
      "big: 12345678901234567890",
      "hex: 0x1F",
      "d: !!timestamp 2026-01-01",
      "bin: !!binary aGVsbG8=",
      "set: !!set {a, b}",
      "f: !!js/function 'function () { return 1 }'",
      "---",
    ].join("\n"),
  );
  assert.deepEqual(
    front,
    props(
      ["b", "1.10"],
      ["2", "02134"],
      ["1", "True"],
      ["big", "12345678901234567890"],
      ["hex", "0x1F"],
      ["d", "2026-01-01"],
      ["bin", "aGVsbG8="],
      ["set", map(["a", null], ["b", null])],
      ["f", "function () { return 1 }"],
    ),
  );
});

test("CRLF, a BOM, a closing ... and a U+2028 inside a value are read as written", () => {
  assert.deepEqual(splitFrontMatter("﻿---\r\ndate: 2026-12-08\r\nn: 3\r\n...\r\nText"), {
    front: props(["date", "2026-12-08"], ["n", "3"]),
    body: "Text",
  });
  assert.deepEqual(splitFrontMatter("---\ntitle: a ...\nmore: b\n---\nText"), {
    front: props(["title", "a ..."], ["more", "b"]),
    body: "Text",
  });
});

test("YAML that doesn't parse, a duplicate key, a key that is a map, a looping alias or too deep a value is kept as written", () => {
  for (const block of [
    "name: a\ndescription: Prepare an article: one source",
    "a: 1\na: 2",
    "a: &x\n  b: *x",
    "a: &x [*x]\nb: 1",
    "a: &x 1\nb: *y",
    "? {a: [b]}\n: 1\nc: 2",
    // Seventeen levels of maps, one more than the limit.
    Array.from({ length: 18 }, (_, i) => `${"  ".repeat(i)}k${i}:`).join("\n") + " x",
  ]) {
    const { front, body } = splitFrontMatter(`---\n${block}\n---\nText`);
    assert.deepEqual(front, { kind: "unreadable", text: block }, block);
    assert.equal(body, "Text");
  }
  // Aliases nested in aliases: the walk stops at its budget rather than multiplying.
  const bomb = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
  for (let i = 1; i < 9; i++)
    bomb.push(
      `${"abcdefghi"[i]}: &${"abcdefghi"[i]} [${Array(10)
        .fill("*" + "abcdefghi"[i - 1])
        .join(", ")}]`,
    );
  // Ten to the ninth values if it were expanded; the budget stops it at once.
  assert.ok(
    time(() =>
      assert.equal(splitFrontMatter(`---\n${bomb.join("\n")}\n---\n`).front.kind, "unreadable"),
    ) < 2000,
    "an alias bomb is refused",
  );
  // At most yaml's own 100 aliases are drawn; one more and the block is shown as written. A second document in the block is shown,
  // not dropped.
  const aliases = (n) => `---\na: &a x\nl:\n${"  - *a\n".repeat(n)}---\n# T`;
  assert.equal(splitFrontMatter(aliases(100)).front.data.entries[1][1].length, 100);
  assert.equal(splitFrontMatter(aliases(101)).front.kind, "unreadable");
  assert.deepEqual(splitFrontMatter("---\ntitle: A\n--- # meta\ntags: [x]\n---\nT").front, {
    kind: "unreadable",
    text: "title: A\n--- # meta\ntags: [x]",
  });
  // A key that is an alias reads as its anchor's text; a quoted first key may hold an escaped quote.
  assert.deepEqual(splitFrontMatter("---\n&k a: 1\n*k : 2\n---\n").front.kind, "unreadable");
  assert.deepEqual(splitFrontMatter('---\n"a\\"b": 1\n---\n').front, props(['a"b', "1"]));
  // An alias to a value that isn't a loop is followed.
  assert.deepEqual(
    splitFrontMatter("---\na: &x [1, 2]\nb: *x\n---\n").front,
    props(["a", ["1", "2"]], ["b", ["1", "2"]]),
  );
});

test("Markdown that only looks like a block stays Markdown", () => {
  for (const text of [
    // A thematic break, a paragraph, another break.
    "---\n\nA paragraph between two breaks.\n\n---\n",
    // One `Word:` line of prose that YAML refuses.
    "---\nUpdate: we shipped the beta.\n\nThanks to everyone who tested it.\n\n---\n\n## Notes\n",
    // A list, not keys.
    "---\n- a: 1\n---\nText",
    // Never closed, or not on the first line.
    "---\ntitle: never closed\n\nText",
    "--- \nnot: closed",
    "# Title\n---\ntitle: x\n---\n",
  ]) {
    assert.deepEqual(splitFrontMatter(text), { front: null, body: text }, text);
  }
  // An empty block is front matter with nothing in it: both rules go. A space after the opening `---` is allowed.
  assert.deepEqual(splitFrontMatter("---\n---\nText"), { front: null, body: "Text" });
  assert.deepEqual(splitFrontMatter("--- \ntitle: x\n---\nText"), {
    front: props(["title", "x"]),
    body: "Text",
  });
});

test("a block over 64 KB is shown as written without being read; a long line is quick", () => {
  // Over 64 KB: shown as written, never parsed, also with a single key line (one key and a long list under it).
  const keys = Array.from({ length: 5000 }, (_, i) => `k${i}: value number ${i}`).join("\n");
  assert.equal(splitFrontMatter(`---\n${keys}\n---\nText`).front.kind, "unreadable");
  const oneKey = `---\nl:\n${"  - a value in a long list\n".repeat(3000)}---\nText`;
  assert.equal(splitFrontMatter(oneKey).front.kind, "unreadable");
  // Just under the limit, 6,000 keys are all drawn.
  const block = (n) => `---\n${Array.from({ length: n }, (_, i) => `k${i}: v`).join("\n")}\n---\n`;
  assert.equal(splitFrontMatter(block(6000)).front.data.entries.length, 6000);
  // Four times the line takes about four times as long, not sixteen: checked against a run of the same code, so a busy machine
  // doesn't fail it.
  const line = (n) => `---\na${" ".repeat(n)}\n---\nText`;
  assert.equal(splitFrontMatter(line(20000)).front, null);
  const short = time(() => splitFrontMatter(line(5000)));
  const long = time(() => splitFrontMatter(line(20000)));
  assert.ok(long < 8 * short + 20, `the key check doesn't backtrack (${long} ms, ${short} ms)`);
});

const render = (text) =>
  dom.mount(
    React.createElement(FilesMarkdown, {
      text,
      chatId: "c1",
      root: "/tmp/articles",
      path: "SKILL.md",
      onOpenFile() {},
    }),
  );
const section = () => doc.querySelector("section.fp-props");

test("the preview draws the properties above the text, named by their title, and no bold heading made of the block", async () => {
  const view = await render(skill);
  await dom.settle(10);
  const props = section();
  assert.ok(props, "a Properties block");
  assert.equal(doc.getElementById(props.getAttribute("aria-labelledby")).textContent, "Properties");
  const rows = [...props.querySelectorAll(":scope > .fp-props-rows > .fp-props-row")].map((row) => [
    row.querySelector("dt").textContent,
    row.querySelector("dd").textContent,
  ]);
  assert.deepEqual(rows, [
    ["name", "article-publishing"],
    ["description", "Prepare an article: one source, three versions."],
    ["metadata", "version1.0"],
    ["tags", "agents, harness"],
    ["draft", "true"],
    ["series", "Empty"],
  ]);
  assert.equal(props.querySelectorAll(".fp-props-chip").length, 2);
  // Above the text.
  assert.ok(
    props.compareDocumentPosition(doc.querySelector(".fp-markdown h1")) &
      dom.win.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const headings = [...doc.querySelectorAll(".fp-markdown :is(h1, h2)")].map((h) => h.textContent);
  assert.deepEqual(headings, ["Article publishing"]);
  assert.equal(doc.querySelector(".fp-markdown hr"), null);
  await view.unmount();
});

test("a block that isn't YAML is shown as written, with a line saying so; a looping alias doesn't break the preview", async () => {
  let view = await render("---\nname: a\ndescription: one: two\n---\n# Title");
  await dom.settle(10);
  assert.match(section().textContent, /Not valid YAML, so it is shown as written\./);
  assert.equal(section().querySelector("pre").textContent, "name: a\ndescription: one: two");
  await view.unmount();
  view = await render("---\na: &x\n  b: *x\n---\n# T");
  await dom.settle(10);
  assert.equal(section().querySelector("pre").textContent, "a: &x\n  b: *x");
  assert.equal(doc.querySelector(".fp-markdown h1").textContent, "T");
  await view.unmount();
});

test("a file with no front matter renders as before", async () => {
  const view = await render("# Title\n\n---\n\nText");
  await dom.settle(10);
  assert.equal(section(), null);
  assert.equal(doc.querySelectorAll(".fp-markdown hr").length, 1);
  await view.unmount();
});
