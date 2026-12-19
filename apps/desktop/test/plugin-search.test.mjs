// Settings > Plugins' search, the pure part (docs/design/settings-plugins.md, revision 8): which rows a typed text finds and where
// it lands in the text.
import test from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import { load } from "./fixtures/renderer-load.mjs";

const { searchRows, shortHit, hintHit } = await load("pluginSearch");
await stopEsbuild();

const rows = new Map([
  [
    "logger",
    {
      line: ["Logger", "312 MB saved", "File"],
      labels: ["Keep logs for", "Largest file", "Total size", "Show Logs in Finder", "Saved logs"],
      hints: ["Saves each chat’s requests and replies, a file per day."],
    },
  ],
  [
    "web",
    {
      line: ["Web", "Tavily key set", "Tavily"],
      labels: ["Tavily key"],
      hints: ["Searches and reads pages"],
    },
  ],
  [
    "instructions",
    {
      line: ["Instructions", "Global · 1 file", "JAI"],
      labels: ["Scope", "~/.agents/AGENTS.md"],
      hints: ["Your ~/.agents/AGENTS.md first, then each folder’s AGENTS.md."],
    },
  ],
]);
const ids = (query) => [...searchRows(query, rows).keys()];

test("typed letters in order find a name, a key and a label", () => {
  assert.deepEqual(ids("lgr"), ["logger"]);
  assert.deepEqual(ids("tvly"), ["web"]);
  assert.deepEqual(ids("kep logs"), ["logger"]);
});

test("one typo per word of four letters or more is forgiven", () => {
  assert.deepEqual(ids("scpoe"), ["instructions"]);
  assert.deepEqual(ids("tavliy"), ["web"]);
});

test("a match inside the folded part opens the row; one on the line only does not", () => {
  assert.equal(searchRows("tvly", rows).get("web").opens, true);
  assert.equal(searchRows("312", rows).get("logger").opens, false);
  // "lgr" also spells Keep logs for, which is inside the row: it opens.
  assert.equal(searchRows("lgr", rows).get("logger").opens, true);
  assert.equal(searchRows("lgrr", rows).has("logger"), false);
});

test("nothing matches nothing, and an empty query finds nothing to filter", () => {
  assert.deepEqual(ids("zebra"), []);
  assert.deepEqual(ids("  "), []);
});

test("loose matches are dropped: letters spread wider than twice the typed letters plus three", () => {
  assert.equal(shortHit("lgr", "Largest file with a long tail of letters"), null);
  assert.deepEqual(shortHit("lgr", "Logger"), [0, 2, 5]);
});

test("a hint matches at word starts only, never by scattered letters", () => {
  assert.deepEqual(
    hintHit("reads pag", "Searches and reads pages"),
    [13, 14, 15, 16, 17, 19, 20, 21],
  );
  assert.equal(hintHit("srp", "Searches and reads pages"), null);
});

test("a hint is looked in from two typed letters on", () => {
  assert.deepEqual(ids("re"), ["logger", "web"]);
  assert.deepEqual(ids("r").includes("web"), false);
});

test("a typo isn't forgiven into a word of three letters: hand and, then the, form for", () => {
  assert.equal(hintHit("hand", "Nothing is recalled and saved"), null);
  assert.equal(hintHit("then", "Compacts at the end"), null);
  assert.equal(hintHit("form", "Saves a file for the chat"), null);
  assert.notEqual(hintHit("scpoe", "Which scope applies"), null);
});
