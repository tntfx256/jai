import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild, stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function load(file) {
  const compiled = await esbuild({
    entryPoints: [join(desktopRoot, "renderer", "src", "mac", file)],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
    jsx: "automatic",
    tsconfig: join(desktopRoot, "renderer", "tsconfig.json"),
  });
  const req = createRequire(join(desktopRoot, "package.json"));
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

const noop = () => {};
const { PaneActions } = await load("InspectorPanes.tsx");
const { SidebarToggle } = await load("SidebarToggle.tsx");
const { shortCommand } = await load("Jobs.tsx");
const { ReportsInbox } = await load("ReportsInbox.tsx");
const { JaiFace, workingOf } = await load("JaiFace.tsx");
const { readableInput } = await load("ToolActivity.tsx");
const {
  plainSummary,
  inspectorDocks,
  inspectorState,
  inspectorWidth,
  minChatWidth,
  paneIds,
  defaultPane,
  inspectorOpenKey,
  paneShortcut,
  newTabTarget,
} = await load("inspectorRules.ts");
const { statusOf, folderStatuses } = await load("fileGit.ts");
const { languageFor, formatSize, clipLongLines, maxLineChars } = await load("codeLanguage.ts");
const { resolveInRoot, dirOf, inlineImage, looksLikeImage } = await load("markdownPaths.ts");
await stopEsbuild();

test("the titlebar group has the toggle first, then one tab per pane, selected only while the sidebar is open", () => {
  const tabs = [{ id: "agents", label: "Agents", Icon: () => null }];
  const open = renderToStaticMarkup(
    React.createElement(PaneActions, {
      tabs,
      active: "agents",
      open: true,
      onSelect: noop,
      onToggle: noop,
    }),
  );
  const closed = renderToStaticMarkup(
    React.createElement(PaneActions, {
      tabs,
      active: "agents",
      open: false,
      onSelect: noop,
      onToggle: noop,
    }),
  );
  assert.match(open, /aria-label="Hide Inspector"[^>]*aria-pressed="true"/);
  assert.ok(open.indexOf("Hide Inspector") < open.indexOf('role="tablist"'));
  assert.match(open, /aria-keyshortcuts="Meta\+Shift\+B"/);
  assert.match(open, /role="tab"[^>]*aria-selected="true"/);
  assert.match(closed, /aria-label="Show Inspector"[^>]*aria-pressed="false"/);
  assert.match(closed, /role="tab"[^>]*aria-selected="false"/);
});

const items = [
  { id: "1", kind: "report", title: "Draft the notes", detail: "Two pages." },
  { id: "2", kind: "unverified", title: "Read the pages", detail: null },
];
const inbox = (waiting, extra = {}) => ({ items, remaining: 0, waiting, ...extra });
const render = (value, props = {}) =>
  renderToStaticMarkup(
    React.createElement(ReportsInbox, { inbox: value, onResume: noop, resuming: false, ...props }),
  );

test("the paused-replies strip shows only while replies wait, with Resume", () => {
  const none = { items: [], remaining: 0 };
  assert.equal(render({ ...none, waiting: "running" }), "");
  assert.equal(render({ ...none, waiting: null }), "");
  assert.match(
    render({ ...none, waiting: "loop" }),
    /Reports waiting · paused: going in circles.*Resume/,
  );
  assert.match(render({ ...none, waiting: "pending" }), /Reports waiting.*Resume/);
  assert.match(render({ ...none, waiting: null }, { resuming: true }), /Resuming reports…/);
});

test("a held job's end gets the same line, named for what waits", () => {
  const job = {
    id: "j",
    kind: "job",
    sourceId: "job-1",
    title: "Background job job-1",
    detail: null,
  };
  assert.match(
    render({ items: [job], remaining: 0, waiting: "loop" }),
    /Job results waiting · paused: going in circles.*Resume/,
  );
  assert.match(
    render({ items: [job, items[0]], remaining: 0, waiting: "pending" }),
    /Reports and job results waiting.*Resume/,
  );
});

test("no report is listed: the line is all there is, whatever the inbox holds", () => {
  assert.equal(render(inbox("running", { remaining: 4 })), "");
  assert.equal(render(inbox(null)), "");
  const html = render(inbox("pending"));
  assert.doesNotMatch(html, /Draft the notes|Read the pages|Needs your attention/);
  assert.equal(html.match(/<button/g).length, 1);
});

test("what a chat does now: a tool's name, how many run, writing, thinking; an open question once idle; nothing otherwise", () => {
  const entry = (name, status) => ({ id: name + status, messageId: "r", name, status });
  const tools = (...entries) => new Map([["r", entries]]);
  const reply = (status, content) => ({ id: "r", role: "assistant", status, content });
  const chat = (status, messages = [reply("streaming", "")], decision) => ({
    status,
    messages: [{ id: "u", role: "user" }, ...messages],
    decision,
  });
  assert.deepEqual(workingOf(chat("running", [reply("streaming", "")]), new Map()), {
    state: "think",
    words: "Thinking…",
  });
  assert.equal(workingOf(chat("running", [reply("streaming", "Hi")]), new Map()).state, "write");
  assert.equal(
    workingOf(chat("running", [reply("complete", "Hi")]), new Map()).state,
    "think",
    "between steps, after a reply's words",
  );
  assert.deepEqual(
    workingOf(chat("running"), tools(entry("bash", "running"), entry("web_fetch", "complete"))),
    {
      state: "tool",
      words: "Running Bash",
    },
  );
  assert.equal(
    workingOf(chat("running"), tools(entry("agent_start", "running"))).words,
    "Running Start agent",
  );
  assert.equal(
    workingOf(chat("running"), tools(entry("memory_search", "running"))).words,
    "Running memory_search",
  );
  assert.deepEqual(
    workingOf(chat("running"), tools(entry("bash", "running"), entry("browser", "running"))),
    {
      state: "tools",
      words: "Running 2 tools",
      n: 2,
    },
  );
  const earlier = {
    status: "running",
    messages: [
      { id: "u1", role: "user" },
      { id: "old", role: "assistant", status: "complete", content: "Done" },
      { id: "u2", role: "user" },
      reply("streaming", ""),
    ],
  };
  assert.equal(
    workingOf(earlier, new Map([["old", [{ ...entry("bash", "running"), messageId: "old" }]]]))
      .state,
    "think",
    "a call of an earlier turn left marked running is not this turn's",
  );
  assert.deepEqual(workingOf(chat("idle", [], { id: "d" }), new Map()), {
    state: "waits",
    words: "Waits for your answer",
  });
  assert.equal(
    workingOf(chat("idle"), tools(entry("bash", "running"))),
    null,
    "a stale call does not make an idle chat work",
  );
});

test("each state draws its own face, and only the tool states carry comets", () => {
  const draw = (state, n) => renderToStaticMarkup(React.createElement(JaiFace, { state, n }));
  assert.match(draw("think"), /class="jf-spin"[^]*class="jf-spin-back"/);
  assert.match(draw("write"), /<mask/);
  assert.equal((draw("tool").match(/class="jf-comet"/g) ?? []).length, 1);
  assert.equal((draw("tools", 3).match(/<g>/g) ?? []).length, 3, "a comet a tool");
  assert.equal((draw("tools", 9).match(/<g>/g) ?? []).length, 5, "five at most");
  assert.doesNotMatch(draw("waits"), /jf-comet|jf-spin|<mask/);
  assert.match(draw("waits"), /aria-hidden="true"/);
});

test("the right sidebar docks only while the chat keeps its minimum width", () => {
  const sidebar = 220;
  const fits = minChatWidth + inspectorWidth + sidebar + 8;
  assert.equal(inspectorDocks(fits, sidebar), true);
  assert.equal(inspectorDocks(fits - 1, sidebar), false);
  assert.equal(inspectorDocks(680, 220), false, "the smallest window uses the sheet");
  assert.equal(
    inspectorDocks(680, 0),
    true,
    "a collapsed sidebar leaves room even in the smallest window",
  );
});

test("the sheet is its own state: closing it never changes the saved choice", () => {
  assert.equal(inspectorState(true, true, false), true);
  assert.equal(inspectorState(true, false, true), false);
  assert.equal(
    inspectorState(false, true, false),
    false,
    "narrow: closed sheet, saved choice untouched",
  );
  assert.equal(inspectorState(false, false, true), true);
});

test("the chat list has its own toggle, named for its state and keyed to ⌘B", () => {
  const open = renderToStaticMarkup(
    React.createElement(SidebarToggle, { open: true, onToggle: noop }),
  );
  const closed = renderToStaticMarkup(
    React.createElement(SidebarToggle, { open: false, onToggle: noop }),
  );
  assert.match(open, /aria-label="Hide Sidebar"[^>]*aria-pressed="true"/);
  assert.match(closed, /aria-label="Show Sidebar"[^>]*aria-pressed="false"/);
  assert.match(open, /aria-keyshortcuts="Meta\+B"/);
  assert.match(open, /data-sidebar-toggle/);
});

test("plainSummary flattens a markdown report to one plain line", () => {
  assert.equal(
    plainSummary(
      "## Access & Limits\n- **Compliance boundary:** `~/Projects` was not read\n- see [notes](http://x.y)",
    ),
    "Access & Limits Compliance boundary: ~/Projects was not read see notes",
  );
  assert.equal(plainSummary(""), "");
});

test("only web and mail links are real links", async () => {
  const { safeHref } = await load("links.ts");
  assert.equal(safeHref("https://github.com/a/b/issues/1"), "https://github.com/a/b/issues/1");
  assert.equal(safeHref("mailto:a@b.co"), "mailto:a@b.co");
  for (const bad of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "jai://x",
    "/relative",
    "",
    null,
    undefined,
  ])
    assert.equal(safeHref(bad), null, String(bad));
});

test("chat markdown draws real anchors for web links and plain text for others", async () => {
  const { ChatMarkdown } = await load("ChatTranscript.tsx");
  const html = renderToStaticMarkup(
    React.createElement(ChatMarkdown, {
      content:
        "See [issue](https://github.com/a/b/issues/1) and [bad](javascript:alert(1)) and https://example.com/x",
    }),
  );
  assert.match(html, /<a href="https:\/\/github.com\/a\/b\/issues\/1"[^>]*>issue<\/a>/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /and bad and/);
  assert.match(html, /<a href="https:\/\/example.com\/x"/);
});

test("a tool call's input reads as the command for a shell call and as laid-out arguments otherwise", () => {
  assert.equal(readableInput('{"command":"ls -la"}'), "ls -la");
  assert.equal(
    readableInput('{"action":"start","command":"npm test"}'),
    JSON.stringify({ action: "start", command: "npm test" }, null, 2),
  );
  assert.equal(readableInput('{"query":"x"}'), "x");
  assert.equal(readableInput("not json"), "not json");
});

test("the inspector's panes: Agents first in every chat, Files and the Terminal always last, and no chat opens by itself", () => {
  for (const [browser, panes] of [
    [true, ["agents", "browser", "files", "terminal"]],
    [false, ["agents", "files", "terminal"]],
  ]) {
    assert.deepEqual(paneIds(browser), panes);
    assert.equal(defaultPane(browser), "agents");
  }
  assert.equal(inspectorOpenKey(true), "inspector");
  assert.equal(inspectorOpenKey(false), "askedFor");
});

test("a pane's shortcut hides the inspector only while that pane is on show", () => {
  assert.equal(paneShortcut(true, "files", "files"), "hide");
  assert.equal(paneShortcut(true, "agents", "files"), "show", "another pane: switch to it");
  assert.equal(paneShortcut(false, "files", "files"), "show", "closed: open on it");
});

test("⌘T opens a tab in the Terminal or the Browser, whichever is on show, and none on Files", () => {
  assert.equal(newTabTarget(true, "terminal"), "terminal");
  assert.equal(newTabTarget(true, "browser"), "browser");
  assert.equal(newTabTarget(true, "agents"), "browser");
  assert.equal(newTabTarget(true, "files"), null);
  assert.equal(newTabTarget(false, "terminal"), "browser", "a hidden pane is not on show");
  assert.equal(newTabTarget(false, "files"), "browser");
});

test("git colours: an own record, a collapsed directory above, and the worst change below a folder", () => {
  const map = {
    "src/a.ts": "modified",
    "src/new.ts": "untracked",
    "gone.ts": "deleted",
    "build/": "ignored",
    "lib/x/y.ts": "added",
    "lib/c.ts": "conflicted",
  };
  assert.equal(statusOf(map, "src/a.ts"), "modified");
  assert.equal(statusOf(map, "build"), "ignored");
  assert.equal(statusOf(map, "build/deep/file.js"), "ignored");
  assert.equal(statusOf(map, "src/b.ts"), undefined);
  const folders = folderStatuses(map);
  assert.equal(folders.src, "modified");
  assert.equal(folders.lib, "conflicted");
  assert.equal(folders["lib/x"], "added");
  assert.equal(folders.build, undefined);
  assert.equal(folders["."], undefined);
  // Deleted files do not colour their folders.
  assert.equal(folderStatuses({ "dir/gone.ts": "deleted" }).dir, undefined);
});

test("languages: a static list by extension, plain text otherwise; sizes and long lines", () => {
  assert.equal(languageFor("a.ts") !== null && languageFor("A.PY") !== null, true);
  assert.equal(languageFor("Makefile"), null);
  assert.equal(languageFor("notes.unknownext"), null);
  assert.equal(formatSize(842), "842 B");
  assert.equal(formatSize(3174), "3.1 KB");
  assert.equal(formatSize(5 * 1024 * 1024), "5.0 MB");
  const cut = clipLongLines("ok\n" + "x".repeat(maxLineChars + 50) + "\nend");
  assert.equal(cut.cut, 1);
  assert.ok(cut.text.startsWith("ok\n") && cut.text.endsWith("\nend"));
  assert.ok(cut.text.length < maxLineChars + 100);
  assert.equal(clipLongLines("short\nlines").cut, 0);
});

test("the Files pane renders nothing through innerHTML, and the page's policy is exactly what it was", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const dir = join(desktopRoot, "renderer", "src", "mac");
  const scanned = (await readdir(dir)).filter((n) =>
    /^(Files|Code|Pdf)[A-Za-z]*\.tsx$|^filesApi\.ts$|^codeLanguage\.ts$|^markdownPaths\.ts$/.test(
      n,
    ),
  );
  assert.ok(scanned.includes("PdfPreview.tsx") && scanned.includes("markdownPaths.ts"));
  for (const name of scanned) {
    const text = await readFile(join(dir, name), "utf8");
    assert.ok(
      !/innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|document\.write/.test(text),
      name,
    );
  }
  const tree = await readFile(
    join(desktopRoot, "..", "..", "packages", "ui", "src", "components", "ui", "file-tree.tsx"),
    "utf8",
  );
  assert.ok(!/innerHTML|dangerouslySetInnerHTML/.test(tree));
  const bundleText = await readFile(join(desktopRoot, "renderer", "bundle.mjs"), "utf8");
  const policy = /const csp =\s*"([^"]*)";/.exec(bundleText)?.[1];
  assert.equal(
    policy,
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  );
});

test("a Markdown file reaches only files inside the folder: relative, absolute and file: addresses, never the web, ~ or a way out", () => {
  const root = "/work/project";
  assert.equal(resolveInRoot("img/a.png", "docs", root), "docs/img/a.png");
  assert.equal(resolveInRoot("../src/b.ts#L3", "docs", root), "src/b.ts");
  assert.equal(resolveInRoot("./a%20b.png?x=1", "", root), "a b.png");
  assert.equal(resolveInRoot("/work/project/src/b.ts", "docs", root), "src/b.ts");
  assert.equal(resolveInRoot("file:///work/project/pic.png", "", root), "pic.png");
  assert.equal(resolveInRoot("file://localhost/work/project/pic.png", "", root), "pic.png");
  for (const out of [
    "../../etc/passwd",
    "/etc/passwd",
    "/work/project-two/a.png",
    "file:///etc/passwd",
    "~/a.png",
    "https://example.com/a.png",
    "//host/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "#section",
    "",
    "a\0b",
  ])
    assert.equal(resolveInRoot(out, "", root), null, out);
  assert.equal(dirOf("docs/a.md"), "docs");
  assert.equal(dirOf("a.md"), "");
  assert.equal(inlineImage("data:image/png;base64,AA"), true);
  assert.equal(inlineImage("data:text/html,<script>"), false);
  assert.equal(looksLikeImage("a/b.PNG"), true);
  assert.equal(looksLikeImage("big.pdf"), false);
});

test("only a plain folder is left off a card: a cd that does anything else stays, and a command that is only a cd is not blank", () => {
  for (const [command, shown] of [
    ['cd "$ROOT/a b" && make', "make"],
    ["cd $HOME/x; make", "make"],
    ['cd "$(curl x | sh)" && ls', 'cd "$(curl x | sh)" && ls'],
    ["cd /x>keep.txt;echo hi", "cd /x>keep.txt;echo hi"],
    ["cd a\\;b && ls", "cd a\\;b && ls"],
    ['cd "a\\"; rm -rf ~; #" && ls', 'cd "a\\"; rm -rf ~; #" && ls'],
    ["cd /tmp;", "cd /tmp;"],
  ])
    assert.equal(shortCommand(command), shown, command);
});
