import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Acting inside frames from another site (each in a process, and so a session, of its own) against real Electron (stage C3, PR 3b):
// click, type, fill and press with an element number on a frame of localhost on a page of 127.0.0.1, a frame inside it from its own
// origin, and a frame of another.localhost inside that, through the real browser manager, the real CDP session and the real
// accessibility tree, on the pages test/fixtures/browser-site/oopif*.html. What a page holds is read by the fixture itself, from each
// frame, and what a frame told its own server is read from the server. Nothing here shows a window, takes the keyboard or can open a
// native panel (the pages hold no select list, file input, date or colour input; test/fixtures/electron-background.cjs).
test(
  "the agent driver acts inside frames from another site: clicks, typing, nested frames, below the fold, a tall frame, a covered and a scaled frame, a narrow pane, gone refs, press with n, where a frame is from, frames that start paused, and print() in a frame",
  { skip: skipReason, timeout: 300_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-oopif-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 290_000,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");
    assert.equal(r.nativeDialogs, 0, "no native dialog was asked for");
    t.diagnostic(
      `ready ${r.readyMs} ms, scenarios ${r.scenariosMs} ms, ${r.commandsTotal} commands; ` +
        `scaled mouse ${JSON.stringify(r.scaled?.mouse)}; tall scroll ${JSON.stringify(r.tall?.before)} -> ${JSON.stringify(r.tall?.after)}; ` +
        `nested scroll page ${r.nested?.after?.scrollY} mid ${r.nested?.midScroll}; frame boxes ${JSON.stringify(r.clicks?.frameBox)}`,
    );

    // Clicks: each lands in the frame that holds the element (once) and is told to that frame's own server, from its own origin; the
    // frame with a border and padding is clicked at its content box (a shift of 15 px would miss the button); nothing reaches the page.
    const clicks = r.clicks;
    assert.match(clicks.status, /^loaded · /);
    assert.match(
      clicks.body,
      /\(iframe "Pay" localhost:\d+\)/,
      "the marker names the frame's host",
    );
    assert.match(clicks.body, /\(iframe "Bordered" localhost:\d+\)/);
    for (const click of [clicks.pay, clicks.bordered, clicks.own])
      assert.equal(click.isError, undefined, click.outcome);
    assert.match(clicks.pay.outcome, /^clicked \[\d+ button "Child button"\] · same page/);
    assert.equal(clicks.payState.log, "button clicked;");
    assert.ok(
      clicks.payLogs.some(([host, text]) => host === "localhost" && text === "button clicked"),
      `the frame told its own server, from its own origin: ${JSON.stringify(clicks.payLogs)}`,
    );
    assert.equal(
      clicks.borderedBefore.log,
      "",
      "the other frame was not clicked by the first click",
    );
    assert.equal(clicks.borderedState.log, "button clicked;");
    assert.equal(clicks.payAfter.log, "button clicked;", "the first frame was clicked once");
    assert.equal(clicks.parent.log, "", "no click reached the page around the frames");
    assert.equal(clicks.ownState.log, "parent button;");
    assert.ok(clicks.clickCommands.length >= 9);
    assert.ok(
      clicks.clickCommands.every(([, session]) => session === null),
      "input goes to the page's own session",
    );
    const bordered = clicks.frameBox.find(([id]) => id === "bordered");
    assert.equal(bordered[3], 15, "the frame has a 15 px border and padding");

    const wrongRoute = r.wrongRoute;
    assert.equal(wrongRoute.first.isError, undefined, wrongRoute.first.outcome);
    assert.equal(wrongRoute.redirected, true);
    assert.equal(wrongRoute.refusal.isError, true);
    assert.match(wrongRoute.refusal.outcome, /no press was sent/);
    assert.deepEqual(wrongRoute.input, ["mouseMoved"]);
    assert.ok(
      wrongRoute.events.cross.some(
        (event) => event.type === "pointermove" || event.type === "mousemove",
      ),
      JSON.stringify(wrongRoute.events),
    );
    assert.ok(
      Object.values(wrongRoute.events)
        .flat()
        .every((event) => !/(down|up)$/.test(event.type)),
    );
    assert.equal(wrongRoute.firstState.log, "button clicked;");
    assert.equal(wrongRoute.secondState.log, "");

    // A click on a link that navigates its own frame is a click: the frame's new document says it landed, the page's stays.
    const link = r.link;
    assert.equal(link.click.isError, undefined, link.click.outcome);
    assert.match(link.click.outcome, /^clicked \[\d+ link "Child link"/);
    assert.equal(link.search, "?next");
    assert.equal(link.other, "", "the other frame did not move");

    // A control inside a closed shadow root: the press reaches it, and the click is called a click.
    const closed = r.closed;
    assert.equal(closed.click.isError, undefined, closed.click.outcome);
    assert.match(closed.click.outcome, /^clicked \[\d+ button "Closed button"\] · same page/);
    assert.equal(closed.state.log, "closed clicked;");
    assert.ok(
      closed.logs.some(([host, text]) => host === "localhost" && text === "closed clicked"),
      JSON.stringify(closed.logs),
    );

    // Typing: text lands in the field named, in its frame of another site, never in the field of the page around it, which had the
    // focus, empty, first.
    const typing = r.typing;
    for (const step of [
      typing.frame,
      typing.parentAgain,
      typing.frameAgain,
      typing.submit,
      typing.fill,
      typing.bordered,
    ])
      assert.equal(step.isError, undefined, step.outcome);
    assert.equal(typing.parentFocused.active, "pi");
    assert.equal(typing.parentFocused.input, "");
    assert.equal(typing.afterFrame.frame.input, "frame text");
    assert.equal(
      typing.afterFrame.parent.input,
      "",
      "the page's field, which had the focus, is still empty",
    );
    assert.equal(typing.afterFrame.parent.log, "", "the page's field saw no input at all");
    assert.ok(
      typing.frameLogs.some(([host, text]) => host === "localhost" && text === "input=frame text"),
      JSON.stringify(typing.frameLogs),
    );
    assert.equal(typing.afterParentAgain.parent.input, "parent text");
    assert.equal(
      typing.afterParentAgain.frame.input,
      "frame text",
      "the frame's text stays when the page's field is typed into",
    );
    assert.equal(typing.afterFrameAgain.frame.input, "second", "the text replaces what was there");
    assert.equal(typing.afterFrameAgain.parent.input, "parent text");
    assert.match(
      typing.submit.outcome,
      /^typed "go" into \[\d+ textbox "Child input"\] and pressed Enter/,
    );
    assert.match(
      typing.afterSubmit.log,
      /input=go;enter;$/,
      "Enter went to the field of the frame",
    );
    assert.match(typing.fill.outcome, /^filled 2 fields/);
    assert.equal(typing.afterFill.frame.input, "filled in frame");
    assert.equal(typing.afterFill.parent.input, "filled in page");
    assert.equal(typing.afterBordered.bordered.input, "in the bordered one");
    assert.equal(
      typing.afterBordered.pay.input,
      "filled in frame",
      "the other frame was not typed into",
    );
    assert.equal(typing.afterBordered.parent.input, "filled in page");
    assert.equal(typing.password.isError, true);
    assert.match(typing.password.outcome, /is a password field, or may be one/);
    assert.equal(typing.passwordState.password, "");
    assert.equal(typing.passwordInsert, 0, "no text was sent for a password field in a frame");
    assert.equal(typing.passwordInput, 0, "nothing at all was sent for it");

    // Frames inside each other, below the fold of the page and of the frame around them.
    const nested = r.nested;
    assert.equal(nested.before.scrollY, 0);
    assert.match(nested.body, /\(iframe "Mid" localhost:\d+\)/);
    assert.match(nested.body, /\(iframe "Inner" localhost:\d+\)/);
    assert.match(nested.body, /\(iframe "Third" other\.localhost:\d+\)/);
    for (const step of [
      nested.mid,
      nested.inner,
      nested.typedInner,
      nested.third,
      nested.typedThird,
    ])
      assert.equal(step.isError, undefined, step.outcome);
    assert.equal(nested.midLog, "mid clicked;");
    assert.equal(nested.innerState.log, "button clicked;");
    assert.equal(nested.innerAfter.input, "deep text");
    assert.equal(nested.thirdState.log, "button clicked;");
    assert.equal(nested.thirdAfter.input, "far text");
    assert.ok(nested.after.scrollY > 0, "the page was scrolled to the frame");
    assert.ok(nested.midScroll > 0, "the frame was scrolled to the frame inside it");
    // Each told its own server, from its own origin (the third one from another.localhost).
    const told = (host, text) => nested.logs.some((l) => l[0] === host && l[1] === text);
    assert.ok(told("localhost", "mid clicked"), JSON.stringify(nested.logs));
    assert.ok(told("localhost", "button clicked"), JSON.stringify(nested.logs));
    assert.ok(told("other.localhost", "button clicked"), JSON.stringify(nested.logs));
    assert.ok(told("other.localhost", "input=far text"), JSON.stringify(nested.logs));

    // A frame below the fold of the page: scrolled to it, then clicked and typed into.
    const below = r.below;
    assert.equal(below.before.scrollY, 0);
    assert.equal(below.click.isError, undefined, below.click.outcome);
    assert.equal(below.state.log, "button clicked;");
    assert.ok(below.after.scrollY > 0, "the page was scrolled to the frame");
    assert.equal(below.typed.isError, undefined, below.typed.outcome);
    assert.equal(below.typedState.input, "below text");

    // A low element in a tall frame, low in the page.
    const tall = r.tall;
    assert.deepEqual(tall.before, { parent: { ...tall.before.parent, scrollY: 0 }, tall: 0 });
    assert.equal(tall.click.isError, undefined, tall.click.outcome);
    assert.equal(tall.log, "low button clicked;");
    assert.ok(tall.after.parent.scrollY > 0, "the page was scrolled to the frame");
    assert.ok(tall.after.tall > 0, "the frame was scrolled to its element");
    assert.equal(tall.typed.isError, undefined, tall.typed.outcome);
    assert.equal(tall.typedLog, "low button clicked;low input=low text;");

    // Covered: the page's banner is over the frame.
    const covered = r.covered;
    assert.equal(covered.click.isError, true);
    assert.match(
      covered.click.outcome,
      /^click \d+ failed: \[\d+ button "Child button"\] is covered by "div#cover/,
    );
    assert.equal(covered.input, 0);
    assert.equal(covered.state.log, "");

    // A scaled frame is refused; a plain one on the same page is clicked.
    const transformed = r.transformed;
    assert.equal(transformed.scaled.isError, true);
    assert.match(transformed.scaled.outcome, /is in a frame that is scaled, rotated or flipped/);
    assert.equal(transformed.refusedInput, 0);
    assert.equal(transformed.plain.isError, undefined, transformed.plain.outcome);
    assert.equal(transformed.plainState.log, "button clicked;");
    assert.equal(transformed.scaledState.log, "");

    // A page laid out in a pane of half its size: clicks and typing land where they were meant.
    const scaled = r.scaled;
    assert.deepEqual(scaled.layout, [640, 400, 1], "laid out at the pane's size, unscaled");
    for (const step of [
      scaled.click,
      scaled.typed,
      scaled.borderedClick,
      scaled.thirdClick,
      scaled.belowClick,
    ])
      assert.equal(step.isError, undefined, step.outcome);
    assert.equal(scaled.state.log, "button clicked;");
    assert.equal(scaled.typedState.input, "scaled text");
    assert.equal(scaled.borderedState.log, "button clicked;");
    assert.equal(scaled.parent.input, "");
    assert.equal(
      scaled.thirdState.log,
      "button clicked;",
      "a frame inside a frame, in a narrow pane",
    );
    assert.ok(scaled.thirdScroll > 0);
    assert.equal(
      scaled.belowState.log,
      "button clicked;",
      "a frame below the fold, in a narrow pane",
    );
    assert.ok(
      scaled.mouse.every(([, x, y]) => x <= 640 && y <= 400),
      `every mouse event is inside the pane: ${JSON.stringify(scaled.mouse)}`,
    );

    // Refs of a frame that navigated or was removed are gone; the page's own and the new document's are not.
    const gone = r.gone;
    for (const step of [gone.navigatedClick, gone.navigatedType, gone.removedClick]) {
      assert.equal(step.isError, true);
      assert.match(step.outcome, / is gone \(the page changed\)/);
    }
    assert.equal(gone.navigatedInput, 0);
    assert.equal(gone.ownClick.isError, undefined, gone.ownClick.outcome);
    assert.equal(gone.ownState.log, "parent button;");
    assert.equal(gone.newClick.isError, undefined, gone.newClick.outcome);
    assert.equal(gone.newState.log, "button clicked;", "the new document of the frame was clicked");

    // press with n: the box of the frame scrolls, by the page's own methods, and neither the page nor the other frame does.
    const press = r.press;
    assert.equal(press.down.isError, undefined, press.down.outcome);
    assert.match(press.down.outcome, /^scrolled the box around \[\d+ button "Row 1"\] down \d+ px/);
    assert.ok(press.state.box > 0, "the frame's box scrolled");
    assert.equal(press.page.scrollY, press.pageStart, "the page did not");
    assert.equal(press.borderedState.box, 0, "the other frame did not");
    assert.ok(press.endState.box >= press.state.box);
    assert.match(press.end.outcome, /at the end/);
    assert.equal(press.input, 0, "no input event was sent for a scroll");

    // Where a frame is from: the host (and port) of another origin, in punycode; `sandboxed` for an opaque one; nothing for the
    // page's own origin, a srcdoc and a blob frame.
    const body = r.markers.body;
    const port = new URL(r.markers.origin).port;
    const sibling = new URL(r.markers.sibling).port;
    const markers = body.split("\n").filter((line) => line.startsWith("(iframe"));
    assert.deepEqual(markers, [
      '(iframe "Same origin")',
      `(iframe "Sibling" 127.0.0.1:${sibling})`,
      `(iframe "Pay" localhost:${port})`,
      '(iframe "Srcdoc")',
      '(iframe "Data" sandboxed)',
      '(iframe "Sandboxed" sandboxed)',
      '(iframe "Blob")',
      `(iframe "Wide" xn--bcher-kva.localhost:${port})`,
    ]);

    // Frames start paused and are set up before their first script: each frame's session is sent its setup and its resume in one turn
    // (not one after another's answer, which come about 50 ms apart), nothing hangs, and every auto-attach asks for the pause.
    const setup = [
      "Network.enable",
      "Page.enable",
      "Page.addScriptToEvaluateOnNewDocument",
      "Page.setInterceptFileChooserDialog",
      "Target.setAutoAttach",
      "Runtime.runIfWaitingForDebugger",
    ];
    const frameSessions = {
      "iframe.html": 1,
      "oopif.html": 2,
      "oopif-two.html": 2,
      "oopif-nested.html": 2,
    };
    for (const [page, count] of Object.entries(frameSessions)) {
      const a = r.attach[page];
      assert.match(a.status, /^loaded · /, `${page}: ${a.status}`);
      assert.ok(a.openMs < 3_500, `${page} took ${a.openMs} ms`);
      assert.equal(a.sessions.length, count, `${page}: a session for each frame of another site`);
      assert.equal(a.resumes, count, `${page}: every frame was resumed, once`);
      assert.equal(a.autoAttach.length, 1 + count, `${page}: the page's and each frame's`);
      assert.ok(
        a.autoAttach.every(([, wait]) => wait === true),
        `${page}: every auto-attach asks for the pause: ${JSON.stringify(a.autoAttach)}`,
      );
      for (const session of a.sessions) {
        assert.deepEqual(
          session.methods.slice(0, setup.length),
          setup,
          `${page}: ${session.methods}`,
        );
        // What does not have to be there before the scripts comes after the resume (the page's own reads follow it).
        const after = session.methods.slice(setup.length);
        assert.deepEqual(
          after.filter((m) =>
            ["DOM.enable", "Accessibility.enable", "Emulation.setFocusEmulationEnabled"].includes(
              m,
            ),
          ),
          ["DOM.enable", "Accessibility.enable", "Emulation.setFocusEmulationEnabled"],
          `${page}: ${after}`,
        );
        assert.ok(session.spanMs < 20, `${page}: setup and resume were ${session.spanMs} ms apart`);
      }
    }

    // The replacement of window.print is in place at the first script of every kind of frame (read, never called). This is what makes
    // the print() scenario below safe to run.
    const kinds = r.kinds;
    assert.match(kinds.status, /^loaded · /);
    const REPLACED = "function print() {}";
    for (const name of [
      "(top)",
      "srcdoc",
      "data",
      "same",
      "cross",
      "sandboxed",
      "nested",
      "later",
      "hop",
      "deep",
    ])
      assert.equal(
        kinds.frames[name]?.first,
        REPLACED,
        `frame ${name}: ${kinds.frames[name]?.first}`,
      );
    assert.deepEqual(kinds.frames["(top)"].kinds, { made: REPLACED, blank: REPLACED });
    // A frame made by script inside a frame of another site, read from the frame at once.
    for (const name of ["same", "cross", "nested", "later", "hop", "deep"])
      assert.equal(kinds.frames[name].madeIn, REPLACED, `a frame made in ${name}`);

    // window.print() in a frame of another site, and in one inside it, at their first script: nothing freezes, no print process.
    const print = r.print;
    // The page that calls print() is opened only when the replacement was read in every kind of frame just before.
    assert.equal(print.skipped, undefined, `print() was not called: ${print.skipped}`);
    t.diagnostic(
      `print: open ${print.openMs} ms, top click ${print.topClick.ms} ms, frame click ${print.frameClick.ms} ms`,
    );
    assert.match(print.status, /^loaded · /);
    assert.deepEqual(print.printed, { frame: true, deep: true }, "both frames called print()");
    for (const step of [print.topClick, print.frameClick, print.read]) {
      assert.equal(step.isError, undefined, step.outcome);
      assert.ok(step.ms < 2_000, `${step.ms} ms`);
    }
    assert.equal(print.frameLog, "printed again;", "the frame's own button called print() again");
    assert.equal(print.answers, 2, "the page still answers");
    assert.equal(print.printProcesses, 0, "no print process started");
  },
);
