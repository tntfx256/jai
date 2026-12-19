import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Point at an Element under the real Electron: the engine's inspector reports hover and click in a Browser view, and what reaches the
// chat is the element's role, name, path and visible text, never what the person typed or a password.
test(
  "against real Electron: pointing at a page gives the element as a reference, never a field's value or a password",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "jai-browser-point-")));
    t.after(() => rm(temp, { recursive: true, force: true }));
    await mkdir(join(temp, "site"));
    const file = join(temp, "site", "board.html");
    await writeFile(
      file,
      '<!doctype html><title>Board</title><body style="margin:0"><h1 style="position:absolute;left:20px;top:20px;margin:0;font-size:24px">Pricing board</h1>',
    );
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "browser-point-main.cjs"),
      bundles: { "browser.cjs": "src/browser.ts", "local.cjs": "src/browser-local.ts" },
      env: { JAI_POINT_FILE: file, JAI_POINT_HOME: join(temp, "home") },
      timeoutMs: 100_000,
    });
    assert.equal(result.error, undefined, result.error);

    assert.equal(result.hover, "Text “$19 / month”");
    assert.equal(result.price.role, "Text");
    assert.equal(result.price.label, "$19 / month");
    assert.equal(result.price.text, "$19 / month");
    assert.match(result.price.path, /section\.plans › p#price/);
    assert.match(result.price.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(result.onAfterPick, true, "pointing goes on after a pick");
    assert.equal(result.attachedAfter, false, "the debugger is let go when pointing ends");

    assert.equal(result.password, "Password fields can’t be added.");
    assert.equal(result.stillOn, true);
    assert.match(result.parent, /^Text “/, "↑ moves to the parent: the section");

    assert.equal(result.field.role, "Field");
    assert.equal(result.field.field, true);
    assert.equal(result.field.label, "Email");
    assert.equal(result.field.text, "");

    assert.equal(result.box.role, "Text");
    assert.match(result.box.text, /^Plan details/);
    assert.deepEqual(result.leaked, [], "no typed value or password in anything sent to the pane");
    // Their words are the page's own: what is typed, chosen or written in them is not.
    assert.deepEqual(result.named.cell, { role: "Text", label: "Qty", text: "Qty" });
    assert.deepEqual(result.named.link, { role: "Link", label: "Go", text: "Go" });
    assert.equal(result.named.editorHeading.role, "Field");
    assert.equal(result.named.editorHeading.text, "");
    assert.equal(result.named.labelledButton.label, "Ask");
    assert.equal(result.named.shadowHost.label, "Shadow");
    assert.equal(result.named.fieldLabelledByEditor.label, "Note");
    assert.equal(result.named.passwordCell.label, "PIN");

    assert.equal(result.endedByNavigation, true);
    assert.equal(result.local.url, `file://${file}`);
    assert.equal(result.local.role, "Heading");
  },
);
