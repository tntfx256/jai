import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { design, bundle, buildCss, rendererEntry, rendererShell } from "../renderer/bundle.mjs";
import { electronAvailable, root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The open chat's transcript where a person meets it: the renderer as the app builds it, in an Electron window that is never shown
// (so it lays out, and scrolls, for real), against a small stub engine (fixtures/chat-session-page.js). What it checks, for the one
// component that draws the open chat (ChatSessionView): where the transcript is scrolled to as chats are opened and left, which chat a
// file link is resolved for in an agent's work and in the open transcript, and how a long transcript draws only its latest messages and shows
// the earlier ones (TranscriptWindow.tsx), and how that window stays within its size as messages arrive.
//
// Elements are never handed to assert: node:assert inspects a DOM element for seconds, and hides the message. The page returns numbers,
// strings and booleans.
const TOLERANCE_PX = 1;

test(
  "ChatSessionView against real Electron: scroll position across chats, a chat opened for the first time, the chat each file link belongs to, and the window of a long transcript",
  { skip: electronAvailable ? false : skipReason, timeout: 240_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jai-chat-session-"));
    try {
      const pageDir = join(dir, "page");
      mkdirSync(pageDir);
      const cssDir = join(dir, "css");
      mkdirSync(cssDir);
      writeFileSync(join(pageDir, "renderer.js"), await bundle(rendererEntry));
      writeFileSync(join(pageDir, "renderer.css"), await buildCss(cssDir));
      writeFileSync(
        join(pageDir, "renderer.html"),
        rendererShell(
          readFileSync(join(design, "src/index.html"), "utf8"),
          '<script src="chat-session-page.js"></script><script src="renderer.js"></script>',
        ),
      );
      copyFileSync(
        join(root, "test", "fixtures", "chat-session-page.js"),
        join(pageDir, "chat-session-page.js"),
      );
      const { result, err } = await runElectron({
        main: join(root, "test", "fixtures", "chat-session-main.cjs"),
        env: { JAI_SESSION_PAGE: pageDir },
        timeoutMs: 200_000,
      });
      assert.equal(result.error, undefined, `${result.error}\n${err}`);
      assert.deepEqual(result.consoleErrors, []);
      assert.deepEqual(result.problems.errors, []);
      const {
        boot,
        scroll,
        links,
        transcriptWindow: win,
        agentWindow: agent,
        windowBound: w,
      } = result;

      // The chat that opens at start was not opened before: it sits at its end, where its latest message is.
      assert.equal(boot.title, "Chat p", "the first chat opens at start");
      assert.ok(
        boot.reading.fromEnd <= TOLERANCE_PX,
        `the chat at start is ${boot.reading.fromEnd}px from its end: ${JSON.stringify(boot.reading)}`,
      );

      // A chat opened for the first time sits at its end, however long it is.
      assert.ok(
        scroll.firstOpen.scrollHeight > 3 * scroll.firstOpen.clientHeight,
        "a chat long enough to scroll",
      );
      assert.ok(
        scroll.firstOpen.fromEnd <= TOLERANCE_PX,
        `chat a, opened for the first time, is ${scroll.firstOpen.fromEnd}px from its end`,
      );
      assert.ok(
        scroll.newChat.fromEnd <= TOLERANCE_PX,
        `chat c, opened for the first time, is ${scroll.newChat.fromEnd}px from its end`,
      );

      // Scrolled to the middle of chat a, left for chat b and come back: where it was, within a pixel.
      assert.ok(
        scroll.scrolledTo.fromEnd > scroll.scrolledTo.clientHeight,
        "scrolled well away from the end",
      );
      assert.ok(
        Math.abs(scroll.back.scrollTop - scroll.scrolledTo.scrollTop) <= TOLERANCE_PX,
        `chat a was at ${scroll.scrolledTo.scrollTop} and came back at ${scroll.back.scrollTop}`,
      );
      assert.ok(scroll.other.fromEnd <= TOLERANCE_PX, "chat b, between, is at its end");
      assert.equal(scroll.sameViewport, true, "chat a's transcript was made again and not kept");
      assert.ok(scroll.sessions >= 2, "the chats opened stay mounted");

      // A chat left at its end is at its end when it is opened again.
      assert.ok(
        scroll.endAgain.fromEnd <= TOLERANCE_PX,
        `chat a, left at its end, comes back ${scroll.endAgain.fromEnd}px from it`,
      );

      // Each chat is read once, however often it is opened.
      const reads = Object.groupBy(scroll.getChatCalls, (id) => id);
      for (const [id, list] of Object.entries(reads))
        assert.equal(list.length, 1, `chat ${id} was read ${list.length} times`);

      // A file link is resolved for the chat whose text it is in: the agent's own, not the chat's it sits beside.
      assert.equal(
        links.title,
        "Chat p",
        "the agent opens beside its chat, which stays the main chat",
      );
      assert.ok(
        links.mainLink?.endsWith("docs/notes.md") && links.agentLink?.endsWith("docs/notes.md"),
      );
      const askedFor = (chatId) =>
        links.pathStatus.filter(
          (call) => call.chatId === chatId && call.paths.includes("docs/notes.md"),
        );
      assert.ok(askedFor("p").length >= 1, "the path in the chat is asked about for the chat");
      assert.ok(askedFor("t").length >= 1, "the path in the agent's work is asked about for it");
      assert.deepEqual(
        links.pathStatus.filter((call) => call.chatId !== "p" && call.chatId !== "t"),
        [],
      );

      // ---- A long transcript draws its latest messages --------------------------------------------------------------------------------
      const near = (a, b) => Math.abs(a - b) <= TOLERANCE_PX;
      // A chat of 500 messages mounts at most 80 items, opens at its end, and says how many are not on screen.
      assert.ok(win.open.items <= 80, `a chat of 500 messages mounted ${win.open.items} items`);
      assert.equal(win.open.items, 80, "the latest 80 are drawn");
      assert.equal(win.open.firstId, "e-420", "the window starts at the 421st message");
      assert.equal(win.open.count, "420 not shown");
      assert.ok(win.open.fromEnd <= TOLERANCE_PX, "the long chat opens at its end");

      // A scroll the page makes (to the top, as focusing the control would) is not the person's, and loads nothing.
      assert.equal(win.pageScroll.items, 80, "a scroll that the page makes loaded messages");

      // A click: the control stays where it is, keeps focus, and exactly one step of messages opens under it.
      assert.equal(win.beforeClick.controlFocused, true, "the control took focus");
      assert.equal(win.click.items, win.beforeClick.items + 60, "a click shows 60 more messages");
      assert.equal(win.click.sameButton, true, "the control was drawn again (it would lose focus)");
      assert.ok(
        near(win.click.controlOffset, win.beforeClick.controlOffset),
        `the control moved from ${win.beforeClick.controlOffset}px to ${win.click.controlOffset}px from the top after a click`,
      );
      assert.equal(win.click.controlFocused, true, "the control lost focus on a click");
      assert.equal(win.click.count, "360 not shown");
      // The design: no loading state unless opening 60 messages takes longer than 150 ms (then the control takes aria-busy).
      const opened = `opening 60 messages, three times: ${win.openMs.join(", ")} ms to the next frame`;
      console.log(opened);
      assert.equal(win.openMs.length, 3, opened);
      assert.ok(Math.min(...win.openMs) < 150, opened);
      // The messages that open above are not read out as additions to the log while they are laid out, and the log is itself again after.
      assert.equal(win.duringClick.logLive, "off", "the log was announcing the earlier messages");
      assert.equal(win.click.logLive, null, "the log stayed silent after the expansion");
      assert.equal(win.beforeClick.logLive, null);
      assert.equal(win.click.announced, "60 earlier messages shown. 360 not shown.");
      // The transcript is still at the top, where scrolling loads more: a click never chains into a scroll load, however long it waits
      // and however the person moves inside the zone they never left.
      assert.equal(win.afterWaiting.items, win.click.items, "a click went on to load more");
      assert.equal(win.insideZone.items, win.click.items, "a scroll inside the zone loaded more");

      // The visible count survives a switch away and back, at the position it was left at.
      assert.equal(win.back.items, 140, "the window was not kept across a switch");
      assert.equal(win.back.count, "360 not shown");
      assert.ok(near(win.back.scrollTop, 0), `chat e came back at ${win.back.scrollTop}`);

      // A click with the transcript scrolled a little: the same.
      assert.equal(win.secondClick.items, win.beforeSecondClick.items + 60);
      assert.ok(
        near(win.secondClick.controlOffset, win.beforeSecondClick.controlOffset),
        `the control moved from ${win.beforeSecondClick.controlOffset}px to ${win.secondClick.controlOffset}px after a click at a scroll of 12`,
      );

      // A click with the control half out of the box (the browser could anchor on a message instead): the same.
      assert.ok(
        win.beforeThirdClick.controlOffset < 0 && win.beforeThirdClick.controlOffset > -30,
        `the control was ${win.beforeThirdClick.controlOffset}px from the top, not half out of it`,
      );
      assert.equal(win.thirdClick.items, win.beforeThirdClick.items + 60);
      assert.ok(
        near(win.thirdClick.controlOffset, win.beforeThirdClick.controlOffset),
        `the control moved from ${win.beforeThirdClick.controlOffset}px to ${win.thirdClick.controlOffset}px after a click when it was half out of the box`,
      );

      // Scrolling toward the top: the message being read stays where it is, wherever the transcript is, and one step loads at a time.
      assert.ok(win.scrolls.length >= 4, "the scroll steps ran");
      let drawn = win.thirdClick.items;
      for (const [step, scroll] of win.scrolls.entries()) {
        const where = `scroll step ${step} (to ${scroll.top}px, ${scroll.count ?? "none"} left)`;
        assert.equal(scroll.itemsBefore, drawn, `${where}: the messages drawn before it`);
        assert.equal(scroll.items, drawn + 60, `${where}: exactly one step is shown`);
        drawn = scroll.items;
        assert.ok(
          near(scroll.offsetAfter, scroll.offsetBefore),
          `${where}: the message being read (${scroll.readingId}) moved from ${scroll.offsetBefore}px to ${scroll.offsetAfter}px`,
        );
      }
      const last = win.scrolls.at(-1);
      assert.equal(last.items, 500, "every message is drawn after the last expansion");
      assert.equal(last.control, false, "the control is gone when nothing is left");
      assert.equal(last.announced, "All earlier messages are shown.");
      assert.equal(last.firstId, "e-0");
      assert.equal(win.composerFocused, true, "a scroll took focus from the composer");
      // Fewer than a step left, at a scroll a little below the top.
      assert.ok(
        near(win.lastScroll.offsetAfter, win.lastScroll.offsetBefore),
        `the message being read moved from ${win.lastScroll.offsetBefore}px to ${win.lastScroll.offsetAfter}px when the last 20 were shown`,
      );
      assert.equal(win.lastScroll.items, 100);
      assert.equal(win.lastScroll.control, false);
      assert.equal(win.lastScroll.focusedTag, "TEXTAREA", "the last scroll expansion moved focus");

      // After the last expansion by a click, focus (which was on the control) is on the transcript, and the person is told.
      assert.equal(win.openF.count, "20 not shown");
      assert.equal(win.lastClick.items, 100);
      assert.equal(win.lastClick.control, false, "the control is still there with nothing to show");
      assert.equal(
        win.lastClick.viewportFocused,
        true,
        "focus is not on the transcript after the last expansion",
      );
      assert.equal(win.lastClick.announced, "All earlier messages are shown.");
      assert.ok(
        near(win.lastClick.firstOffset, 24),
        "the first message is the first thing on the page",
      );
      assert.equal(win.fAgain.items, 100, "a chat that was shown in full is shown in full again");

      // A long agent's work in the inspector draws a window too: it opens at its newest step, and at its start, where the control is, a click works there as well.
      assert.ok(
        agent.open.items <= 80,
        `an agent of 200 messages mounted ${agent.open.items} items`,
      );
      assert.equal(agent.open.count, "120 not shown");
      assert.ok(agent.open.scrollTop > 0, "an agent's work opens at its newest step");
      assert.equal(agent.top.scrollTop, 0);
      assert.equal(agent.click.items, agent.top.items + 60);
      assert.ok(
        near(agent.click.controlOffset, agent.top.controlOffset),
        "the agent's control moved on a click",
      );
      assert.equal(agent.click.controlFocused, true, "the agent's control lost focus on a click");

      // ---- The window of a chat that stays open ----------------------------------------------------------------------------------
      // The window of a chat that stays open does not grow with what arrives, but what the person is reading stays where it is.
      assert.equal(w.open.items, 80);
      assert.equal(w.open.count, "120 not shown");
      assert.equal(w.arrivedAtEnd.items, 80, "the window grew while the person was at the end");
      assert.equal(
        w.arrivedAtEnd.firstId,
        "h-150",
        "the first message did not leave as messages arrived",
      );
      assert.equal(w.arrivedAtEnd.lastId, "h-229");
      assert.ok(w.arrivedAtEnd.fromEnd <= TOLERANCE_PX, "the chat stayed at its end");
      assert.ok(w.up.fromEnd > 0, "the person is reading above the end");
      assert.equal(
        w.arrivedWhileReading.items,
        90,
        "what arrived is drawn below, and nothing leaves",
      );
      assert.equal(w.arrivedWhileReading.firstId, w.up.firstId);
      assert.equal(w.arrivedWhileReading.lastId, "h-239");
      assert.ok(
        near(w.arrivedWhileReading.readingOffset, w.readingOffset),
        `the message being read (${w.readingId}) moved from ${w.readingOffset}px to ${w.arrivedWhileReading.readingOffset}px`,
      );
      assert.equal(w.backAtEnd.items, 80, "the window was not cut back at the end");
      assert.equal(w.backAtEnd.firstId, "h-160");
      assert.ok(w.backAtEnd.fromEnd <= TOLERANCE_PX);
      assert.equal(w.expanded.items, 140, "a step is 60 messages");
      assert.equal(w.expanded.firstId, "h-100");
      assert.equal(w.expandedThenArrived.items, 140, "the step is part of the window's size");
      assert.equal(w.expandedThenArrived.firstId, "h-120");
      assert.equal(w.expandedThenArrived.lastId, "h-259");
      assert.ok(w.expandedThenArrived.fromEnd <= TOLERANCE_PX);
      assert.equal(
        w.reopened.items,
        140,
        "a chat opened again remembers its step and not what arrived",
      );
      assert.equal(w.reopened.lastId, "h-309");
      assert.equal(w.reopened.count, "170 not shown");
      assert.ok(w.reopened.fromEnd <= TOLERANCE_PX);
      assert.equal(w.shortOpen.items, 20);
      assert.equal(w.shortOpen.count, null, "a short chat has no control");
      assert.equal(w.shortGrew.items, 80, "a chat that opened short grew without bound");
      assert.equal(w.shortGrew.count, "10 not shown");
      assert.equal(w.shortGrew.lastId, "i-89");
      assert.ok(w.shortGrew.fromEnd <= TOLERANCE_PX);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
