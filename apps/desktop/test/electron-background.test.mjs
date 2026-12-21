import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Electron fixtures run on a person's Mac while they work. None may take the keyboard, show a window in front, or put an icon in the Dock:
// they are background processes (electron-background.cjs) with windows that are never shown and cannot take focus.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "test", "fixtures");
const mains = [
  ...readdirSync(fixtures)
    .filter((n) => n.endsWith("main.cjs"))
    .map((n) => join(fixtures, n)),
  ...readdirSync(join(root, "scripts"))
    .filter((n) => n.endsWith("main.cjs"))
    .map((n) => join(root, "scripts", n)),
];

/**
 * The windows a fixture makes without saying `show: false` (a window is shown unless it says so): the `new BrowserWindow` or
 * `new BaseWindow` that is not followed by an options object literal with exactly one `show:` at its top level, and that one `false`.
 * Accepted: a namespace (`new electron.BaseWindow`), any spacing or line breaks before the parenthesis and the brace, `show: false`
 * before or after other keys, and one level of nested object (webPreferences) before or after it; a `show` inside that nested object
 * does not count. Flagged: no options, options that are not a literal (a variable), `show: true`, `autoshow`, a second `show`, and
 * `show: false` in a comment (block, or `//` to the end of the line). Wrongly flagged, in the safe direction: nesting deeper than one
 * level, and a `//` inside a string earlier on the line of the `show: false` (the comment stripping cuts the line there). Not seen: a
 * window class under another name (`const W = BrowserWindow`), and a `show` set by a spread or a computed key.
 */
const windowsThatShow = (source) =>
  source
    .replace(/\/\*[^]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .match(
      /new\s+(?:\w+\.)?(?:BrowserWindow|BaseWindow)\b(?!\s*\(\s*\{(?:(?!\bshow:)[^{}]|\{[^{}]*\})*\bshow:\s*false\b(?:(?!\bshow:)[^{}]|\{[^{}]*\})*\})/g,
    ) ?? [];

test("there are Electron fixtures to check", () => {
  assert.ok(mains.length >= 4, mains.join());
});

for (const file of mains) {
  const name = file.slice(root.length + 1);
  // Focusing an element inside a page (getElementById(..).focus() in a script string) is not focusing a window.
  const source = readFileSync(file, "utf8")
    .replace(/\/\/.*$/gm, "")
    .replace(/getElementById\([^)]*\)\.focus\(\)/g, "");
  test(`${name} runs in the background and never takes focus`, () => {
    // The helper's background() is the only way in: it also installs the guard that ends a run in which a window is shown, so
    // setting the activation policy by hand is not enough.
    assert.match(
      source,
      /(?:^|[^\w.])background\(\)|\bbackground\.background\(\)/m,
      "must call background() before the app is ready",
    );
    assert.doesNotMatch(
      source,
      /\.(focus|show|moveTop|setAlwaysOnTop)\(/,
      "no focus(), show(), moveTop() or setAlwaysOnTop()",
    );
    assert.doesNotMatch(source, /app\.focus\(|(?:^|[^\w.])activate\(|app\.activate\(/m);
    // Windows come from the helper (or are never shown).
    assert.deepEqual(
      windowsThatShow(source),
      [],
      "a BrowserWindow or BaseWindow must say show: false",
    );
  });
}

test("the rule that a fixture's windows say show: false covers BaseWindow and the other ways of writing the call", () => {
  for (const hidden of [
    "new BrowserWindow({ show: false, width: 9 })",
    "new BaseWindow({ width: 9, show: false })",
    "new electron.BaseWindow ({ webPreferences: { show: true }, show: false })",
    "new BaseWindow(\n  {\n    show: false,\n    webPreferences: { sandbox: true },\n  },\n)",
    "// new BaseWindow({ show: true })\nnew BrowserWindow({ show: false })",
    "/* new BaseWindow() */ new BrowserWindow({ show: false })",
  ])
    assert.deepEqual(windowsThatShow(hidden), [], hidden);
  for (const shown of [
    "new BaseWindow({ width: 9 })",
    "new BaseWindow({ show: true })",
    "new BaseWindow({ autoshow: false })",
    "new BaseWindow({ show: false, show: true })",
    "new BaseWindow({ show: true, show: false })",
    "new BaseWindow({ webPreferences: { show: false } })",
    "new BaseWindow({ /* show: false */ width: 9 })",
    "new BaseWindow({ width: 9 }) // show: false",
    'new BaseWindow({ title: "http://x", show: false })',
    "new BaseWindow({ a: { b: { c: 1 } }, show: false })",
    "new BaseWindow()",
    "new BaseWindow;",
    "new BaseWindow(options)",
    "new electron.BrowserWindow ({ width: 9 })",
  ])
    assert.equal(windowsThatShow(shown).length, 1, shown);
});

// A page of the test site that alerts while it loads (and onload-alert.html is one) must not be loaded in a view that can show a dialog.
test("a script that makes its own views for every page of the site gives them no native dialogs", () => {
  const source = readFileSync(join(root, "scripts", "capture-ax-main.cjs"), "utf8");
  assert.match(source, /new WebContentsView\(\{\s*webPreferences: \{[^}]*disableDialogs: true/);
});

test("the helper makes windows that cannot be shown or focused", () => {
  const helper = readFileSync(join(fixtures, "electron-background.cjs"), "utf8");
  assert.match(helper, /setActivationPolicy\("prohibited"\)/);
  assert.match(helper, /show: false, focusable: false/);
  assert.match(helper, /setIgnoreMouseEvents\(true\)/);
  for (const call of ["focus", "show", "moveTop"])
    assert.match(helper, new RegExp(`window\\.${call} = refuse`));
});

// Something can show a window without any call in a fixture: a page's alert() makes Electron put up a native dialog and show the window
// that holds the page. So the helper watches every window of the process, and the runner turns what it saw into a failed test.
test("the helper ends a run that shows a window or takes the focus, and the runner fails the test", () => {
  const helper = readFileSync(join(fixtures, "electron-background.cjs"), "utf8");
  assert.match(helper, /app\.on\("browser-window-created"/);
  assert.match(helper, /window\.on\("show"/);
  assert.match(helper, /window\.on\("focus"/);
  const runner = readFileSync(join(fixtures, "run-electron.mjs"), "utf8");
  assert.match(runner, /BACKGROUND_VIOLATION/);
  // The helper's word and the runner's are the same.
  assert.match(helper, /const VIOLATION = "BACKGROUND_VIOLATION"/);
});

// A crash in a fixture's main process would show Electron's error box unless something listens for it first: the entry point of every
// app the tests and scripts start does (run-electron.mjs makes it, and so does the script that records the accessibility trees).
test("every app started for a fixture has an entry point that listens for crashes", () => {
  const runner = readFileSync(join(fixtures, "run-electron.mjs"), "utf8");
  assert.match(runner, /process\.on\("uncaughtException"/);
  assert.match(runner, /process\.on\("unhandledRejection"/);
  assert.match(runner, /writeFile\(join\(app, "main\.cjs"\), BOOTSTRAP\)/);
  const script = readFileSync(join(root, "scripts", "capture-ax.mjs"), "utf8");
  assert.match(script, /writeFile\(join\(app, "main\.cjs"\), BOOTSTRAP\)/);
  // The script starts its own app, so it names the report file and reads it as the runner does (the Electron tests cover the runner).
  assert.match(script, /JAI_FIXTURE_REPORT: report/);
  assert.match(script, /readFile\(report/);
});
