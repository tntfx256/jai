import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild, stop as stopEsbuild } from "esbuild";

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
const { agentCard, agentCards } = await load("agentCards.ts");
await stopEsbuild();

const at = (seconds) => new Date(Date.UTC(2026, 10, 26, 10, 0, seconds)).toISOString();
const base = {
  id: "a",
  title: "Find the dates",
  role: "agent",
  status: "idle",
  workState: "ready",
  createdAt: at(0),
  updatedAt: at(90),
};

test("an engine agent becomes the card state it is shown as", () => {
  const cases = [
    [{ workState: "working", status: "running" }, "working"],
    [{ outcome: "completed" }, "done"],
    [{ outcome: "failed", workState: "failed" }, "failed"],
    [{ outcome: "blocked" }, "blocked"],
    [{ outcome: "unreported" }, "unverified"],
    [{ outcome: "timed_out" }, "timed_out"],
    [{ outcome: "stopped" }, "stopped"],
    [{ outcome: "interrupted" }, "interrupted"],
  ];
  for (const [fields, state] of cases)
    assert.equal(agentCard({ ...base, ...fields }).state, state, JSON.stringify(fields));
});

test("a card says how long it ran, what it runs now, and why it failed, and never carries a payload", () => {
  const working = agentCard(
    { ...base, workState: "working", status: "running", latestTool: "bash", toolCalls: 7 },
    Date.UTC(2026, 10, 26, 10, 2, 11),
  );
  assert.equal(working.seconds, 131);
  assert.equal(working.latest, "Last ran a command");
  assert.equal(working.toolCalls, 7);
  assert.equal(working.canStop, true);
  const done = agentCard({
    ...base,
    outcome: "completed",
    summary: "Three posts.",
    latestTool: "bash",
  });
  assert.equal(done.seconds, 90, "a finished agent keeps the time it took");
  assert.equal(done.latest, undefined);
  assert.equal(done.canStop, false);
  assert.equal(
    agentCard({ ...base, outcome: "failed", failure: "Sign-in needed." }).failure,
    "Sign-in needed.",
  );
  assert.equal(agentCard({ ...base, outcome: "timed_out" }).failure, "It ran out of time.");
});

test("only agents are cards; a chat is not", () => {
  const cards = agentCards([base, { ...base, id: "c", role: "chat" }, { ...base, id: "b" }]);
  assert.deepEqual(
    cards.map((card) => card.id),
    ["a", "b"],
  );
  assert.deepEqual(agentCards(undefined), []);
});

test("a blocked or unverified agent is not shown as done or failed", () => {
  const blocked = agentCards([{ ...base, outcome: "blocked", summary: "Needs a login." }]);
  assert.equal(blocked[0].state, "blocked");
  assert.equal(blocked[0].failure, "Needs a login.");
  const unverified = agentCards([{ ...base, outcome: "unreported" }]);
  assert.equal(unverified[0].state, "unverified");
});

test("a card carries what the agent ran on and its tokens, and leaves out what was not recorded", () => {
  const card = agentCard({
    ...base,
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    tokensIn: 1046757,
    tokensOut: 6130,
    cached: 973824,
  });
  assert.deepEqual(
    [card.provider, card.model, card.effort, card.tokensIn, card.tokensOut, card.cached],
    ["codex", "gpt-6.2-sol", "high", 1046757, 6130, 973824],
  );
  const bare = agentCard({ ...base, model: null, tokensIn: null });
  assert.equal(bare.model, undefined);
  assert.equal(bare.tokensIn, undefined);
});
