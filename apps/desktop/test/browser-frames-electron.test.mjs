import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Acting inside frames of the page's own process against real Electron (stage C3, PR 3a): click, type, fill and press with an element
// number on elements of a same-origin frame, a srcdoc frame, a frame from another origin of the same site (the sibling port), and a
// frame inside a frame, through the real browser manager, the real CDP session and the real accessibility tree, on the pages
// test/fixtures/browser-site/frames*.html. What a page holds is read by the fixture itself, from each frame. Frames from another site
// (their own process) are browser-oopif-electron.test.mjs. Nothing here shows a window, takes the keyboard or can open a native panel (the pages hold no
// select list, file input, date or colour input; test/fixtures/electron-background.cjs).
test(
  "the agent driver acts inside frames: clicks, typing, fill, nested frames, tall frames, a covered and a transformed frame, a narrow pane, gone refs, and press with n",
  { skip: skipReason, timeout: 240_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-frames-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 230_000,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");
    assert.equal(r.nativeDialogs, 0, "no native dialog was asked for");
    t.diagnostic(
      `ready ${r.readyMs} ms, scenarios ${r.scenariosMs} ms, ${r.commandsTotal} commands; ` +
        `scaled mouse ${JSON.stringify(r.scaled?.mouse)}; tall scroll ${JSON.stringify(r.tall?.before)} -> ${JSON.stringify(r.tall?.after)}; ` +
        `press box ${r.press?.state?.box}/${r.press?.endState?.box}`,
    );

    // Clicks: each lands in the frame that holds the element (once), and nothing reaches the page around it.
    const clicks = r.clicks;
    // The frame of the other port is another origin of the same site: its marker says which. The others say nothing.
    assert.match(
      clicks.body,
      /\(iframe "Same origin"\)[\s\S]*\(iframe "Srcdoc"\)[\s\S]*\(iframe "Sibling" 127\.0\.0\.1:\d+\)/,
    );
    for (const click of [clicks.same, clicks.sibling, clicks.srcdoc, clicks.own])
      assert.equal(click.isError, undefined, click.outcome);
    assert.match(clicks.same.outcome, /^clicked \[\d+ button "Child button"\] · same page/);
    assert.equal(clicks.sameState.log, "button clicked;");
    assert.equal(
      clicks.siblingBefore.log,
      "",
      "the sibling frame was not clicked by the click in the other frame",
    );
    assert.equal(clicks.siblingState.log, "button clicked;");
    assert.notEqual(
      clicks.siblingState.host,
      clicks.sameState.host,
      "the sibling frame is another origin (the other port)",
    );
    assert.equal(clicks.srcdocLog, "srcdoc clicked;");
    assert.equal(clicks.card.isError, undefined, clicks.card.outcome);
    assert.equal(
      clicks.cardState.log,
      "button clicked;card clicked;",
      "a click inside a shadow tree is a click on its element",
    );
    assert.equal(
      clicks.sameAfter.log,
      "button clicked;card clicked;",
      "the first frame was clicked once",
    );
    assert.equal(clicks.parent.log, "", "no click reached the page around the frames");
    assert.equal(clicks.ownState.log, "parent button;");
    assert.ok(clicks.clickCommands.length >= 12);
    assert.ok(
      clicks.clickCommands.every(([, session]) => session === null),
      "input goes to the page's own session",
    );

    // Typing: text lands in the field named, in its frame, never in the field of the page around it.
    const typing = r.typing;
    for (const step of [
      typing.parentFirst,
      typing.same,
      typing.parentAgain,
      typing.sibling,
      typing.srcdoc,
      typing.fill,
    ])
      assert.equal(step.isError, undefined, step.outcome);
    assert.equal(typing.afterParentFirst.input, "parent text");
    assert.equal(typing.afterParentFirst.active, "pi");
    assert.equal(typing.afterSame.same.input, "frame text");
    assert.equal(typing.afterSame.same.log, "input=frame text;");
    assert.equal(
      typing.afterSame.parent.input,
      "parent text",
      "the page's field, which had the focus, is unchanged",
    );
    assert.equal(
      typing.afterSame.parent.log,
      "parent=parent text;",
      "only the first typing reached the page's field",
    );
    assert.equal(typing.afterParentAgain.parent.input, "parent again");
    assert.equal(
      typing.afterParentAgain.same.input,
      "frame text",
      "the frame's text stays when the page's field is typed into",
    );
    assert.equal(typing.afterSibling.sibling.input, "from the sibling");
    assert.equal(typing.afterSibling.same.input, "frame text");
    assert.equal(typing.afterSibling.parent.input, "parent again");
    assert.equal(typing.srcdocLog, "srcdoc input=from srcdoc");
    assert.equal(typing.afterSrcdoc.parent.input, "parent again");
    assert.equal(typing.password.isError, true);
    assert.match(typing.password.outcome, /is a password field, or may be one/);
    assert.equal(typing.passwordState.password, "");
    assert.equal(typing.passwordInput, 0, "nothing was sent for a password field in a frame");
    assert.equal(typing.submit.isError, undefined, typing.submit.outcome);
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
    assert.equal(typing.afterFill.same.input, "filled in frame");
    assert.equal(typing.afterFill.parent.input, "filled in page");

    // A page that takes the focus back from the frame's field: the text is not sent, and the page's own field stays empty.
    const steal = r.steal;
    assert.equal(steal.before.active, "pi");
    assert.equal(steal.type.isError, true);
    assert.match(
      steal.type.outcome,
      /^type \d+ failed: the page moved the focus away from \[\d+ textbox "Child input"\]/,
    );
    assert.equal(steal.insertText, 0, "no text was sent");
    assert.equal(
      steal.parent.input,
      "",
      "the page's field did not get the text meant for the frame",
    );
    assert.equal(steal.frame.input, "");
    // ...and one that takes it as the text arrives: the text is in the frame's field, and the call says the focus moved.
    assert.equal(steal.afterType.isError, true);
    assert.match(
      steal.afterType.outcome,
      /the page moved the focus away from \[\d+ textbox "Child input"\] while the text was entered/,
    );
    assert.equal(steal.afterFrame.input, "meant for the frame");
    assert.equal(steal.afterParent.input, "");
    assert.equal(steal.afterParent.active, "pi");

    // A frame inside a frame.
    const nested = r.nested;
    assert.equal(nested.inner.isError, undefined, nested.inner.outcome);
    assert.equal(nested.innerState.log, "button clicked;");
    assert.equal(nested.mid.isError, undefined, nested.mid.outcome);
    assert.equal(nested.midLog, "mid clicked;");
    assert.equal(nested.typed.isError, undefined, nested.typed.outcome);
    assert.equal(nested.innerAfter.input, "deep text");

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

    // Transformed frames are refused; a plain one on the same page is clicked.
    const transformed = r.transformed;
    for (const refused of [transformed.scaled, transformed.turned]) {
      assert.equal(refused.isError, true);
      assert.match(refused.outcome, /is in a frame that is scaled, rotated or flipped/);
    }
    assert.equal(transformed.refusedInput, 0);
    assert.equal(transformed.plain.isError, undefined, transformed.plain.outcome);
    assert.equal(transformed.plainState.log, "button clicked;");
    assert.equal(transformed.scaledState.log, "");

    // A page laid out in a pane of half its size: clicks and typing land where they were meant.
    const scaled = r.scaled;
    assert.deepEqual(scaled.layout, [640, 400, 1], "laid out at the pane's size, unscaled");
    assert.equal(scaled.click.isError, undefined, scaled.click.outcome);
    assert.equal(scaled.sibling.log, "button clicked;");
    assert.equal(scaled.sameState.log, "button clicked;");
    assert.equal(scaled.typed.isError, undefined, scaled.typed.outcome);
    assert.equal(scaled.siblingTyped.input, "scaled text");
    assert.equal(scaled.parent.input, "");
    assert.equal(scaled.tallClick.isError, undefined, scaled.tallClick.outcome);
    assert.equal(scaled.tallLog, "low button clicked;", "a scrolled page, in a narrow pane");
    assert.ok(scaled.tallScroll > 0);
    assert.ok(
      scaled.mouse.every(([, x, y]) => x <= 640 && y <= 400),
      `every mouse event is inside the pane: ${JSON.stringify(scaled.mouse)}`,
    );

    // Refs of a frame that navigated or was removed are gone; the others are not.
    const gone = r.gone;
    for (const step of [gone.navigatedClick, gone.navigatedType, gone.removedClick]) {
      assert.equal(step.isError, true);
      assert.match(step.outcome, / is gone \(the page changed\)/);
    }
    assert.equal(gone.navigatedInput, 0);
    assert.equal(gone.siblingClick.isError, undefined, gone.siblingClick.outcome);
    assert.equal(gone.siblingState.log, "button clicked;");

    // press with n: the box of the frame scrolls, by the page's own methods, and the page does not.
    const press = r.press;
    assert.equal(press.down.isError, undefined, press.down.outcome);
    assert.match(press.down.outcome, /^scrolled the box around \[\d+ button "Row 1"\] down \d+ px/);
    assert.ok(press.state.box > 0, "the frame's box scrolled");
    assert.equal(press.page.scrollY, press.pageStart, "the page did not");
    assert.ok(press.endState.box >= press.state.box);
    assert.match(press.end.outcome, /at the end/);
    assert.equal(press.input, 0, "no input event was sent for a scroll");
  },
);
