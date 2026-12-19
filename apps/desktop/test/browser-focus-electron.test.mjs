import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The focus experiment of "edit and navigate any tab", against real Electron in the background (see fixtures/browser-focus-main.cjs for what
// it can and cannot show). The address field of the pane relies on two facts about the page it is in, and this pins them:
//   1. when the whole page loses the keyboard the field that had it gets `blur` while `document.hasFocus()` is false, and stays the
//      page's active element with what was typed in it (so a blur with the page unfocused is not the person leaving the field);
//   2. when the page gets the keyboard back the same field gets `focus` again and Chromium does not select its text (so selecting on every
//      focus is the app's own doing, and replaces what was typed with the next key).
test(
  "when the page loses the keyboard and gets it back, the field being typed in blurs while the page is unfocused, stays active, and is not selected again",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const { result, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-focus-main.cjs"),
      timeoutMs: 100_000,
    });
    assert.equal(result.error, undefined, `${result.error}\n${err}`);
    assert.deepEqual(
      [result.typing.hasFocus, result.typing.active],
      [true, "a"],
      "the field had the keyboard",
    );
    assert.deepEqual(
      result.lost.log.slice(-1),
      ["blur:false"],
      "the field blurred, and the page was already not focused when it did",
    );
    assert.deepEqual(
      [result.lost.hasFocus, result.lost.active, result.lost.value],
      [false, "a", "https://acme.com/calendar"],
      "it is still the active element, with its text",
    );
    assert.deepEqual(result.regained.log.slice(-1), ["focus:true"], "and it is focused again");
    assert.deepEqual(
      [result.regained.active, result.regained.value, result.regained.selection],
      ["a", "https://acme.com/calendar", result.typing.selection],
      "with its text, and no selection of Chromium's making",
    );
    // The limit of this run, stated by the run itself: a navigating view moved nothing here (the app is never the active one).
    assert.deepEqual(
      [result.afterNavigation.appFocused, result.afterNavigation.viewFocused],
      [false, false],
    );
    assert.equal(result.afterNavigation.hasFocus, true);
  },
);
