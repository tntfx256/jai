import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// An agent's upload against real Electron and a real page (fixtures/browser-site/upload.html, fixtures/browser-upload-main.cjs): what the
// page itself hears, which fields are reached, and which are not. Nothing here shows a window, opens a panel or takes the keyboard.
test(
  "an agent's upload reaches a file field, one behind a button, one made by script, a label's and a frame's, and nothing else",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-upload-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 120_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(JSON.stringify(r));
    const heard = (id, ...files) =>
      ["input", "change"].map((type) => `${id}:${type}:true:${files.join("|")}`);
    const [hello, photo] = ["hello.txt=9", "photo.png=9"];
    // The page hears what it would hear from a panel of its own: trusted events, the files with their contents.
    for (const [name, log] of [
      ["single", heard("single", hello)],
      ["again", heard("single", photo)],
      ["several", heard("several", hello, photo)],
      ["hidden", heard("hidden", hello)],
      ["late", heard("hidden", photo)],
      ["made", heard("made", hello, photo)],
      ["label", heard("hidden", hello)],
      ["under", heard("over", hello)],
    ]) {
      assert.equal(r[name].isError, false, r[name].outcome);
      assert.match(r[name].outcome, /^put "/, name);
      assert.deepEqual(r[name].log, log, name);
    }
    assert.match(r.clears.outcome, /the field is empty again/);
    assert.deepEqual(r.sameFrame.files, ["hello.txt"]);
    assert.deepEqual(r.cross.frame, ["cf:input:hello.txt", "cf:change:hello.txt"]);
    assert.deepEqual(r.crossButton.frame, ["cf:input:photo.png", "cf:change:photo.png"]);
    // A menu: the click shows it, and its item is the one to upload with.
    assert.match(r.menu.outcome, /the page asked for no file; if it opened a menu/);
    assert.deepEqual(r.menu.log, ["menu"]);
    assert.equal(r.item.isError, false, r.item.outcome);
    for (const [name, text] of [
      ["tooMany", /takes one file; nothing was uploaded/],
      ["hiddenTooMany", /takes one file; nothing was uploaded/],
      ["folder", /takes a folder/],
      ["off", /is disabled/],
      ["two", /there are 2 file fields/],
      ["picker", /nothing was uploaded.*file upload is not available$/],
      ["through", /another frame of the page asked for files; it was given none/],
    ]) {
      assert.equal(r[name].isError, true, name);
      assert.match(r[name].outcome, text, name);
      assert.ok(!r[name].log.some((line) => line.includes(":change:")), name);
    }
    // A click is still a click, and says how to upload.
    assert.match(r.click, /to give it files, use upload on what opened it/);
    assert.match(r.clickField, /use upload with the number of the file field/);
    // A click that leaves the page gives the page after it nothing.
    assert.match(r.leave, /^upload \d+ failed.*navigated$/);
    assert.match(r.chooseLeave, /^upload \d+ (failed|stopped)/);
    assert.equal(r.leaveSet, 0);
    // What lies over the element as the click arrives, and what the person presses meanwhile, are given nothing.
    assert.match(r.victim.outcome, /no press was sent/);
    assert.equal(r.victim.presses, 0);
    assert.match(r.pressed.outcome, /the user used the page before it asked for files/);
    for (const step of [r.victim, r.pressed])
      assert.ok(!step.log.some((line) => line.startsWith("evil:")), step.log.join());
    assert.equal(r.off2, true, "interception is never switched off");
    assert.equal(r.sheets, 0, "no sheet of the person's");
    assert.equal(r.nativeDialogs, 0);
  },
);
