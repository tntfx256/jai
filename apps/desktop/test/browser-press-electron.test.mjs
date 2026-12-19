import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// `press` with an element number against real Electron: PageDown, PageUp, Home and End scroll the box around the element (a list, a
// panel) through the real browser manager and CDP session, on test/fixtures/browser-site/inner-scroll.html. The scroll is made by
// the page's own scroll methods: the scenario counts the input events the driver sent, and there are none. The page itself must not
// move (the page is taller than the window, so a scroll of the page would show). Nothing here shows a window or takes the keyboard
// (test/fixtures/electron-background.cjs).
test(
  "press with an element number scrolls the box around it and not the page: rows, a lazy list, the end, the top, and where nothing scrolls",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-press-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 110_000,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");
    const all = [
      r.first,
      ...r.downs,
      r.stuck,
      r.up,
      r.end,
      r.home,
      r.homeAgain,
      r.lazyFirst,
      ...r.lazyDowns,
      ...r.chatUps,
      ...r.chatDowns,
      r.chatHome,
      r.chatEnd,
      r.nothing,
      r.nothingHome,
    ];
    t.diagnostic(
      `ready ${r.readyMs} ms, scenarios ${r.scenariosMs} ms, ${r.commandsTotal} commands; ` +
        `rows: ${[r.first, ...r.downs].map((p) => `${p.at.rowsTop}/${p.ms}ms`).join(" ")}; ` +
        `lazy: ${[r.lazyFirst, ...r.lazyDowns].map((p) => `${p.at.lazyTop}:${p.at.lazyItems}`).join(" ")}; ` +
        `page after the page-wide press: ${r.pageWide.at.pageY}; input in scenarios: ${r.inputInScenarios}`,
    );

    t.diagnostic(
      `chat: ${[...r.chatUps, ...r.chatDowns, r.chatHome, r.chatEnd].map((p) => `${p.key}:${p.at.chatTop}`).join(" ")}; ` +
        `chat in view at the top: ${r.chatUps.at(-1).at.chatInView.join()}`,
    );

    // The page is taller than the window and was never scrolled by any press with n.
    assert.deepEqual(r.start, {
      pageY: 0,
      rowsTop: 0,
      lazyTop: 0,
      lazyItems: 3,
      chatTop: 0,
      chatInView: ["read 1", "read 2", "read 3"],
      inView: ["open 1", "open 2", "open 3"],
    });
    for (const step of all)
      assert.equal(step.at.pageY, 0, `${step.key} ${step.n}: the page scrolled`);

    // Rows: the first PageDown moves the box 0.875 of its 120 px, and later rows are in view.
    assert.equal(
      r.first.outcome,
      `scrolled the box around [${r.open.row3} link "open 3"] down 105 px · same page`,
    );
    assert.equal(r.first.isError, undefined);
    assert.equal(r.first.at.rowsTop, 105);
    assert.deepEqual(r.first.at.inView, ["open 4", "open 5", "open 6"]);
    // Repeated presses go on down the box (each a page) and reach its end, which is said; the page still has not moved.
    assert.deepEqual(
      r.downs.map((p) => p.at.rowsTop),
      [210, 315, 420, 520],
    );
    for (const step of r.downs.slice(0, -1)) assert.doesNotMatch(step.outcome, /at the end/);
    assert.equal(
      r.downs.at(-1).outcome,
      `scrolled the box around [${r.open.row3} link "open 3"] down 100 px · at the end · same page`,
    );
    assert.ok(r.downs.at(-1).at.inView.includes("open 16"));
    assert.equal(
      r.stuck.outcome,
      `the box around [${r.open.row3} link "open 3"] did not move down · at the end · same page`,
    );
    assert.equal(r.stuck.at.rowsTop, 520);
    // Up a page, to the end, and home to the top.
    assert.equal(
      r.up.outcome,
      `scrolled the box around [${r.open.row3} link "open 3"] up 105 px · same page`,
    );
    assert.equal(r.up.at.rowsTop, 415);
    assert.equal(
      r.end.outcome,
      `scrolled the box around [${r.open.row3} link "open 3"] down 105 px · at the end · same page`,
    );
    assert.equal(r.end.at.rowsTop, 520);
    assert.equal(
      r.home.outcome,
      `scrolled the box around [${r.open.row3} link "open 3"] up 520 px · at the top · same page`,
    );
    assert.equal(r.home.at.rowsTop, 0);
    assert.deepEqual(r.home.at.inView, ["open 1", "open 2", "open 3"]);
    assert.equal(
      r.homeAgain.outcome,
      `the box around [${r.open.row3} link "open 3"] did not move up · at the top · same page`,
    );
    // The lazy box on the same page did not move while the rows did.
    for (const step of [r.first, ...r.downs, r.stuck, r.up, r.end, r.home, r.homeAgain]) {
      assert.equal(step.at.lazyTop, 0);
      assert.equal(step.at.chatTop, 0);
    }

    // A lazy list in a box: the first PageDown reaches the end of its three rows (70 px of room) and brings exactly one batch, which
    // the result shows; the list is no longer at its end by the time the page has settled, so that is not said.
    assert.equal(r.lazyFirst.at.lazyItems, 8);
    assert.equal(r.lazyFirst.at.lazyTop, 70);
    assert.equal(r.lazyFirst.isError, undefined);
    assert.equal(
      r.lazyFirst.outcome,
      `scrolled the box around [${r.open.lazy1} link "load 1"] down 70 px · same page`,
    );
    assert.match(r.lazyFirst.body, /load 4/);
    // It goes on down a page at a time, brings one more batch when the new end is reached (to its limit of 13), and then the end is
    // the end.
    assert.deepEqual(
      r.lazyDowns.map((p) => [p.at.lazyTop, p.at.lazyItems]),
      [
        [175, 8],
        [280, 8],
        [370, 13],
        [475, 13],
        [580, 13],
        [670, 13],
      ],
    );
    for (const step of r.lazyDowns.slice(0, -1)) assert.doesNotMatch(step.outcome, /at the end/);
    assert.equal(
      r.lazyDowns.at(-1).outcome,
      `scrolled the box around [${r.open.lazy1} link "load 1"] down 90 px · at the end · same page`,
    );
    for (const step of [r.lazyFirst, ...r.lazyDowns]) {
      assert.equal(step.at.rowsTop, 0, "the box of rows did not move");
      assert.equal(step.at.chatTop, 0, "the chat did not move");
      assert.ok(step.ms < 4_000, `${step.ms} ms`);
    }

    // A chat history (column-reverse: it starts at its bottom, and its offsets are negative above): PageUp goes up to its true top
    // and says so only there, PageDown comes back and says "at the end" only at the bottom, Home is the top and End the bottom.
    const chat = `[${r.open.chat3} link "read 3"]`;
    assert.deepEqual(
      r.chatUps.map((p) => p.at.chatTop),
      [-105, -210, -315, -420, -520],
    );
    assert.deepEqual(
      r.chatUps.map((p) => p.outcome),
      [
        ...Array(4).fill(`scrolled the box around ${chat} up 105 px · same page`),
        `scrolled the box around ${chat} up 100 px · at the top · same page`,
      ],
    );
    assert.ok(r.chatUps[0].at.chatInView.includes("read 5"), r.chatUps[0].at.chatInView.join());
    assert.ok(!r.chatUps[0].at.chatInView.includes("read 1"), r.chatUps[0].at.chatInView.join());
    assert.ok(
      r.chatUps.at(-1).at.chatInView.includes("read 16"),
      r.chatUps.at(-1).at.chatInView.join(),
    );
    assert.ok(!r.chatUps.at(-1).at.chatInView.includes("read 1"));
    assert.deepEqual(
      r.chatDowns.map((p) => p.at.chatTop),
      [-415, -310, -205, -100, 0],
    );
    assert.deepEqual(
      r.chatDowns.map((p) => p.outcome),
      [
        ...Array(4).fill(`scrolled the box around ${chat} down 105 px · same page`),
        `scrolled the box around ${chat} down 100 px · at the end · same page`,
      ],
    );
    assert.ok(r.chatDowns.at(-1).at.chatInView.includes("read 1"));
    assert.equal(
      r.chatHome.outcome,
      `scrolled the box around ${chat} up 520 px · at the top · same page`,
    );
    assert.equal(r.chatHome.at.chatTop, -520);
    assert.equal(
      r.chatEnd.outcome,
      `scrolled the box around ${chat} down 520 px · at the end · same page`,
    );
    assert.equal(r.chatEnd.at.chatTop, 0);
    // The other boxes did not move while the chat did, nor the chat while they did.
    for (const step of [...r.chatUps, ...r.chatDowns, r.chatHome, r.chatEnd]) {
      assert.equal(step.at.rowsTop, 0, "the box of rows did not move");
      assert.equal(step.at.lazyTop, r.lazyDowns.at(-1).at.lazyTop, "the lazy box did not move");
      assert.equal(step.at.pageY, 0);
    }

    // Nothing scrolls at an element no box holds: said, with the way to scroll the page, and nothing moved.
    for (const [step, key] of [
      [r.nothing, "PageDown"],
      [r.nothingHome, "Home"],
    ]) {
      assert.equal(step.isError, true, key);
      assert.equal(
        step.outcome,
        `press ${key} ${r.open.outside} failed: nothing scrolls at element ${r.open.outside}: [${r.open.outside} link "Outside link"] is not inside a box that scrolls up and down; use press ${key} without n to scroll the page`,
      );
      assert.equal(step.at.rowsTop, 0);
    }

    // The driver sent no input at all for any of it: no key, no click, no wheel.
    assert.equal(r.inputInScenarios, 0);
    assert.ok(r.scrolled > 20, "the page-side scroll ran");

    // Without n the press is the page's own, as before: the page scrolls, and by input.
    assert.equal(r.pageWide.outcome, "pressed PageDown · same page");
    assert.ok(r.pageWide.at.pageY > 0, "press without n scrolls the page");
    assert.ok(r.inputAfterPageWide > 0);
  },
);
