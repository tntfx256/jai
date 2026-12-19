// The window of a long transcript (renderer/src/mac/TranscriptWindow.tsx), read through the control and the live region it draws. The
// region says what an expansion did ("60 earlier messages shown. 60 not shown.") and nothing else: a message that arrives, or a window
// cut back when the person returns to the end, moves the first message and the count beside the control, and must not make a screen
// reader say anything. The layout is the Electron test's (chat-session.test.mjs); here the viewport's box is a stub the test moves.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { useTranscriptWindow } = await load("TranscriptWindow");
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;

/** A viewport the test scrolls: its box is these numbers. */
const box = { scrollHeight: 10_000, clientHeight: 500, scrollTop: 0 };
function Window({ total }) {
  const viewportRef = React.useRef(null);
  const attach = React.useCallback((element) => {
    viewportRef.current = element;
    if (!element || element.__box) return;
    element.__box = true;
    for (const name of ["scrollHeight", "clientHeight"])
      Object.defineProperty(element, name, { get: () => box[name], configurable: true });
    Object.defineProperty(element, "scrollTop", {
      get: () => box.scrollTop,
      set: (top) => {
        box.scrollTop = top;
      },
      configurable: true,
    });
  }, []);
  const messageWindow = useTranscriptWindow({
    chatId: "c",
    total,
    viewportRef,
    leftAtEnd: true,
  });
  return h(
    "div",
    { ref: attach, id: "viewport", "data-first": messageWindow.first },
    messageWindow.header,
  );
}

test("the live region changes on an expansion, and not when messages arrive or the window is cut back", async () => {
  let total = 200;
  const page = await dom.mount(h(Window, { total }));
  await dom.settle(20);
  const viewport = () => page.container.querySelector("#viewport");
  const first = () => Number(viewport().dataset.first);
  const status = () => page.container.querySelector('[role="status"]')?.textContent;
  const count = () => page.container.querySelector(".tw-earlier-count")?.textContent ?? null;
  const scrollTo = async (top) => {
    box.scrollTop = top;
    await dom.run(async () => viewport().dispatchEvent(new dom.win.Event("scroll")));
    await dom.settle(20);
  };
  const toEnd = () => scrollTo(box.scrollHeight - box.clientHeight);
  const arrive = async (n) => {
    for (let i = 0; i < n; i++) {
      total++;
      await page.rerender(h(Window, { total }));
      await dom.settle(10);
    }
  };
  const expand = async () => {
    await scrollTo(0);
    await dom.click(page.container.querySelector("button"));
    await dom.settle(50);
  };
  try {
    // Opened at its end: 80 of 200 drawn, and nothing said.
    await toEnd();
    assert.equal(first(), 120);
    assert.equal(count(), "120 not shown");
    assert.equal(status(), "");

    // An expansion says what it did.
    await expand();
    assert.equal(first(), 60);
    assert.equal(status(), "60 earlier messages shown. 60 not shown.");

    // Back at the end, messages arrive: the first message moves with each, the count beside the control follows, the region stays.
    await toEnd();
    assert.equal(first(), 60);
    for (let i = 1; i <= 3; i++) {
      await arrive(1);
      assert.equal(first(), 60 + i, "the window did not keep its size");
      assert.equal(count(), `${60 + i} not shown`);
      assert.equal(
        status(),
        "60 earlier messages shown. 60 not shown.",
        `the region changed after ${i} arrivals`,
      );
    }

    // Reading above the end, the window keeps its first message and grows with what arrives; coming back to the end cuts it back,
    // which moves the first message, and says nothing.
    await scrollTo(box.scrollHeight - box.clientHeight - 3000);
    await arrive(5);
    assert.equal(first(), 63, "the window moved while the person was reading");
    await toEnd();
    assert.equal(first(), 68, "the window was not cut back at the end");
    assert.equal(
      status(),
      "60 earlier messages shown. 60 not shown.",
      "the region changed when the window was cut back",
    );

    // The next expansion says its own numbers, and the last one that all are shown.
    await expand();
    assert.equal(first(), 8);
    assert.equal(status(), "60 earlier messages shown. 8 not shown.");
    await expand();
    assert.equal(first(), 0);
    assert.equal(status(), "All earlier messages are shown.");
  } finally {
    await page.unmount();
  }
});
