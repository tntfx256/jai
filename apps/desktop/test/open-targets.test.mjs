import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, writeFile, chmod, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { build as esbuild, stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createOpenTargets } from "../src/open-targets.ts";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function load(...files) {
  const compiled = await esbuild({
    stdin: {
      contents: files.map((file) => `export * from "./${file}"`).join("\n"),
      resolveDir: join(desktopRoot, "renderer", "src", "mac"),
      loader: "ts",
    },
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
const ui = await load("filePaths", "pathStatus", "ChatTranscript", "LinkMenu");
await stopEsbuild();

// The temp folder is itself behind a link on macOS; the real path is what the module reports.
const home = await realpath(await mkdtemp(join(tmpdir(), "jai-open-")));
const folder = join(home, "work");
await mkdir(join(home, "Library", "Application Support", "Claude"), { recursive: true });
await mkdir(folder, { recursive: true });
await writeFile(join(home, "notes.txt"), "x");
await writeFile(join(folder, "report.md"), "x");
await writeFile(join(folder, "run.js"), "x");
await writeFile(join(folder, "tool"), "#!/bin/sh\n");
await chmod(join(folder, "tool"), 0o755);
await writeFile(join(folder, "Install.command"), "x");
await mkdir(join(folder, "Thing.app"));
for (const name of [
  "script.py",
  "Remote.rdp",
  "image.iso",
  "Macros.docm",
  "LICENSE",
  "photo.PNG",
  "Doc.PDF",
])
  await writeFile(join(folder, name), "x");
await symlink(join(folder, "Install.command"), join(folder, "innocent.txt"));
test.after(() => rm(home, { recursive: true, force: true }));

function targets(apps = [], openers) {
  const calls = { external: [], opened: [], revealed: [], run: [] };
  const api = createOpenTargets({
    home,
    resolveFolder: (id) => (id === "chat-1" ? folder : null),
    openExternal: async (url) => {
      calls.external.push(url);
    },
    openPath: async (target) => {
      calls.opened.push(target);
      return "";
    },
    showItemInFolder: (target) => {
      calls.revealed.push(target);
    },
    run: async (file, args) => {
      calls.run.push([file, ...args]);
    },
    hasApp: (candidate) => apps.includes(candidate),
    output: openers && (async () => JSON.stringify(openers)),
  });
  return { api, calls };
}

test("a path is a file or a folder only when it exists: absolute, from home, and relative to the chat's folder", async () => {
  const { api } = targets();
  const found = await api.status("chat-1", [
    join(home, "notes.txt"),
    "~/Library/Application Support/Claude",
    "report.md",
    "./report.md",
    "nope.md",
    "/api/users",
    "../notes.txt",
  ]);
  assert.deepEqual(found[join(home, "notes.txt")], { path: join(home, "notes.txt"), kind: "file" });
  assert.deepEqual(found["~/Library/Application Support/Claude"], {
    path: join(home, "Library", "Application Support", "Claude"),
    kind: "directory",
  });
  assert.equal(found["report.md"].path, join(folder, "report.md"));
  assert.equal(found["./report.md"].path, join(folder, "report.md"));
  assert.equal(found["../notes.txt"].path, join(home, "notes.txt"));
  assert.equal(found["nope.md"], null);
  assert.equal(found["/api/users"], null);
});

test("a relative path has no meaning without the chat's folder", async () => {
  const { api } = targets();
  assert.equal((await api.status("chat-2", ["report.md"]))["report.md"], null);
  assert.equal((await api.status(null, ["report.md"]))["report.md"], null);
  assert.equal(await api.open(null, "report.md"), false);
});

test("a file opens in its default app and a folder opens in Finder", async () => {
  const { api, calls } = targets();
  assert.equal(await api.open("chat-1", "report.md"), "opened");
  assert.equal(await api.open("chat-1", "run.js"), "opened");
  assert.equal(await api.open(null, "~/Library"), "opened");
  assert.deepEqual(calls.opened, [
    join(folder, "report.md"),
    join(folder, "run.js"),
    join(home, "Library"),
  ]);
  assert.deepEqual(calls.revealed, []);
});

test("anything that could start a program is shown in Finder, never opened", async () => {
  const { api, calls } = targets();
  for (const name of ["tool", "Install.command", "Thing.app", "innocent.txt"])
    assert.equal(await api.open("chat-1", name), "revealed", name);
  assert.deepEqual(calls.opened, []);
  assert.equal(calls.revealed.length, 4);
  assert.equal(
    calls.revealed[3],
    join(folder, "Install.command"),
    "a link to a program is judged by what it points at",
  );
});

test("Open With lists the apps macOS names, opens only with one of them, and offers none for a program", async () => {
  const text = "/Applications/Antigravity IDE.app";
  const code = "/Applications/Code.app";
  const { api, calls } = targets([], [text, code, "/tmp/not-an-app", text]);
  assert.deepEqual(await api.apps("chat-1", "report.md"), [
    { name: "Antigravity IDE", path: text, default: true },
    { name: "Code", path: code },
  ]);
  assert.equal(await api.openWith("chat-1", "report.md", code), true);
  assert.deepEqual(calls.run, [["open", "-a", code, join(folder, "report.md")]]);
  assert.equal(await api.openWith("chat-1", "report.md", "/Applications/Other.app"), false);
  assert.deepEqual(await api.apps("chat-1", "Install.command"), []);
  assert.equal(await api.openWith("chat-1", "Install.command", code), false);
  assert.deepEqual(await api.apps("chat-1", "gone.md"), []);
  assert.equal(calls.run.length, 1);
});

test("Open With leaves out the apps nobody opens a file with, and names a default only when it is offered", async () => {
  const apps = [
    "/System/Applications/TextEdit.app",
    "/Applications/Microsoft Word.app",
    "/Applications/Microsoft Excel.app",
    "/Applications/LibreOffice.app",
    "/System/Applications/Notes.app",
    "/Applications/Playwright.app",
    "/Applications/Google Chrome for Testing.app",
    "/Applications/Claude.app",
    "/Applications/Safari.app",
    "/Applications/Google Chrome.app",
  ];
  const { api, calls } = targets([], apps);
  assert.deepEqual(
    (await api.apps("chat-1", "report.md")).map((app) => app.name),
    ["Safari", "Google Chrome"],
  );
  // The default was one of the left out: no other app is called the default.
  assert.deepEqual(
    (await api.apps("chat-1", "report.md")).filter((app) => app.default),
    [],
  );
  // And a left out app cannot be asked for by name.
  assert.equal(await api.openWith("chat-1", "report.md", apps[0]), false);
  assert.deepEqual(calls.run, []);
});

test("a link is located from the chat that wrote it, and said from the shown chat's folder only inside it", async () => {
  const { api } = targets();
  const inside = await api.locate("chat-1", "chat-1", "report.md");
  assert.deepEqual([inside.relative, inside.folder], ["report.md", false]);
  const elsewhere = await api.locate("other", "chat-1", "report.md");
  assert.deepEqual([elsewhere.path, elsewhere.relative], [inside.path, null]);
  const above = await api.locate("chat-1", null, home);
  assert.deepEqual([above.relative, above.folder], [null, true]);
  assert.equal(await api.locate("chat-1", "chat-1", "gone.md"), null);
});

test("show in Finder reveals what exists, and nothing else", async () => {
  const { api, calls } = targets();
  assert.equal(await api.reveal("chat-1", "report.md"), true);
  assert.equal(await api.reveal("chat-1", "gone.md"), false);
  assert.equal(await api.reveal("chat-1", 42), false);
  assert.deepEqual(calls.revealed, [join(folder, "report.md")]);
});

test("a path that is not text, or too long, or holds a NUL is refused", async () => {
  const { api } = targets();
  const found = await api.status("chat-1", [42, "a\0b", "x".repeat(2000), "report.md"]);
  assert.equal(found["report.md"].kind, "file");
  assert.equal(found["a\0b"], null);
  assert.equal(found["x".repeat(2000)], null);
  assert.equal(Object.keys(found).length, 3, "a value that is not text is left out");
  assert.deepEqual(await api.status("chat-1", "report.md"), {});
});

test("only the browsers that are installed are offered, and only web pages go to them", async () => {
  const { api, calls } = targets([
    "/Applications/Safari.app",
    join(home, "Applications", "Google Chrome.app"),
  ]);
  assert.deepEqual(await api.browsers(), [
    { id: "safari", name: "Safari" },
    { id: "chrome", name: "Chrome" },
  ]);
  assert.equal(await api.openLinkWith("https://example.com/a b", "chrome"), true);
  assert.deepEqual(calls.run, [
    ["open", "-a", join(home, "Applications", "Google Chrome.app"), "https://example.com/a%20b"],
  ]);
  assert.equal(await api.openLinkWith("file:///etc/passwd", "safari"), false);
  assert.equal(await api.openLinkWith("javascript:alert(1)", "safari"), false);
  assert.equal(await api.openLinkWith("mailto:a@b.c", "safari"), false);
  assert.equal(await api.openLinkWith("https://example.com", "firefox"), false);
  assert.equal(calls.run.length, 1);
  assert.deepEqual(await targets([]).api.browsers(), []);
  assert.equal(await targets([]).api.openLinkWith("https://example.com", "safari"), false);
});

test("code reads as a path when it is rooted or a folder and a name, and never when it is a pattern or an address", () => {
  const { pathCandidate } = ui;
  assert.equal(
    pathCandidate("~/Library/Application Support/Claude/x/"),
    "~/Library/Application Support/Claude/x/",
  );
  assert.equal(pathCandidate("/Users/a/b.json"), "/Users/a/b.json");
  assert.equal(pathCandidate("./src/a.ts:42:7"), "./src/a.ts");
  assert.equal(pathCandidate("src/mac/App.tsx"), "src/mac/App.tsx");
  assert.equal(pathCandidate("../x"), "../x");
  assert.equal(pathCandidate("package.json"), "package.json");
  assert.equal(pathCandidate("README.md:12"), "README.md");
  for (const text of [
    "e.g.",
    "1.5",
    "v1.",
    "pwd",
    "src/**/*.ts",
    "https://example.com/a",
    "a b/c d",
    "and/or words",
    "/",
    "~",
    "x",
    "git commit -m",
    "$HOME/x",
    "a\nb",
  ])
    assert.equal(pathCandidate(text), null, text);
});

const { ChatMarkdown, ChatIdContext, setKnownPaths } = { ...ui };
const render = (content, chatId = "chat-1") =>
  renderToStaticMarkup(
    React.createElement(
      ChatIdContext.Provider,
      { value: chatId },
      React.createElement(ChatMarkdown, { content }),
    ),
  );

test("code naming an existing file is a link that keeps its text, and nothing else in code is", () => {
  setKnownPaths("chat-1", {
    "~/Library/x.json": { path: "/Users/n/Library/x.json", kind: "file" },
    "gone.md": null,
  });
  const html = render(
    "See `~/Library/x.json` and `gone.md` and `src/**` and `pwd`.\n\n```\n~/Library/x.json\n```\n\n```js\n~/Library/x.json\n```",
  );
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  assert.match(
    html,
    /<a href="file:\/\/\/Users\/n\/Library\/x\.json" class="ws-file-link" title="\/Users\/n\/Library\/x\.json"><code dir="ltr">~\/Library\/x\.json<\/code><\/a>/,
  );
});

test("a web address in code is a link that keeps its text; a placeholder, a command or a block is not", () => {
  const html = render(
    "Up at `http://127.0.0.1:8765`, not `http://localhost:<port>`, `https://x.test/{id}` or `curl https://x.test`.\n\n```\nhttps://x.test/block\n```\n\n[`https://x.test/dead`](#x)",
  );
  assert.equal((html.match(/<a /g) ?? []).length, 1);
  assert.match(
    html,
    /<a href="http:\/\/127\.0\.0\.1:8765\/"[^>]*><code dir="ltr" class="ws-url">http:\/\/127\.0\.0\.1:8765<\/code><\/a>/,
  );
});

test("the same text in another chat is not a link until that chat's folder says so", () => {
  setKnownPaths("chat-1", { "report.md": { path: "/w/report.md", kind: "file" } });
  assert.match(render("`report.md`", "chat-1"), /ws-file-link/);
  assert.doesNotMatch(render("`report.md`", "chat-9"), /ws-file-link/);
});

test("a file opens only when its type is on the short list; everything else is shown in Finder", async () => {
  const { api, calls } = targets();
  for (const name of ["script.py", "Remote.rdp", "image.iso", "Macros.docm", "LICENSE"])
    assert.equal(await api.open("chat-1", name), "revealed", name);
  for (const name of ["photo.PNG", "Doc.PDF", "report.md"])
    assert.equal(await api.open("chat-1", name), "opened", name);
  assert.equal(calls.revealed.length, 5);
  assert.deepEqual(
    calls.opened.map((target) => target.slice(folder.length + 1)),
    ["photo.PNG", "Doc.PDF", "report.md"],
  );
});

test("~ followed by more slashes stays inside the home folder", async () => {
  const { api } = targets();
  const found = await api.status(null, ["~//notes.txt", "~/notes.txt"]);
  assert.equal(found["~//notes.txt"].path, join(home, "notes.txt"));
  assert.equal(found["~/notes.txt"].path, join(home, "notes.txt"));
});

test("a path in the text of a link stays plain code, so a link never holds a link", () => {
  setKnownPaths("chat-1", { "README.md": { path: "/w/README.md", kind: "file" } });
  const html = render("[`README.md`](https://example.com/readme) and `README.md`");
  assert.equal((html.match(/<a /g) ?? []).length, 2, "the web link, and the path outside it");
  assert.match(
    html,
    /<a href="https:\/\/example\.com\/readme" title="https:\/\/example\.com\/readme"><code dir="ltr">README\.md<\/code><\/a>/,
  );
});

test("dotfiles, folders with a trailing slash and a line fragment read as paths", () => {
  const { pathCandidate } = ui;
  assert.equal(pathCandidate(".gitignore"), ".gitignore");
  assert.equal(pathCandidate("src/"), "src/");
  assert.equal(pathCandidate("src/a.ts#L10-L20"), "src/a.ts");
  assert.equal(pathCandidate(".5"), null);
});

test("sent Markdown allows intended relative links without interpreting encoded schemes or roots", () => {
  const { linkPath } = ui;
  assert.equal(linkPath("docs/a.md", true), "docs/a.md");
  assert.equal(linkPath("./a.md#L10", true), "./a.md");
  for (const href of [
    "//host/a.md",
    "%2fetc/passwd",
    "%7e/secret",
    "javascript%3aalert(1)",
    "https%3a%2f%2fexample.com/a.md",
    "%5cserver/a.md",
    "%20%2fetc/passwd",
    "%20%7e/secret",
    "%20%5cserver/a.md",
    "%20javascript%3aalert(1)",
  ])
    assert.equal(linkPath(href, true), null, href);
});

test("a Markdown link's target reads as a path when it is a local file: address, absolute or from home", () => {
  const { linkPath } = ui;
  assert.equal(linkPath("file:///Users/n/My%20Docs/202611.pdf"), "/Users/n/My Docs/202611.pdf");
  assert.equal(linkPath("FILE://localhost/Users/n/x.pdf"), "/Users/n/x.pdf");
  assert.equal(linkPath("file:///Users/n/a.ts#L10"), "/Users/n/a.ts");
  // The parser percent-encodes a target in angle brackets: </Users/n/My Docs/x.pdf>.
  assert.equal(linkPath("/Users/n/My%20Docs/x.pdf"), "/Users/n/My Docs/x.pdf");
  assert.equal(linkPath("/Users/n/50%25.pdf"), "/Users/n/50%.pdf");
  assert.equal(linkPath("~/Documents/x.pdf"), "~/Documents/x.pdf");
  assert.equal(linkPath("/Users/n/a.ts:12"), "/Users/n/a.ts");
  // A % that is not an escape is part of the name; a query or fragment is not.
  assert.equal(linkPath("/Users/n/100%ok.pdf"), "/Users/n/100%ok.pdf");
  assert.equal(linkPath("file:///Users/n/100%ok%20x.pdf"), "/Users/n/100%ok x.pdf");
  assert.equal(linkPath("/Users/n/y.pdf#page=3"), "/Users/n/y.pdf");
  assert.equal(linkPath("/Users/n/y.pdf?v=1"), "/Users/n/y.pdf");
  assert.equal(linkPath("/Users/n/a.ts#L10-L20"), "/Users/n/a.ts");
  for (const href of [
    "file://server/share/x.pdf",
    "//host/a.pdf",
    "https://example.com/x.pdf",
    "javascript:alert(1)",
    "docs/a.md",
    "./a.md",
    "#top",
    "~",
    "/",
    "/a/*.ts",
    "",
    null,
    undefined,
  ])
    assert.equal(linkPath(href), null, String(href));
});

test("a Markdown link to an existing file is a file link with the model's words, in each form the model writes", () => {
  setKnownPaths("chat-1", {
    "/Users/n/My Docs/202611.pdf": { path: "/Users/n/My Docs/202611.pdf", kind: "file" },
    "~/Documents/x.pdf": { path: "/Users/n/Documents/x.pdf", kind: "file" },
    "/Users/n/Thing.app": { path: "/Users/n/Thing.app", kind: "directory" },
  });
  const link = (href) =>
    new RegExp(
      `<a href="${href.replace(/[.?*+^$()[\]\\/|{}]/g, "\\$&")}" class="ws-file-link ws-file-words" title="[^"]+">invoice</a>`,
    );
  for (const markdown of [
    "[invoice](file:///Users/n/My%20Docs/202611.pdf)",
    "[invoice](file://localhost/Users/n/My%20Docs/202611.pdf)",
    "[invoice](</Users/n/My Docs/202611.pdf>)",
    "[invoice](/Users/n/My%20Docs/202611.pdf)",
  ])
    assert.match(render(markdown), link("file:///Users/n/My%20Docs/202611.pdf"), markdown);
  assert.match(render("[invoice](~/Documents/x.pdf)"), link("file:///Users/n/Documents/x.pdf"));
  assert.match(
    render("[invoice](FILE:///Users/n/My%20Docs/202611.pdf#page=2)"),
    link("file:///Users/n/My%20Docs/202611.pdf"),
  );
  // A program opens the same way a path in code does: openPath, which shows it in Finder.
  assert.match(render("[invoice](/Users/n/Thing.app)"), link("file:///Users/n/Thing.app"));
});

test("a Markdown link to a missing file keeps its words and shows the path, and other addresses stay text", () => {
  setKnownPaths("chat-1", { "/Users/n/gone.pdf": null });
  const missing = render("See [invoice](file:///Users/n/gone.pdf).");
  assert.doesNotMatch(missing, /<a /);
  assert.match(
    missing,
    /<span class="ws-file-missing" title="Not found: \/Users\/n\/gone\.pdf">invoice \(<code>\/Users\/n\/gone\.pdf<\/code>\)<\/span>/,
  );
  // The words are the path already: it is not written twice.
  assert.match(
    render("[/Users/n/gone.pdf](/Users/n/gone.pdf)"),
    /<span class="ws-file-missing" title="Not found: \/Users\/n\/gone\.pdf">\/Users\/n\/gone\.pdf<\/span>/,
  );
  // Not known yet (no answer from the main process): the words, with the path on hover.
  assert.match(
    render("[invoice](/Users/n/unknown.pdf)"),
    /<span title="\/Users\/n\/unknown\.pdf">invoice<\/span>/,
  );
  const other = render("[a](file://server/x.pdf) [b](javascript:alert(1)) [c](docs/a.md)");
  assert.doesNotMatch(other, /<a |<span|javascript:|server/);
  assert.match(other, /a b c/);
});
