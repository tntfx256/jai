import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild, stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// One bundle, so the status store the test sets is the one the rendered links read.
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
const all = await load("githubRefs", "ChatTranscript", "githubStatus", "GitHubRefLink");
const refs = all,
  transcript = all,
  status = all,
  link = all;
await stopEsbuild();

const { remarkGitHubRefs, parseGitHubUrl, refKey } = refs;
const { ChatMarkdown, GitHubRepoContext } = transcript;
const repo = "acme/app";
const render = (content, { repoName = repo, streaming = false } = {}) =>
  renderToStaticMarkup(
    React.createElement(
      GitHubRepoContext.Provider,
      { value: repoName },
      React.createElement(ChatMarkdown, { content, streaming }),
    ),
  );
const hrefs = (html) => [...html.matchAll(/<a href="([^"]+)"/g)].map((match) => match[1]);

test("a text node is split into links for every reference form, keeping the words as written", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          {
            type: "text",
            value: "See #233, PR 234, pull request #7, issue 9 and other/lib#5 now.",
          },
        ],
      },
    ],
  };
  remarkGitHubRefs({ repo })(tree);
  const links = tree.children[0].children.filter((node) => node.type === "link");
  assert.deepEqual(
    links.map((node) => node.url),
    [
      "https://github.com/acme/app/issues/233",
      "https://github.com/acme/app/pull/234",
      "https://github.com/acme/app/pull/7",
      "https://github.com/acme/app/issues/9",
      "https://github.com/other/lib/issues/5",
    ],
  );
  assert.deepEqual(
    links.map((node) => node.children[0].value),
    ["#233", "PR 234", "pull request #7", "issue 9", "other/lib#5"],
  );
  assert.equal(links[0].data.hProperties["data-gh-bare"], "true");
  assert.equal(links[1].data.hProperties["data-gh-bare"], undefined);
  const text = tree.children[0].children
    .map((node) => (node.type === "link" ? node.children[0].value : node.value))
    .join("");
  assert.equal(text, "See #233, PR 234, pull request #7, issue 9 and other/lib#5 now.");
});

test("a list of numbers joined by slashes links each one, a path does not", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [{ type: "text", value: "defects #2970/#2974/#2959 and src/#12" }],
      },
    ],
  };
  remarkGitHubRefs({ repo })(tree);
  const links = tree.children[0].children.filter((node) => node.type === "link");
  assert.deepEqual(
    links.map((node) => node.children[0].value),
    ["#2970", "#2974", "#2959"],
  );
  const slashes = tree.children[0].children.filter(
    (node) => node.type === "text" && node.value.startsWith("/"),
  );
  assert.deepEqual(
    slashes.map((node) => node.value),
    ["/\u200b", "/\u200b"],
    "each slash between references may end a line",
  );
});

test("nothing is linked inside code, existing links, a lone table #N, or look-alikes", () => {
  const html = render(
    "`#12` and\n\n```\nPR 5 #6\n```\n\n[see #8](https://example.com) abc#12 v1.2#3 #12a 1.5 &#35;4\n\n| Rank | Issue |\n|---|---|\n| #1 | x |",
  );
  assert.deepEqual(hrefs(html), ["https://example.com/"]);
});

test("without a repo only owner/repo#N and URLs are references", () => {
  const html = render("#233 PR 234 other/lib#5", { repoName: null });
  assert.deepEqual(hrefs(html), ["https://github.com/other/lib/issues/5"]);
});

test("a bare #N is plain text until GitHub has confirmed it; an explicit reference is a link at once", () => {
  const html = render("#233 and PR 234");
  assert.deepEqual(hrefs(html), ["https://github.com/acme/app/pull/234"]);
  assert.match(html, /#233 and/);
});

test("a message that is still streaming is not scanned for references", () => {
  assert.deepEqual(hrefs(render("PR 234 and #23", { streaming: true })), []);
  assert.deepEqual(hrefs(render("https://github.com/acme/app/pull/234", { streaming: true })), [
    "https://github.com/acme/app/pull/234",
  ]);
});

test("each state has its own icon label, colour and shape; a known status makes a bare #N a link", () => {
  const cases = [
    [{ kind: "issue", state: "open" }, "Open issue", "green"],
    [{ kind: "issue", state: "closed" }, "Closed issue", "purple"],
    [{ kind: "issue", state: "not_planned" }, "Issue closed as not planned", "muted"],
    [{ kind: "pull", state: "open" }, "Open pull request", "green"],
    [{ kind: "pull", state: "draft" }, "Draft pull request", "muted"],
    [{ kind: "pull", state: "merged" }, "Merged pull request", "purple"],
    [{ kind: "pull", state: "closed" }, "Closed pull request", "red"],
  ];
  for (const [value, label, tone] of cases)
    assert.deepEqual(
      { label: link.refLook(value).label, tone: link.refLook(value).tone },
      { label, tone },
    );
  assert.equal(
    new Set(cases.map(([value]) => link.refLook(value).Icon)).size,
    7,
    "icons differ by shape",
  );
  status.setPreviewStatuses({
    [refKey({ owner: "acme", name: "app", number: 233 })]: {
      kind: "issue",
      state: "closed",
      title: "Fix it",
    },
    "acme/app#234": { kind: "pull", state: "merged" },
  });
  try {
    const html = render("#233 and PR 234 and https://github.com/acme/app/pull/234");
    assert.deepEqual(hrefs(html), [
      "https://github.com/acme/app/issues/233",
      "https://github.com/acme/app/pull/234",
      "https://github.com/acme/app/pull/234",
    ]);
    assert.match(html, /data-tone="purple"[^>]*aria-hidden="true"/);
    assert.match(html, /<span class="sr-only">Closed issue: <\/span>#233/);
    assert.match(html, /class="ws-ref-link"/, "the icon lives in the link's own padding");
    assert.match(
      html,
      /<span class="sr-only">Merged pull request: <\/span>acme\/app#234/,
      "a URL used as its own text is shortened",
    );
  } finally {
    status.setPreviewStatuses(null);
  }
});

test("GitHub URLs are recognised with fragments and tabs, and nothing else is", () => {
  assert.deepEqual(parseGitHubUrl("https://github.com/o/r/pull/12/files"), {
    owner: "o",
    name: "r",
    number: 12,
    kind: "pull",
  });
  assert.deepEqual(parseGitHubUrl("https://github.com/o/r/issues/3#issuecomment-9"), {
    owner: "o",
    name: "r",
    number: 3,
    kind: "issue",
  });
  for (const bad of [
    "https://gitlab.com/o/r/issues/1",
    "https://github.com/o/r",
    "http://github.com/o/r/issues/1",
    "https://github.com/o/r/issues/x",
    null,
  ])
    assert.equal(parseGitHubUrl(bad), null);
});
