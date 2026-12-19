// Route details (docs/design/settings-plugins.md, revision 3): a reply's Instructions line, the files it was sent and skipped, and why
// nothing of the choice's own was sent; nothing for a reply from before the Instructions slot.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "./fixtures/renderer-load.mjs";

const { RouteDetailsView } = await load("RouteDetails");
after(() => stopEsbuild());

const reply = (metrics) => ({
  id: "reply",
  role: "assistant",
  content: "",
  status: "complete",
  route: { model: "gpt-6.2-sol", provider: "chatgpt", effort: "low" },
  routeReason: "Selected in the composer.",
  error: null,
  metrics: { totalMs: 9400, inputTokens: 13600, ...metrics },
});
const text = (metrics) =>
  renderToStaticMarkup(React.createElement(RouteDetailsView, { message: reply(metrics) }))
    .replace(/<\/(?:p|li)>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'");

test("a reply names its choice by menu name and tag, its scope, and each file sent or skipped", () => {
  const shown = text({
    instructions: "claude-code@1",
    instructionsScope: "global",
    instructionsSources: ["/home/.claude/CLAUDE.md", "/home/.agents/AGENTS.md"],
    instructionsSkipped: [
      { source: "/home/.claude/rules/old.md", reason: "a link out of its folder" },
    ],
  });
  assert.match(shown, /^Instructions: Claude Code \(claude-code@1\) · Global$/m);
  assert.match(shown, /^sent · \/home\/\.claude\/CLAUDE\.md$/m);
  assert.match(shown, /^sent · \/home\/\.agents\/AGENTS\.md$/m);
  assert.match(shown, /^skipped · \/home\/\.claude\/rules\/old\.md · a link out of its folder$/m);
  assert.ok(shown.indexOf("Instructions:") < shown.indexOf("Compaction:"));
});

test("a fallback says why in words, a tag the menu doesn't list shows as itself, and an old reply shows nothing", () => {
  assert.match(
    text({
      instructions: "jai@1",
      instructionsScope: "local",
      instructionsSources: ["/home/p/AGENTS.md"],
      instructionsFallback: "local scope",
    }),
    /^Instructions: JAI \(jai@1\) · Local · your ~\/\.agents\/AGENTS\.md isn't read under Local$/m,
  );
  assert.match(
    text({ instructions: "codex@1", instructionsFallback: "managed session" }),
    /· a managed session is sent only its new messages$/m,
  );
  assert.match(
    text({ instructions: "jai@1", instructionsFallback: "no shared guide, or a blank one" }),
    /· no ~\/\.agents\/AGENTS\.md, or it's blank$/m,
  );
  // An unknown reason is shown as recorded.
  assert.match(
    text({ instructions: "jai@1", instructionsFallback: "something new" }),
    /· something new$/m,
  );
  assert.match(
    text({
      instructions: "jai@3",
      instructionsScope: "global",
      instructionsSources: ["/home/.agents/AGENTS.md"],
    }),
    /^Instructions: jai@3 · Global$/m,
  );
  assert.doesNotMatch(text({}), /Instructions/);
  // Nothing sent, skipped or explained (an agent's reply, a chat with no instruction files): no line at all.
  assert.doesNotMatch(text({ instructions: "jai@1", instructionsScope: "global" }), /Instructions/);
  assert.doesNotMatch(
    text({ instructions: "none@1", instructionsScope: "global", instructionsSources: [] }),
    /Instructions/,
  );
});
