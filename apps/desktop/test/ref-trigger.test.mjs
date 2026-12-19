import test from "node:test";
import assert from "node:assert/strict";
import { fuzzy } from "@jai/engine/fuzzy";
import { afterPick, refTrigger } from "../renderer/src/mac/refTrigger.ts";

test("@ opens at the start of a word and not inside one", () => {
  assert.deepEqual(refTrigger("@pa", 3), { char: "@", start: 0, query: "pa" });
  assert.deepEqual(refTrigger("like @", 6), { char: "@", start: 5, query: "" });
  assert.deepEqual(refTrigger("a\n@x tail", 4), { char: "@", start: 2, query: "x" });
  assert.equal(refTrigger("a@b.com", 7), null);
  assert.equal(refTrigger("@done ", 6), null);
});

test("/ opens only at the start of the message", () => {
  assert.deepEqual(refTrigger("/rel", 4), { char: "/", start: 0, query: "rel" });
  assert.equal(refTrigger("see /rel", 8), null);
  assert.equal(refTrigger("/usr/bin", 8), null);
});

test("fuzzy takes the letters in order and prefers a run and word starts", () => {
  assert.equal(fuzzy("zzq", "InspectorPanes.tsx"), null);
  assert.deepEqual(fuzzy("pane", "InspectorPanes.tsx").positions, [9, 10, 11, 12]);
  assert.ok(fuzzy("fp", "FilesPane.tsx").score > fuzzy("fp", "file-explorer-plan.md").score - 50);
  assert.ok(fuzzy("pan", "pane-notes").score > fuzzy("pan", "Compare pricing pages").score);
});

test("an @ pick leaves the name where it was typed; a / pick leaves nothing", () => {
  const at = { char: "@", start: 6, query: "spe" };
  assert.deepEqual(afterPick("check @spe", at, "Special Topics"), {
    text: "check Special Topics ",
    caret: 21,
  });
  assert.deepEqual(afterPick("check @spe and go", at, "Special Topics"), {
    text: "check Special Topics and go",
    caret: 21,
  });
  assert.equal(refTrigger("check Special Topics ", 21), null);
  // A line break is not the space after the name: the caret stays on its line.
  assert.deepEqual(afterPick("check @spe\nmore", at, "Special Topics"), {
    text: "check Special Topics \nmore",
    caret: 21,
  });
  assert.deepEqual(afterPick("/rev", { char: "/", start: 0, query: "rev" }), {
    text: "",
    caret: 0,
  });
});
