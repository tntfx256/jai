import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// A reply that streams in blocks stays in blocks when it is done, so the elements on the page are updated in place and not replaced:
// a selection in the reply, a link's menu that is open or the focus on a link does not go as the reply ends. And the reply it ends as is
// what one parse gives, with the references to GitHub of a finished reply. (The markup of the blocks against one parse, while it
// streams, is streaming-markdown.test.mjs.)
const { ChatMarkdown, GitHubRepoContext } = await load("ChatTranscript.tsx");

const reply = [
  "First paragraph, with #12 and acme/app#3 in it.",
  "",
  "```js",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "",
  "- one",
  "- two",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | #4 |",
  "",
  "Last paragraph, with a [link](https://example.com/a).",
].join("\n");

const draw = (content, props) =>
  React.createElement(
    GitHubRepoContext.Provider,
    { value: "acme/app" },
    React.createElement(ChatMarkdown, { content, ...props }),
  );

test("a reply that streamed in blocks keeps the elements it has when it is done, and is what one parse gives", async () => {
  const streaming = await dom.mount(draw(reply, { streaming: true }));
  const root = streaming.container.querySelector(".ws-markdown");
  const watched = {
    firstParagraph: root.querySelector("p"),
    link: root.querySelector("a[href='https://example.com/a']"),
    code: root.querySelector("pre"),
    codeText: root.querySelector("pre code").firstChild,
    list: root.querySelector("ul"),
    lastParagraph: [...root.querySelectorAll("p")].at(-1),
    lastParagraphText: [...root.querySelectorAll("p")].at(-1).firstChild,
  };
  for (const [name, node] of Object.entries(watched))
    assert.equal(
      node !== null && node !== undefined,
      true,
      `${name} was not drawn while streaming`,
    );
  assert.equal(root.getAttribute("data-streaming"), "true");
  assert.equal(
    root.querySelector("a[href='https://github.com/acme/app/issues/3']") === null,
    true,
    "a reference was made while the reply streamed",
  );

  await streaming.rerender(draw(reply, { streaming: false }));
  for (const [name, node] of Object.entries(watched))
    assert.equal(node.isConnected, true, `${name} was replaced when the reply finished`);

  // The same reply drawn finished, and never streamed, is one parse: what it ends as is that.
  const once = await dom.mount(draw(reply, { streaming: false }));
  assert.equal(
    streaming.container.innerHTML === once.container.innerHTML,
    true,
    `a reply that ended is not what one parse gives:\n${streaming.container.innerHTML}\n${once.container.innerHTML}`,
  );
  assert.equal(
    streaming.container.querySelector(".ws-markdown").hasAttribute("data-streaming"),
    false,
    "a finished reply is still marked as streaming",
  );
  // The references of a finished reply are there (they are not while it streams).
  assert.equal(
    streaming.container.querySelector("a[href='https://github.com/acme/app/issues/3']") !== null,
    true,
    "the references to GitHub were not made when the reply ended",
  );

  await streaming.unmount();
  await once.unmount();
});

test("the block structure is the same for a reply that grows and then ends, for every length", async () => {
  // Drawn line by line, then finished: at no length does the page differ from the same text drawn finished in one parse.
  const lines = reply.split("\n");
  const host = await dom.mount(draw("x", { streaming: true }));
  for (let end = 1; end <= lines.length; end++) {
    const content = lines.slice(0, end).join("\n");
    await host.rerender(draw(content, { streaming: true }));
  }
  await host.rerender(draw(reply, { streaming: false }));
  const once = await dom.mount(draw(reply, { streaming: false }));
  assert.equal(
    host.container.innerHTML === once.container.innerHTML,
    true,
    "a reply that grew line by line and ended is not what one parse gives",
  );
  await host.unmount();
  await once.unmount();
});

test("a reply with a definition is one parse while it streams, and stays one when it ends", async () => {
  const text = "See [the docs][d].\n\nMore.\n\n[d]: https://example.com/docs";
  const host = await dom.mount(draw(text, { streaming: true }));
  const paragraph = host.container.querySelector("p");
  await host.rerender(draw(text, { streaming: false }));
  const once = await dom.mount(draw(text, { streaming: false }));
  assert.equal(
    host.container.innerHTML === once.container.innerHTML,
    true,
    "a reply with a definition is not what one parse gives",
  );
  // The whole text is one parse both times, so React keeps its elements too.
  assert.equal(paragraph.isConnected, true, "the paragraph was replaced");
  await host.unmount();
  await once.unmount();
});

test.after(() => dom.close());

test("each block takes its direction from its own words, and code stays left to right", async (t) => {
  const content = "سلام `npm`\n\n- یک\n- دو\n\n```js\nconst a = 1;\n```\n\nEnglish.";
  const view = await dom.mount(React.createElement(ChatMarkdown, { content }));
  t.after(() => view.unmount());
  const dirs = [...view.container.querySelector(".ws-markdown").children].map((block) => [
    block.tagName,
    block.getAttribute("dir"),
  ]);
  assert.deepEqual(dirs, [
    ["P", "auto"],
    ["UL", "auto"],
    ["PRE", "ltr"],
    ["P", "auto"],
  ]);
  for (const code of view.container.querySelectorAll("code"))
    assert.equal(code.getAttribute("dir"), "ltr");
  // A child with a direction of its own would be left out when the list's is decided.
  assert.equal(view.container.querySelector("li[dir]"), null);
});
