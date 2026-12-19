import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// A Markdown link to a local file, run for real: the path is asked of the main process (window.jai.pathStatus, stubbed here), a file that
// exists becomes a link that opens through openPath, and a file that does not is shown with its path once the answer comes.
const { ChatMarkdown, ChatIdContext } = await load("ChatTranscript.tsx", "LinkMenu.tsx");

const asked = [];
const opened = [];
window.jai = {
  pathStatus: async (chatId, paths) => {
    asked.push(...paths);
    return Object.fromEntries(
      paths.map((path) => [
        path,
        path.endsWith("202611.pdf") ? { path: "/Users/n/Docs/202611.pdf", kind: "file" } : null,
      ]),
    );
  },
  openPath: async (chatId, path) => {
    opened.push([chatId, path]);
    return "opened";
  },
  revealPath: async () => true,
};

test("a file link opens through openPath, and a missing one shows its path once the main process answers", async () => {
  const view = await dom.mount(
    React.createElement(
      ChatIdContext.Provider,
      { value: "chat-1" },
      React.createElement(ChatMarkdown, {
        content:
          "Here: [invoice](file:///Users/n/Docs/202611.pdf) and [old](</Users/n/Docs/202610.pdf>).",
      }),
    ),
  );
  await dom.settle(60);
  assert.deepEqual(asked.sort(), ["/Users/n/Docs/202610.pdf", "/Users/n/Docs/202611.pdf"]);
  const link = view.container.querySelector("a.ws-file-words");
  assert.equal(link.textContent, "invoice");
  assert.equal(link.getAttribute("href"), "file:///Users/n/Docs/202611.pdf");
  const missing = view.container.querySelector(".ws-file-missing");
  assert.equal(missing.textContent, "old (/Users/n/Docs/202610.pdf)");
  assert.equal(view.container.querySelectorAll("a").length, 1);
  await dom.click(link);
  assert.deepEqual(opened, [["chat-1", "/Users/n/Docs/202611.pdf"]]);
  await view.unmount();
});
